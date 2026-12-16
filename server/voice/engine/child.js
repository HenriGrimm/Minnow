/**
 * The voice engine: a child process that owns sherpa-onnx and the speech
 * models, and does nothing but turn audio into text and text into audio.
 *
 * It runs apart from the tool server so a native crash costs one utterance,
 * not the server, and so its onnxruntime never shares a process with the one
 * embeddings load. Spawned by engine-host.js with an IPC channel
 * (serialization: 'advanced', so audio travels as typed arrays). CPU only:
 * the GPU belongs to the chat model.
 *
 * Messages in:  init, listen.open/audio/stop/cancel, speak.open/text/end/cancel, unload
 * Messages out: ready, listen.ready/partial/final/segment/done/error,
 *               speak.audio/done/error, fatal
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { ListenSession, SAMPLE_RATE, int16ToFloat32 } from './listen-session.js';
import { cutAtWords, normalizeForSpeech, takeSentences } from './speech-text.js';
import { parseTokenVocabulary, textToPhonemes, warmPhonemizer } from './phonemes.js';

const require = createRequire(import.meta.url);

/** @type {any} */
let sherpa = null;
let threads = 2;
let vadPath = '';

/** @type {Map<string, Promise<any>>} model id → OfflineRecognizer */
const recognizers = new Map();
/** @type {Map<string, Promise<unknown>>} model id → serial decode chain */
const decodeChains = new Map();
/** @type {{ key: string, tts: Promise<{ tts: any, vocabulary: Set<string> }> } | null} */
let speech = null;
let speechChain = Promise.resolve();

/**
 * @typedef {{ session: ListenSession | null, backlog: Float32Array[], closed: boolean }} ListenEntry
 * @typedef {{ rid: string, voice: number, language: string, speed: number, buffer: string, queue: string[],
 *   ended: boolean, cancelled: boolean, running: boolean, seq: number, model: any,
 *   audioSeconds: number, firstAudioAt: number }} SpeakJob
 */
/** @type {Map<string, ListenEntry>} */
const listens = new Map();
/** @type {Map<string, SpeakJob>} */
const speaks = new Map();
/** Words in the first piece of a reply: about a second of work, then the voice is heard. */
const FIRST_PIECE_WORDS = 7;
/** Plan to finish a piece with this share of the buffered audio still to play. */
const PIECE_SAFETY = 0.75;
/** Seconds of synthesis per word on this machine, measured as pieces are voiced. */
let secondsPerWord = 0.15;

/** @param {Record<string, unknown>} message */
function send(message) {
  try {
    process.send?.(message);
  } catch {
    // The host went away; it will not read this.
  }
}

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

function loadSherpa() {
  sherpa ??= require('sherpa-onnx-node');
  return sherpa;
}

// ── Recognition ─────────────────────────────────────────────────────────────

/** @param {{ id: string, files: Record<string, string> }} model */
function getRecognizer(model) {
  let recognizer = recognizers.get(model.id);
  if (!recognizer) {
    const { OfflineRecognizer } = loadSherpa();
    recognizer = OfflineRecognizer.createAsync({
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: model.files['encoder.int8.onnx'],
          decoder: model.files['decoder.int8.onnx'],
          joiner: model.files['joiner.int8.onnx'],
        },
        tokens: model.files['tokens.txt'],
        numThreads: threads,
        provider: 'cpu',
        debug: 0,
        modelType: 'nemo_transducer',
      },
      decodingMethod: 'greedy_search',
    });
    recognizers.set(model.id, recognizer);
    recognizer.catch(() => recognizers.delete(model.id));
  }
  return recognizer;
}

/** @param {string} modelId @param {any} recognizer */
function decoderFor(modelId, recognizer) {
  return (/** @type {Float32Array} */ samples) => {
    const previous = decodeChains.get(modelId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
      return recognizer.decodeAsync(stream);
    });
    decodeChains.set(modelId, next);
    return next;
  };
}

function createVad() {
  const { Vad } = loadSherpa();
  return new Vad({
    sileroVad: {
      model: vadPath,
      threshold: 0.45,
      minSilenceDuration: 0.45,
      minSpeechDuration: 0.2,
      maxSpeechDuration: 20,
      windowSize: 512,
    },
    sampleRate: SAMPLE_RATE,
    numThreads: 1,
    provider: 'cpu',
    debug: 0,
  }, 60);
}

/** @param {{ sid: string, model: { id: string, files: Record<string, string> } | null, words?: boolean }} msg */
async function openListen(msg) {
  /** @type {ListenEntry} */
  const entry = { session: null, backlog: [], closed: false };
  listens.set(msg.sid, entry);
  try {
    let decode = null;
    if (msg.model) {
      const recognizer = await getRecognizer(msg.model);
      decode = decoderFor(msg.model.id, recognizer);
    }
    if (entry.closed) return;
    const session = new ListenSession({
      vad: createVad(),
      decode,
      words: msg.words === true,
      emit: (event) => {
        if (event.type === 'segment') {
          send({ ev: 'listen.segment', sid: msg.sid, utterance: event.utterance, t0: event.t0, t1: event.t1, samples: event.samples });
        } else if (event.type === 'done') {
          listens.delete(msg.sid);
          send({ ev: 'listen.done', sid: msg.sid });
        } else if (event.type === 'error') {
          send({ ev: 'listen.error', sid: msg.sid, message: event.message });
        } else {
          const { type, ...rest } = event;
          send({ ...rest, ev: `listen.${type}`, sid: msg.sid });
        }
      },
    });
    entry.session = session;
    send({ ev: 'listen.ready', sid: msg.sid });
    for (const samples of entry.backlog.splice(0)) session.accept(samples);
    if (entry.stopRequested) void session.stop();
  } catch (error) {
    listens.delete(msg.sid);
    send({ ev: 'listen.error', sid: msg.sid, message: messageOf(error), fatal: true });
  }
}

/** @param {{ sid: string, pcm: Int16Array }} msg */
function listenAudio(msg) {
  const entry = listens.get(msg.sid);
  if (!entry || entry.closed) return;
  const samples = int16ToFloat32(msg.pcm);
  if (entry.session) entry.session.accept(samples);
  else entry.backlog.push(samples);
}

/** @param {{ sid: string }} msg */
function stopListen(msg) {
  const entry = listens.get(msg.sid);
  if (!entry) {
    send({ ev: 'listen.done', sid: msg.sid });
    return;
  }
  if (entry.session) void entry.session.stop();
  else entry.stopRequested = true;
}

/** @param {{ sid: string }} msg */
function cancelListen(msg) {
  const entry = listens.get(msg.sid);
  if (!entry) return;
  entry.closed = true;
  entry.session?.cancel();
  listens.delete(msg.sid);
}

// ── Speech ──────────────────────────────────────────────────────────────────

/** @param {{ files: Record<string, string> }} model */
function getSpeech(model) {
  const key = model.files['model.onnx'];
  if (speech?.key === key) return speech.tts;
  const { OfflineTts } = loadSherpa();
  const tts = Promise.all([
    OfflineTts.createAsync({
      model: {
        kokoro: { model: model.files['model.onnx'], voices: model.files['voices.bin'], tokens: model.files['tokens.txt'] },
        numThreads: threads,
        provider: 'cpu',
        debug: 0,
      },
      maxNumSentences: 1,
    }),
    fs.promises.readFile(model.files['tokens.txt'], 'utf8'),
    warmPhonemizer(),
  ]).then(([instance, tokens]) => ({ tts: instance, vocabulary: parseTokenVocabulary(tokens) }));
  speech = { key, tts };
  tts.catch(() => { if (speech?.tts === tts) speech = null; });
  return tts;
}

/** @param {{ rid: string, model: any, voice: number, language: string, speed: number }} msg */
function openSpeak(msg) {
  speaks.set(msg.rid, {
    rid: msg.rid,
    model: msg.model,
    voice: msg.voice,
    language: msg.language || 'en-us',
    speed: Math.min(2, Math.max(0.5, Number(msg.speed) || 1)),
    buffer: '',
    queue: [],
    ended: false,
    cancelled: false,
    running: false,
    seq: 0,
    audioSeconds: 0,
    firstAudioAt: 0,
  });
  void getSpeech(msg.model).catch((error) => failSpeak(msg.rid, error));
}

/** @param {string} rid @param {unknown} error */
function failSpeak(rid, error) {
  const job = speaks.get(rid);
  if (!job || job.cancelled) return;
  speaks.delete(rid);
  send({ ev: 'speak.error', rid, message: messageOf(error) });
}

/** @param {{ rid: string, text: string }} msg */
function speakText(msg) {
  const job = speaks.get(msg.rid);
  if (!job || job.cancelled) return;
  job.buffer += msg.text;
  queueSentences(job);
}

/** @param {{ rid: string }} msg */
function endSpeak(msg) {
  const job = speaks.get(msg.rid);
  if (!job || job.cancelled) return;
  job.ended = true;
  queueSentences(job);
}

/** @param {SpeakJob} job */
function queueSentences(job) {
  const { sentences, rest } = takeSentences(job.buffer, job.ended);
  job.buffer = rest;
  job.queue.push(...sentences);
  void runSpeak(job);
}

/** @param {SpeakJob} job */
async function runSpeak(job) {
  if (job.running) return;
  job.running = true;
  try {
    const { tts, vocabulary } = await getSpeech(job.model);
    while (!job.cancelled && job.queue.length) {
      const [piece, rest] = cutAtWords(job.queue.shift() ?? '', wordsThatFit(job));
      if (rest) job.queue.unshift(rest);
      const text = normalizeForSpeech(piece);
      if (!/[\p{L}\p{N}]/u.test(text)) continue;
      const started = performance.now();
      const phonemes = await textToPhonemes(text, job.language, vocabulary);
      if (!phonemes || job.cancelled) continue;
      const codepoints = Array.from(phonemes).map((ch) => /** @type {number} */ (ch.codePointAt(0)));
      const audio = await enqueueSpeech(() => tts.generateAsync({
        text: '',
        sid: job.voice,
        speed: job.speed,
        generationConfig: { sid: job.voice, speed: job.speed, phonemeCodepoints: [codepoints] },
      }));
      if (job.cancelled) break;
      const words = piece.trim().split(/\s+/).length;
      secondsPerWord = 0.7 * secondsPerWord + 0.3 * ((performance.now() - started) / 1000 / words);
      const pcm = float32ToInt16(audio.samples);
      if (!pcm.length) continue;
      if (!job.firstAudioAt) job.firstAudioAt = performance.now();
      job.audioSeconds += pcm.length / audio.sampleRate;
      send({ ev: 'speak.audio', rid: job.rid, seq: job.seq++, sampleRate: audio.sampleRate, pcm });
    }
  } catch (error) {
    failSpeak(job.rid, error);
    return;
  } finally {
    job.running = false;
  }
  if (job.cancelled) return;
  if (job.queue.length) {
    void runSpeak(job);
    return;
  }
  if (job.ended && !job.buffer.trim()) {
    speaks.delete(job.rid);
    send({ ev: 'speak.done', rid: job.rid });
  }
}

/**
 * How many words the voice can finish before the audio already sent runs out, so
 * a long sentence after a short one is cut instead of leaving a silence. Before any
 * audio, a short first piece; the per-word time includes waiting for other jobs.
 * @param {SpeakJob} job
 */
function wordsThatFit(job) {
  if (!job.firstAudioAt) return FIRST_PIECE_WORDS;
  const ahead = job.audioSeconds - (performance.now() - job.firstAudioAt) / 1000;
  return Math.max(FIRST_PIECE_WORDS, Math.floor((ahead * PIECE_SAFETY) / secondsPerWord));
}

/** One synthesis at a time: a sherpa TTS instance is not shared across threads. */
function enqueueSpeech(task) {
  const next = speechChain.catch(() => undefined).then(task);
  speechChain = next;
  return next;
}

/** @param {{ rid: string }} msg */
function cancelSpeak(msg) {
  const job = speaks.get(msg.rid);
  if (!job) return;
  job.cancelled = true;
  speaks.delete(msg.rid);
}

/** @param {Float32Array} samples */
function float32ToInt16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    out[i] = v < 0 ? v * 32768 : v * 32767;
  }
  return out;
}

// ── Messages ────────────────────────────────────────────────────────────────

/** @param {any} msg */
async function handle(msg) {
  switch (msg?.op) {
    case 'init':
      threads = Math.max(1, Math.min(8, Number(msg.threads) || 2));
      vadPath = String(msg.vadPath ?? '');
      loadSherpa();
      send({ ev: 'ready', pid: process.pid });
      return;
    case 'warm':
      if (msg.recognizer) await getRecognizer(msg.recognizer);
      if (msg.speech) await getSpeech(msg.speech);
      send({ ev: 'warmed', id: msg.id });
      return;
    case 'listen.open': return openListen(msg);
    case 'listen.audio': return listenAudio(msg);
    case 'listen.stop': return stopListen(msg);
    case 'listen.cancel': return cancelListen(msg);
    case 'speak.open': return openSpeak(msg);
    case 'speak.text': return speakText(msg);
    case 'speak.end': return endSpeak(msg);
    case 'speak.cancel': return cancelSpeak(msg);
    case 'unload':
      process.exit(0);
      return;
    default:
  }
}

process.on('message', (msg) => {
  handle(msg).catch((error) => {
    if (msg?.op === 'warm') send({ ev: 'warmed', id: msg.id, error: messageOf(error) });
    else send({ ev: 'fatal', message: messageOf(error) });
  });
});
process.on('disconnect', () => process.exit(0));
process.on('uncaughtException', (error) => {
  send({ ev: 'fatal', message: messageOf(error) });
  process.exit(70);
});
