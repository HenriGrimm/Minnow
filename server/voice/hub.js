/**
 * The two voice sockets.
 *
 * `/api/voice/listen`: the page streams 16 kHz mono Int16 audio the moment the
 * mic button is pressed; this sends back partial and final text. Audio that
 * arrives while a model downloads or loads is held and transcribed once it is
 * ready, so the first words are never lost.
 *
 * `/api/voice/speak`: the page sends reply text (all at once or as it streams);
 * this sends back audio a sentence at a time.
 *
 * Protocol: documentation/plans/voice-v2.md § Protocol. JSON text frames; audio
 * is binary (an `audio` header frame precedes each binary frame on speak).
 */

import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { authorizeUpgrade } from '../runtime/request-auth.js';
import { dictationLanguage, dictationModelId, loadVoiceSettings, speechVoiceFor } from './config.js';
import { voiceEngine } from './engine-host.js';
import { ensureModel, getModelProgress, isModelInstalled, modelEvents, modelFilePaths } from './models.js';
import { encodeWav, floatToInt16, synthesizeWithProvider, transcribeWithProvider } from './provider.js';

const SAMPLE_RATE = 16_000;
/** Longest a session may run before it stops itself. */
const SESSION_LIMIT_MS = { dictation: 30 * 60_000, fluid: 3 * 60 * 60_000 };
/** Audio held while a model downloads or loads: five minutes. */
const MAX_HELD_SAMPLES = 5 * 60 * SAMPLE_RATE;
const MAX_SPEAK_TEXT = 200_000;

/** @typedef {'open-voice-settings' | 'retry' | 'allow-microphone' | 'download'} ErrorAction */

/** @param {import('ws').WebSocket} ws @param {Record<string, unknown>} message */
function sendJson(ws, message) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

/** @param {import('ws').RawData} data */
function parseJson(data) {
  try {
    return JSON.parse(data.toString());
  } catch {
    return null;
  }
}

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** @param {string} language */
function languageName(language) {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(language) ?? language;
  } catch {
    return language;
  }
}

/**
 * Bytes of a binary frame as Int16 samples (copied: ws reuses its buffers).
 * @param {Buffer | ArrayBuffer | Buffer[]} data
 */
function toInt16(data) {
  const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
  const length = Math.floor(buffer.byteLength / 2);
  const out = new Int16Array(length);
  Buffer.from(out.buffer).set(buffer.subarray(0, length * 2));
  return out;
}

// ── Listen ──────────────────────────────────────────────────────────────────

class ListenConnection {
  /** @param {import('ws').WebSocket} ws */
  constructor(ws) {
    this.ws = ws;
    this.sid = randomUUID();
    /** @type {'waiting' | 'preparing' | 'live' | 'stopping' | 'closed'} */
    this.phase = 'waiting';
    /** @type {Int16Array[]} audio not yet sent to the engine */
    this.held = [];
    this.heldSamples = 0;
    /** Audio since the last final, replayed if the engine crashes. */
    this.sinceFinal = /** @type {{ at: number, pcm: Int16Array }[]} */ ([]);
    this.samplesIn = 0;
    this.lastFinalEndMs = 0;
    this.timeBaseMs = 0;
    this.utteranceBase = 0;
    this.lastFinalUtterance = -1;
    this.retried = false;
    /** @type {string[]} */
    this.finals = [];
    this.stopRequested = false;
    /** @type {(() => void) | null} */
    this.release = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.limitTimer = null;
    /** @type {(() => void) | null} */
    this.offModels = null;
    /** @type {{ engine: 'device' | 'provider', model: { id: string, files: Record<string, string> } | null,
     *   provider: { providerId: string, model: string }, language: string, words: boolean } | null} */
    this.plan = null;
    this.uploads = Promise.resolve();
    this.onExit = () => this.engineExited();
  }

  /** @param {import('ws').RawData} data @param {boolean} isBinary */
  onMessage(data, isBinary) {
    if (isBinary) {
      this.audio(toInt16(/** @type {Buffer} */ (data)));
      return;
    }
    const msg = parseJson(data);
    if (msg?.type === 'start' && this.phase === 'waiting') void this.start(msg);
    else if (msg?.type === 'stop') this.stop();
    else if (msg?.type === 'cancel') this.close();
  }

  /** @param {{ purpose?: string, language?: string, timestamps?: string }} msg */
  async start(msg) {
    this.phase = 'preparing';
    const purpose = msg.purpose === 'fluid' ? 'fluid' : 'dictation';
    this.limitTimer = setTimeout(() => {
      this.fail('limit', 'Dictation stopped after its time limit.', null);
    }, SESSION_LIMIT_MS[purpose]);
    this.limitTimer.unref?.();
    try {
      const config = await loadVoiceSettings();
      if (!config.dictation.enabled) {
        this.fail('disabled', 'Dictation is turned off.', 'open-voice-settings');
        return;
      }
      const language = dictationLanguage(config, msg.language);
      const words = msg.timestamps === 'word';
      if (config.dictation.engine === 'provider') {
        this.plan = { engine: 'provider', model: null, provider: config.dictation.provider, language, words };
        if (!config.dictation.provider.providerId) {
          this.fail('provider-missing', 'Choose a provider for dictation in Settings → Voice.', 'open-voice-settings');
          return;
        }
      } else {
        const modelId = dictationModelId(config, msg.language);
        if (!modelId) {
          this.fail('language-unsupported',
            `On-device dictation does not support ${languageName(language)}. Choose a provider in Settings → Voice.`,
            'open-voice-settings');
          return;
        }
        if (!isModelInstalled(modelId)) await this.download(modelId);
        if (this.phase === 'closed') return;
        this.plan = { engine: 'device', model: { id: modelId, files: modelFilePaths(modelId) }, provider: { providerId: '', model: '' }, language, words };
      }
      await this.openEngine();
    } catch (error) {
      const code = /** @type {{ code?: string }} */ (error)?.code;
      if (code === 'paused') this.fail('download-paused', 'The dictation model download is paused.', 'download');
      else if (code === 'download-failed') this.fail('download-failed', `The dictation model did not download: ${messageOf(error)}`, 'retry');
      else if (code === 'insufficient_disk_space') this.fail('disk-full', messageOf(error), 'open-voice-settings');
      else this.fail('engine-failed', messageOf(error), 'retry');
    }
  }

  /** @param {string} modelId */
  async download(modelId) {
    const report = () => {
      const progress = getModelProgress(modelId);
      sendJson(this.ws, {
        type: 'state',
        engine: 'downloading',
        progress: progress.total ? Math.min(1, progress.received / progress.total) : 0,
        phase: progress.phase,
      });
    };
    report();
    modelEvents.on('change', report);
    this.offModels = () => modelEvents.off('change', report);
    try {
      await ensureModel(modelId);
    } finally {
      this.offModels?.();
      this.offModels = null;
    }
  }

  async openEngine() {
    sendJson(this.ws, { type: 'state', engine: 'loading', progress: 1 });
    await voiceEngine.start();
    if (this.phase === 'closed' || !this.plan) return;
    this.release?.();
    this.release = voiceEngine.attach(`listen:${this.sid}`, (message) => this.fromEngine(message));
    voiceEngine.off('exit', this.onExit);
    voiceEngine.once('exit', this.onExit);
    voiceEngine.send({ op: 'listen.open', sid: this.sid, model: this.plan.model, words: this.plan.words });
  }

  /** @param {Int16Array} pcm */
  audio(pcm) {
    if (this.phase === 'closed' || this.phase === 'waiting' || this.stopRequested || !pcm.length) return;
    this.sinceFinal.push({ at: this.samplesIn, pcm });
    this.samplesIn += pcm.length;
    if (this.phase === 'live') {
      voiceEngine.send({ op: 'listen.audio', sid: this.sid, pcm });
      return;
    }
    this.held.push(pcm);
    this.heldSamples += pcm.length;
    while (this.heldSamples > MAX_HELD_SAMPLES && this.held.length) {
      this.heldSamples -= /** @type {Int16Array} */ (this.held.shift()).length;
    }
  }

  stop() {
    if (this.phase === 'closed' || this.stopRequested) return;
    this.stopRequested = true;
    if (this.phase === 'live') voiceEngine.send({ op: 'listen.stop', sid: this.sid });
    else if (this.phase === 'waiting') this.finish();
    // Preparing: the stop is sent once the engine opens and the held audio is in.
  }

  /** @param {import('./engine-host.js').EngineMessage} message */
  fromEngine(message) {
    switch (message.ev) {
      case 'listen.ready': {
        this.phase = 'live';
        sendJson(this.ws, { type: 'state', engine: 'ready', progress: 1 });
        for (const pcm of this.held.splice(0)) voiceEngine.send({ op: 'listen.audio', sid: this.sid, pcm });
        this.heldSamples = 0;
        if (this.stopRequested) voiceEngine.send({ op: 'listen.stop', sid: this.sid });
        return;
      }
      case 'listen.partial':
        sendJson(this.ws, { type: 'partial', utterance: this.utterance(message.utterance), text: message.text });
        return;
      case 'listen.final': {
        const text = String(message.text ?? '').trim();
        this.markFinal(Number(message.t1), this.utterance(message.utterance));
        if (!text) return;
        this.finals.push(text);
        sendJson(this.ws, {
          type: 'final',
          utterance: this.utterance(message.utterance),
          text,
          t0: Number(message.t0) + this.timeBaseMs,
          t1: Number(message.t1) + this.timeBaseMs,
          ...(Array.isArray(message.words)
            ? { words: message.words.map((w) => ({ t: w.t + this.timeBaseMs, w: w.w })) }
            : {}),
        });
        return;
      }
      case 'listen.segment':
        this.markFinal(Number(message.t1), this.utterance(message.utterance));
        this.upload(message);
        return;
      case 'listen.done':
        void this.uploads.then(() => this.finish());
        return;
      case 'listen.error':
        this.fail('engine-failed', String(message.message ?? 'Dictation failed.'), 'retry');
        return;
      default:
    }
  }

  /**
   * Utterance ids continue across an engine restart; the replayed utterance
   * keeps the id its partials had, so the page replaces them.
   * @param {unknown} raw
   */
  utterance(raw) {
    return this.utteranceBase + Number(raw);
  }

  /** Forget held replay audio up to the end of a final. @param {number} t1 @param {number} utterance */
  markFinal(t1, utterance) {
    this.lastFinalUtterance = Math.max(this.lastFinalUtterance, utterance);
    this.lastFinalEndMs = t1 + this.timeBaseMs;
    const keepFrom = Math.max(0, Math.round((this.lastFinalEndMs / 1000) * SAMPLE_RATE) - SAMPLE_RATE / 4);
    while (this.sinceFinal.length > 1 && this.sinceFinal[1].at <= keepFrom) this.sinceFinal.shift();
  }

  /** Provider dictation: one transcription request per utterance, in order. */
  upload(message) {
    const plan = this.plan;
    if (!plan) return;
    const utterance = this.utterance(message.utterance);
    const t0 = Number(message.t0) + this.timeBaseMs;
    const t1 = Number(message.t1) + this.timeBaseMs;
    const wav = encodeWav(floatToInt16(/** @type {Float32Array} */ (message.samples)));
    const request = transcribeWithProvider({
      providerId: plan.provider.providerId,
      model: plan.provider.model,
      language: plan.language,
      audio: wav,
    });
    this.uploads = this.uploads.then(async () => {
      try {
        const text = (await request).trim();
        if (!text || this.phase === 'closed') return;
        this.finals.push(text);
        sendJson(this.ws, { type: 'final', utterance, text, t0, t1 });
      } catch (error) {
        this.fail('provider-failed', messageOf(error), 'open-voice-settings');
      }
    });
  }

  /** The engine stopped mid-session: start a new one and replay the open utterance, once. */
  engineExited() {
    if (this.phase === 'closed') return;
    this.release?.();
    this.release = null;
    if (this.retried || !this.plan) {
      this.fail('engine-crashed', 'The voice engine stopped. Try again.', 'retry');
      return;
    }
    this.retried = true;
    const replay = this.sinceFinal.map((frame) => frame.pcm);
    const startSample = this.sinceFinal[0]?.at ?? this.samplesIn;
    this.timeBaseMs = Math.round((startSample / SAMPLE_RATE) * 1000);
    this.utteranceBase = this.lastFinalUtterance + 1;
    this.held = replay;
    this.heldSamples = replay.reduce((sum, pcm) => sum + pcm.length, 0);
    this.phase = 'preparing';
    this.openEngine().catch((error) => this.fail('engine-crashed', messageOf(error), 'retry'));
  }

  finish() {
    if (this.phase === 'closed') return;
    sendJson(this.ws, { type: 'done', text: this.finals.join(' ') });
    this.close();
  }

  /** @param {string} code @param {string} message @param {ErrorAction | null} action */
  fail(code, message, action) {
    if (this.phase === 'closed') return;
    sendJson(this.ws, { type: 'error', code, message, ...(action ? { action } : {}) });
    this.close();
  }

  close() {
    if (this.phase === 'closed') return;
    const wasLive = this.phase === 'live' || this.phase === 'preparing';
    this.phase = 'closed';
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.offModels?.();
    voiceEngine.off('exit', this.onExit);
    if (wasLive) voiceEngine.send({ op: 'listen.cancel', sid: this.sid });
    this.release?.();
    this.release = null;
    this.held = [];
    this.sinceFinal = [];
    if (this.ws.readyState === this.ws.OPEN) this.ws.close(1000);
  }
}

// ── Speak ───────────────────────────────────────────────────────────────────

class SpeakConnection {
  /** @param {import('ws').WebSocket} ws */
  constructor(ws) {
    this.ws = ws;
    this.prefix = randomUUID();
    /** @type {Map<string, { release: (() => void) | null, provider: ProviderSpeech | null, cancelled: boolean }>} */
    this.jobs = new Map();
    this.closed = false;
  }

  /** @param {import('ws').RawData} data @param {boolean} isBinary */
  onMessage(data, isBinary) {
    if (isBinary) return;
    const msg = parseJson(data);
    const id = typeof msg?.id === 'string' ? msg.id.slice(0, 64) : '';
    if (!id) return;
    if (msg.type === 'speak') void this.speak(id, msg);
    else if (msg.type === 'append') this.append(id, String(msg.text ?? ''));
    else if (msg.type === 'end') this.end(id);
    else if (msg.type === 'cancel') this.cancel(id);
  }

  /** @param {string} id */
  rid(id) {
    return `${this.prefix}:${id}`;
  }

  /** @param {string} id @param {{ text?: string, voice?: string, speed?: number, final?: boolean }} msg */
  async speak(id, msg) {
    this.cancel(id);
    const job = { release: null, provider: null, cancelled: false, pending: [String(msg.text ?? '')], ended: msg.final === true };
    this.jobs.set(id, job);
    try {
      const config = await loadVoiceSettings();
      if (job.cancelled) return;
      // A voice named in the request is a preview of an on-device voice.
      const engine = msg.voice ? 'device' : config.readAloud.engine;
      if (!config.readAloud.enabled && !msg.voice) {
        this.error(id, 'disabled', 'Read aloud is turned off.', 'open-voice-settings');
        return;
      }
      const speed = Number.isFinite(msg.speed) ? Number(msg.speed) : config.readAloud.speed;
      if (engine === 'provider') {
        const { providerId, model, voice } = config.readAloud.provider;
        if (!providerId) {
          this.error(id, 'provider-missing', 'Choose a provider for read aloud in Settings → Voice.', 'open-voice-settings');
          return;
        }
        job.provider = new ProviderSpeech({
          send: (header, audio) => this.audio(id, header, audio),
          done: () => this.done(id),
          fail: (message) => this.error(id, 'provider-failed', message, 'open-voice-settings'),
          options: { providerId, model, voice, speed },
        });
        for (const text of job.pending.splice(0)) job.provider.append(text);
        if (job.ended) job.provider.end();
        return;
      }
      if (engine === 'system') {
        this.error(id, 'system-voice', 'Read aloud uses the system voice.', null);
        return;
      }
      if (!isModelInstalled('speech-kokoro')) {
        void ensureModel('speech-kokoro').catch(() => {});
        const progress = getModelProgress('speech-kokoro');
        this.error(id, 'downloading', 'The voice is still downloading.', null,
          { progress: progress.total ? progress.received / progress.total : 0 });
        return;
      }
      await voiceEngine.start();
      if (job.cancelled || this.closed) return;
      const rid = this.rid(id);
      const voice = speechVoiceFor(msg.voice ? { ...config, readAloud: { ...config.readAloud, voice: msg.voice } } : config);
      job.release = voiceEngine.attach(`speak:${rid}`, (message) => {
        if (message.ev === 'speak.audio') {
          const pcm = /** @type {Int16Array} */ (message.pcm);
          this.audio(id, { seq: message.seq, sampleRate: message.sampleRate, format: 'pcm16' },
            Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
        } else if (message.ev === 'speak.done') {
          this.done(id);
        } else if (message.ev === 'speak.error') {
          this.error(id, 'engine-failed', String(message.message ?? 'Read aloud failed.'), 'retry');
        }
      });
      const onExit = () => {
        if (this.jobs.get(id) === job && !job.cancelled) this.error(id, 'engine-crashed', 'The voice engine stopped.', 'retry');
      };
      voiceEngine.once('exit', onExit);
      const previousRelease = job.release;
      job.release = () => {
        voiceEngine.off('exit', onExit);
        previousRelease();
      };
      voiceEngine.send({
        op: 'speak.open',
        rid,
        model: { files: modelFilePaths('speech-kokoro') },
        voice: voice.sid,
        language: voice.language,
        speed,
      });
      for (const text of job.pending.splice(0)) if (text) voiceEngine.send({ op: 'speak.text', rid, text });
      job.live = true;
      if (job.ended) voiceEngine.send({ op: 'speak.end', rid });
    } catch (error) {
      this.error(id, 'engine-failed', messageOf(error), 'retry');
    }
  }

  /** @param {string} id @param {string} text */
  append(id, text) {
    const job = this.jobs.get(id);
    if (!job || job.cancelled || !text) return;
    if (job.provider) job.provider.append(text);
    else if (job.live) voiceEngine.send({ op: 'speak.text', rid: this.rid(id), text: text.slice(0, MAX_SPEAK_TEXT) });
    else job.pending.push(text);
  }

  /** @param {string} id */
  end(id) {
    const job = this.jobs.get(id);
    if (!job || job.cancelled) return;
    job.ended = true;
    if (job.provider) job.provider.end();
    else if (job.live) voiceEngine.send({ op: 'speak.end', rid: this.rid(id) });
  }

  /** @param {string} id */
  cancel(id) {
    const job = this.jobs.get(id);
    if (!job) return;
    job.cancelled = true;
    this.jobs.delete(id);
    job.provider?.cancel();
    if (job.live) voiceEngine.send({ op: 'speak.cancel', rid: this.rid(id) });
    job.release?.();
  }

  /** @param {string} id @param {Record<string, unknown>} header @param {Buffer} audio */
  audio(id, header, audio) {
    if (this.closed || !this.jobs.has(id)) return;
    sendJson(this.ws, { type: 'audio', id, ...header });
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(audio, { binary: true });
  }

  /** @param {string} id */
  done(id) {
    const job = this.jobs.get(id);
    if (!job) return;
    this.jobs.delete(id);
    job.release?.();
    sendJson(this.ws, { type: 'done', id });
  }

  /**
   * @param {string} id @param {string} code @param {string} message
   * @param {ErrorAction | null} action @param {Record<string, unknown>} [extra]
   */
  error(id, code, message, action, extra = {}) {
    const job = this.jobs.get(id);
    if (job) {
      job.cancelled = true;
      this.jobs.delete(id);
      job.provider?.cancel();
      if (job.live) voiceEngine.send({ op: 'speak.cancel', rid: this.rid(id) });
      job.release?.();
    }
    sendJson(this.ws, { type: 'error', id, code, message, ...(action ? { action } : {}), ...extra });
  }

  close() {
    this.closed = true;
    for (const id of [...this.jobs.keys()]) this.cancel(id);
  }
}

/**
 * Read aloud through a provider: one `/v1/audio/speech` request per sentence,
 * sent in order, the next requested while the current one plays.
 */
class ProviderSpeech {
  /**
   * @param {{ send: (header: Record<string, unknown>, audio: Buffer) => void, done: () => void, fail: (message: string) => void,
   *   options: { providerId: string, model: string, voice: string, speed: number } }} params
   */
  constructor(params) {
    this.params = params;
    this.buffer = '';
    this.ended = false;
    this.cancelled = false;
    this.seq = 0;
    this.chain = Promise.resolve();
    this.controller = new AbortController();
  }

  /** @param {string} text */
  append(text) {
    this.buffer += text;
    this.flush(false);
  }

  end() {
    this.ended = true;
    this.flush(true);
    this.chain = this.chain.then(() => { if (!this.cancelled) this.params.done(); });
  }

  /** @param {boolean} final */
  flush(final) {
    const cut = final ? this.buffer.length : this.buffer.search(/[.!?…]\s+[^.!?…]*$/) + 1;
    if (cut <= 0) return;
    const text = this.buffer.slice(0, cut).trim();
    this.buffer = this.buffer.slice(cut);
    if (!text) return;
    const request = synthesizeWithProvider({ ...this.params.options, text, signal: this.controller.signal });
    request.catch(() => {});
    this.chain = this.chain.then(async () => {
      if (this.cancelled) return;
      try {
        const { audio, mime } = await request;
        if (!this.cancelled) this.params.send({ seq: this.seq++, format: 'encoded', mime }, audio);
      } catch (error) {
        if (!this.cancelled) {
          this.cancelled = true;
          this.params.fail(messageOf(error));
        }
      }
    });
  }

  cancel() {
    this.cancelled = true;
    this.controller.abort();
  }
}

// ── Sockets ─────────────────────────────────────────────────────────────────

/** @param {import('node:http').Server} httpServer */
export function attachVoiceWebSocketServer(httpServer) {
  const listen = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const speak = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  httpServer.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    const target = pathname === '/api/voice/listen' ? listen : pathname === '/api/voice/speak' ? speak : null;
    if (!target) return;
    if (!authorizeUpgrade(req, socket)) return;
    target.handleUpgrade(req, socket, head, (ws) => target.emit('connection', ws, req));
  });

  listen.on('connection', (ws) => {
    const connection = new ListenConnection(ws);
    ws.on('message', (data, isBinary) => connection.onMessage(data, isBinary));
    ws.on('close', () => connection.close());
    ws.on('error', () => connection.close());
  });

  speak.on('connection', (ws) => {
    const connection = new SpeakConnection(ws);
    ws.on('message', (data, isBinary) => connection.onMessage(data, isBinary));
    ws.on('close', () => connection.close());
    ws.on('error', () => connection.close());
  });

  return { listen, speak };
}

export const __test = { ListenConnection, SpeakConnection, ProviderSpeech };
