/**
 * Read aloud: text goes to `/api/voice/speak` and comes back as audio a
 * sentence at a time, played gaplessly on one AudioContext routed to the
 * chosen speaker. One reading plays at a time; starting another stops it.
 *
 * The system voice reads instead when it is the chosen engine, and as the
 * fallback while the on-device voice is still downloading.
 */

import { withSessionToken } from '../api/session-token';
import { getVoiceSettingsSync, loadVoiceSettings } from './config';
import { takeSpeechSentences } from './speech-sentences';
import { systemSpeechAvailable } from './system-voice';

export type SpeechErrorAction = 'open-voice-settings' | 'retry' | 'download';

export interface SpeechError {
  code: string;
  message: string;
  action?: SpeechErrorAction;
}

export interface SpeakOptions {
  /** More text will follow through `append()`; call `end()` after the last. */
  streaming?: boolean;
  /** An on-device voice id, to preview it. */
  voice?: string;
  speed?: number;
  /** Shown on the Reading pill. */
  label?: string;
  onStart?: () => void;
  onError?: (error: SpeechError) => void;
}

export interface SpeechHandle {
  readonly id: string;
  append(text: string): void;
  end(): void;
  cancel(): void;
  /** Settles when the reading finishes, fails or is cancelled. */
  readonly done: Promise<void>;
}

export interface ReadingState {
  id: string;
  label: string;
  /** 'system' while the system voice reads. */
  source: 'device' | 'provider' | 'system';
}

type ServerMessage = {
  type: string;
  id?: string;
  seq?: number;
  sampleRate?: number;
  format?: 'pcm16' | 'encoded';
  mime?: string;
  code?: string;
  message?: string;
  action?: SpeechErrorAction;
};

const readingListeners = new Set<(state: ReadingState | null) => void>();
let reading: ReadingState | null = null;
let current: SpeechJob | null = null;
let nextId = 0;

/** Follow what is being read aloud (for the Reading pill and the speaker buttons). */
export function onReadingChange(listener: (state: ReadingState | null) => void): () => void {
  readingListeners.add(listener);
  listener(reading);
  return () => readingListeners.delete(listener);
}

export function getReading(): ReadingState | null {
  return reading;
}

function setReading(state: ReadingState | null): void {
  reading = state;
  for (const listener of readingListeners) listener(state);
}

// ── Playback ────────────────────────────────────────────────────────────────

let context: AudioContext | null = null;
let contextSinkId = '';

async function getContext(): Promise<AudioContext> {
  const sinkId = getVoiceSettingsSync().audio.outputDeviceId;
  if (!context || context.state === 'closed') {
    context = new AudioContext({ latencyHint: 'playback' });
    contextSinkId = '';
  }
  if (sinkId !== contextSinkId) {
    const withSink = context as AudioContext & { setSinkId?: (id: string) => Promise<void> };
    if (typeof withSink.setSinkId === 'function') {
      await withSink.setSinkId(sinkId).catch(() => undefined);
    }
    contextSinkId = sinkId;
  }
  if (context.state === 'suspended') await context.resume().catch(() => undefined);
  return context;
}

/** Plays audio pieces back to back, in the order they were queued. */
class GaplessPlayer {
  private sources = new Set<AudioBufferSourceNode>();
  private playhead = 0;
  private chain: Promise<void> = Promise.resolve();
  private stopped = false;
  private idleWaiters: (() => void)[] = [];
  started = false;
  onFirstSound: (() => void) | null = null;

  /** @param pcm 16-bit samples at `sampleRate` */
  enqueuePcm(pcm: Int16Array, sampleRate: number): void {
    this.enqueue(async (ctx) => {
      const buffer = ctx.createBuffer(1, pcm.length, sampleRate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i += 1) channel[i] = pcm[i] / 32768;
      return buffer;
    });
  }

  /** An encoded file (mp3, wav, …) from a provider. */
  enqueueEncoded(data: ArrayBuffer): void {
    this.enqueue((ctx) => ctx.decodeAudioData(data));
  }

  private enqueue(make: (ctx: AudioContext) => Promise<AudioBuffer>): void {
    this.chain = this.chain.then(async () => {
      if (this.stopped) return;
      const ctx = await getContext();
      const buffer = await make(ctx).catch(() => null);
      if (!buffer || this.stopped) return;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      const startAt = Math.max(ctx.currentTime + 0.03, this.playhead);
      source.start(startAt);
      this.playhead = startAt + buffer.duration;
      this.sources.add(source);
      source.onended = () => {
        this.sources.delete(source);
        if (!this.sources.size) this.resolveIdle();
      };
      if (!this.started) {
        this.started = true;
        this.onFirstSound?.();
      }
    });
  }

  /** Resolves once everything queued so far has played. */
  async whenIdle(): Promise<void> {
    await this.chain;
    if (!this.sources.size || this.stopped) return;
    await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  private resolveIdle(): void {
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  stop(): void {
    this.stopped = true;
    for (const source of this.sources) {
      try { source.stop(); } catch { /* not started */ }
    }
    this.sources.clear();
    this.resolveIdle();
  }
}

// ── The speak socket ────────────────────────────────────────────────────────

let socket: WebSocket | null = null;
let socketReady: Promise<WebSocket> | null = null;
let pendingAudio: ServerMessage | null = null;
const socketJobs = new Map<string, SpeechJob>();

function speakSocketUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return withSessionToken(`${proto}//${window.location.host}/api/voice/speak`);
}

function openSocket(): Promise<WebSocket> {
  if (socket && socket.readyState === WebSocket.OPEN && socketReady) return socketReady;
  if (socketReady && socket?.readyState === WebSocket.CONNECTING) return socketReady;
  socketReady = new Promise((resolve, reject) => {
    const ws = new WebSocket(speakSocketUrl());
    ws.binaryType = 'arraybuffer';
    socket = ws;
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error('Minnow could not reach its voice service.'));
    ws.onclose = () => {
      if (socket === ws) {
        socket = null;
        socketReady = null;
      }
      for (const job of [...socketJobs.values()]) job.socketClosed();
    };
    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        let msg: ServerMessage;
        try {
          msg = JSON.parse(event.data) as ServerMessage;
        } catch {
          return;
        }
        if (msg.type === 'audio') {
          pendingAudio = msg;
          return;
        }
        const job = msg.id ? socketJobs.get(msg.id) : undefined;
        if (msg.type === 'done') job?.serverDone();
        else if (msg.type === 'error') job?.serverError(msg);
        return;
      }
      const header = pendingAudio;
      pendingAudio = null;
      const job = header?.id ? socketJobs.get(header.id) : undefined;
      if (!header || !job) return;
      job.serverAudio(header, event.data as ArrayBuffer);
    };
  });
  socketReady.catch(() => {
    socketReady = null;
  });
  return socketReady;
}

/** One reading: socket-backed, or the system voice. */
class SpeechJob implements SpeechHandle {
  readonly id = `r${Date.now().toString(36)}${(nextId++).toString(36)}`;
  readonly done: Promise<void>;
  private resolveDone!: () => void;
  private player = new GaplessPlayer();
  private text = '';
  private sentToServer = 0;
  private ended = false;
  private finished = false;
  private mode: 'socket' | 'system' = 'socket';
  private ws: WebSocket | null = null;
  private systemBuffer = '';
  private systemPending = 0;

  constructor(initial: string, private readonly options: SpeakOptions) {
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve;
    });
    this.text = initial;
    this.ended = !options.streaming;
    this.player.onFirstSound = () => options.onStart?.();
  }

  async begin(): Promise<void> {
    const settings = await loadVoiceSettings().catch(() => getVoiceSettingsSync());
    if (this.finished) return;
    if (!settings.readAloud.enabled && !this.options.voice) {
      this.fail({ code: 'disabled', message: 'Read aloud is turned off.', action: 'open-voice-settings' });
      return;
    }
    const source = settings.readAloud.engine === 'system' ? 'system' : settings.readAloud.engine;
    setReading({ id: this.id, label: this.options.label ?? 'Reading', source });
    if (settings.readAloud.engine === 'system') {
      this.switchToSystem();
      return;
    }
    try {
      const ws = await openSocket();
      if (this.finished) return;
      this.ws = ws;
      socketJobs.set(this.id, this);
      ws.send(JSON.stringify({
        type: 'speak',
        id: this.id,
        text: this.text,
        final: this.ended,
        ...(this.options.voice ? { voice: this.options.voice } : {}),
        ...(this.options.speed ? { speed: this.options.speed } : {}),
      }));
      this.sentToServer = this.text.length;
    } catch {
      this.switchToSystem();
    }
  }

  append(text: string): void {
    if (this.finished || this.ended || !text) return;
    this.text += text;
    if (this.mode === 'system') {
      this.systemBuffer += text;
      this.pumpSystem();
    } else if (this.ws?.readyState === WebSocket.OPEN && socketJobs.has(this.id)) {
      this.ws.send(JSON.stringify({ type: 'append', id: this.id, text: this.text.slice(this.sentToServer) }));
      this.sentToServer = this.text.length;
    }
  }

  end(): void {
    if (this.finished || this.ended) return;
    this.ended = true;
    if (this.mode === 'system') {
      this.pumpSystem();
    } else if (this.ws?.readyState === WebSocket.OPEN && socketJobs.has(this.id)) {
      const rest = this.text.slice(this.sentToServer);
      if (rest) this.ws.send(JSON.stringify({ type: 'append', id: this.id, text: rest }));
      this.sentToServer = this.text.length;
      this.ws.send(JSON.stringify({ type: 'end', id: this.id }));
    }
  }

  cancel(): void {
    if (this.finished) return;
    if (this.ws?.readyState === WebSocket.OPEN && socketJobs.has(this.id)) {
      this.ws.send(JSON.stringify({ type: 'cancel', id: this.id }));
    }
    if (this.mode === 'system' && systemSpeechAvailable()) window.speechSynthesis.cancel();
    this.finish();
  }

  serverAudio(header: ServerMessage, data: ArrayBuffer): void {
    if (this.finished) return;
    if (header.format === 'encoded') this.player.enqueueEncoded(data);
    else this.player.enqueuePcm(new Int16Array(data), header.sampleRate ?? 24_000);
  }

  serverDone(): void {
    socketJobs.delete(this.id);
    void this.player.whenIdle().then(() => this.finish());
  }

  serverError(msg: ServerMessage): void {
    socketJobs.delete(this.id);
    // The on-device voice is still downloading, or the settings chose the system voice.
    if ((msg.code === 'downloading' || msg.code === 'system-voice') && !this.player.started) {
      this.switchToSystem();
      return;
    }
    this.fail({
      code: msg.code ?? 'failed',
      message: msg.message ?? 'Read aloud failed.',
      ...(msg.action ? { action: msg.action } : {}),
    });
  }

  socketClosed(): void {
    if (this.finished || !socketJobs.has(this.id)) return;
    socketJobs.delete(this.id);
    if (!this.player.started) this.switchToSystem();
    else this.fail({ code: 'connection', message: 'Read aloud stopped: the voice service went away.', action: 'retry' });
  }

  private switchToSystem(): void {
    if (this.finished) return;
    if (!systemSpeechAvailable()) {
      this.fail({ code: 'no-voice', message: 'No voice is available to read aloud yet.', action: 'open-voice-settings' });
      return;
    }
    this.mode = 'system';
    if (reading?.id === this.id) setReading({ ...reading, source: 'system' });
    window.speechSynthesis.cancel();
    this.systemBuffer = this.text;
    this.pumpSystem();
  }

  private pumpSystem(): void {
    if (this.finished) return;
    const settings = getVoiceSettingsSync();
    const { sentences, rest } = takeSpeechSentences(this.systemBuffer, this.ended);
    this.systemBuffer = rest;
    const voice = settings.readAloud.system.voiceUri
      ? window.speechSynthesis.getVoices().find((v) => v.voiceURI === settings.readAloud.system.voiceUri)
      : undefined;
    for (const sentence of sentences) {
      const utterance = new SpeechSynthesisUtterance(sentence);
      if (voice) utterance.voice = voice;
      utterance.rate = this.options.speed ?? settings.readAloud.speed;
      this.systemPending += 1;
      utterance.onstart = () => {
        if (!this.player.started) {
          this.player.started = true;
          this.options.onStart?.();
        }
      };
      const settle = () => {
        this.systemPending -= 1;
        if (this.ended && !this.systemPending && !this.systemBuffer.trim()) this.finish();
      };
      utterance.onend = settle;
      utterance.onerror = settle;
      window.speechSynthesis.speak(utterance);
    }
    if (this.ended && !this.systemPending && !this.systemBuffer.trim()) this.finish();
  }

  private fail(error: SpeechError): void {
    if (this.finished) return;
    this.options.onError?.(error);
    this.finish();
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    socketJobs.delete(this.id);
    this.player.stop();
    if (current === this) current = null;
    if (reading?.id === this.id) setReading(null);
    this.resolveDone();
  }
}

/**
 * Read `text` aloud, stopping whatever is being read now. With
 * `streaming: true`, more text follows through `append()` until `end()`.
 */
export function speak(text: string, options: SpeakOptions = {}): SpeechHandle {
  stopSpeaking();
  const job = new SpeechJob(text, options);
  current = job;
  void job.begin();
  return job;
}

/** Stop what is being read aloud. */
export function stopSpeaking(): void {
  current?.cancel();
  current = null;
}

export function isSpeaking(): boolean {
  return current !== null;
}
