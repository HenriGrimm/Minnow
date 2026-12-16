/**
 * One dictation session inside the voice engine.
 *
 * Audio (16 kHz mono) goes through Silero VAD in 32 ms windows. While an
 * utterance is open, the audio heard so far is re-decoded about every 400 ms
 * of audio and sent as a partial. When the VAD closes the utterance, that
 * segment is decoded once more and sent as final, with word times when asked.
 * Parakeet is an offline model: decoding whole utterances keeps its accuracy,
 * where fixed-size chunks would roughly double the error rate.
 *
 * With no decoder (provider dictation), each closed utterance is sent as a
 * `segment` with its samples instead, for the host to upload.
 *
 * Pure apart from the VAD and decoder it is given, so tests drive it with fakes.
 */

export const SAMPLE_RATE = 16_000;
export const VAD_WINDOW = 512;
/** Audio kept before the VAD fires, so a partial starts at the first word. */
const LOOKBACK_SAMPLES = Math.round(0.5 * SAMPLE_RATE);
const DEFAULT_PARTIAL_EVERY_MS = 400;

/**
 * @typedef {{ start: number, samples: Float32Array }} SpeechSegment
 * @typedef {{
 *   acceptWaveform(samples: Float32Array): void,
 *   isDetected(): boolean,
 *   isEmpty(): boolean,
 *   front(enableExternalBuffer?: boolean): SpeechSegment,
 *   pop(): void,
 *   flush(): void,
 * }} VadLike
 * @typedef {{ text?: string, tokens?: string[], timestamps?: number[], durations?: number[] }} DecodeResult
 * @typedef {{ t: number, w: string }} WordTime
 * @typedef {(
 *   | { type: 'partial', utterance: number, text: string }
 *   | { type: 'final', utterance: number, text: string, t0: number, t1: number, words?: WordTime[] }
 *   | { type: 'segment', utterance: number, t0: number, t1: number, samples: Float32Array }
 *   | { type: 'done' }
 *   | { type: 'error', message: string }
 * )} ListenEvent
 */

/** @param {number} samples */
const toMs = (samples) => Math.round((samples / SAMPLE_RATE) * 1000);

/**
 * Words with their start times from a transducer result. A token that starts
 * with a space starts a word; others (subwords, punctuation, apostrophes) join
 * the word before them.
 * @param {DecodeResult} result
 * @param {number} offsetMs Start of the segment in session time.
 * @returns {WordTime[]}
 */
export function wordsFromResult(result, offsetMs) {
  const tokens = Array.isArray(result.tokens) ? result.tokens : [];
  const times = Array.isArray(result.timestamps) ? result.timestamps : [];
  /** @type {WordTime[]} */
  const words = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? '';
    const t = offsetMs + Math.round((Number(times[i]) || 0) * 1000);
    const startsWord = /^\s/.test(token) || words.length === 0;
    const text = token.replace(/^\s+/, '');
    if (!text) continue;
    if (startsWord) words.push({ t, w: text });
    else words[words.length - 1].w += text;
  }
  return words.filter((word) => /[\p{L}\p{N}]/u.test(word.w));
}

/** Int16 PCM to float samples in [-1, 1]. */
export function int16ToFloat32(pcm) {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) out[i] = pcm[i] / 32768;
  return out;
}

export class ListenSession {
  /**
   * @param {{
   *   vad: VadLike,
   *   decode?: ((samples: Float32Array) => Promise<DecodeResult>) | null,
   *   emit: (event: ListenEvent) => void,
   *   words?: boolean,
   *   partialEveryMs?: number,
   * }} options
   */
  constructor({ vad, decode = null, emit, words = false, partialEveryMs = DEFAULT_PARTIAL_EVERY_MS }) {
    this.vad = vad;
    this.decode = decode;
    this.emit = emit;
    this.words = words;
    this.partialEverySamples = Math.round((partialEveryMs / 1000) * SAMPLE_RATE);
    /** Samples not yet handed to the VAD (fewer than one window). */
    this.pending = new Float32Array(0);
    /** Samples handed to the VAD since the session began. */
    this.fed = 0;
    /** Recent audio, from `bufferStart` (absolute sample index) to `fed`. */
    this.buffer = new Float32Array(SAMPLE_RATE * 4);
    this.bufferLength = 0;
    this.bufferStart = 0;
    this.open = false;
    this.openStart = 0;
    this.lastFinalEnd = 0;
    this.utterance = 0;
    this.sinceLastPartial = 0;
    this.partialBusy = false;
    this.lastPartialText = '';
    /** Decodes run one at a time, so finals arrive in order and after their partials. */
    this.chain = Promise.resolve();
    this.cancelled = false;
    this.stopped = false;
  }

  /** @param {Float32Array} samples */
  accept(samples) {
    if (this.stopped || this.cancelled || !samples.length) return;
    let input = samples;
    if (this.pending.length) {
      input = new Float32Array(this.pending.length + samples.length);
      input.set(this.pending);
      input.set(samples, this.pending.length);
    }
    let offset = 0;
    while (input.length - offset >= VAD_WINDOW) {
      this.feedWindow(input.subarray(offset, offset + VAD_WINDOW));
      offset += VAD_WINDOW;
    }
    this.pending = input.slice(offset);
  }

  /** Finish: flush the VAD, decode what is left, then emit `done`. */
  async stop() {
    if (this.stopped || this.cancelled) return;
    if (this.pending.length) {
      const last = new Float32Array(VAD_WINDOW);
      last.set(this.pending);
      this.pending = new Float32Array(0);
      this.feedWindow(last);
    }
    this.stopped = true;
    try {
      this.vad.flush();
      this.drainSegments();
    } catch (error) {
      this.emit({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
    await this.chain;
    if (!this.cancelled) this.emit({ type: 'done' });
  }

  /** Drop everything; nothing more is emitted. */
  cancel() {
    this.cancelled = true;
  }

  /** @param {Float32Array} window */
  feedWindow(window) {
    this.vad.acceptWaveform(window);
    this.append(window);
    this.fed += window.length;
    if (this.vad.isDetected() && !this.open) this.openUtterance();
    this.drainSegments();
    if (this.open) {
      this.sinceLastPartial += window.length;
      if (this.sinceLastPartial >= this.partialEverySamples) this.schedulePartial();
    } else {
      this.trimBuffer(this.fed - LOOKBACK_SAMPLES);
    }
  }

  openUtterance() {
    this.open = true;
    this.openStart = Math.max(this.lastFinalEnd, this.fed - LOOKBACK_SAMPLES, this.bufferStart);
    this.sinceLastPartial = 0;
    this.lastPartialText = '';
  }

  drainSegments() {
    while (!this.vad.isEmpty()) {
      const segment = this.vad.front(false);
      this.vad.pop();
      this.finalize({ start: segment.start, samples: Float32Array.from(segment.samples) });
    }
  }

  /** @param {SpeechSegment} segment */
  finalize(segment) {
    const utterance = this.utterance;
    this.utterance += 1;
    const end = segment.start + segment.samples.length;
    this.lastFinalEnd = Math.max(this.lastFinalEnd, end);
    const hadPartial = this.lastPartialText !== '';
    this.open = false;
    this.lastPartialText = '';
    if (this.vad.isDetected() && !this.stopped) this.openUtterance();
    this.trimBuffer(this.open ? this.openStart : this.fed - LOOKBACK_SAMPLES);
    const t0 = toMs(segment.start);
    const t1 = toMs(end);
    this.enqueue(async () => {
      if (!this.decode) {
        this.emit({ type: 'segment', utterance, t0, t1, samples: segment.samples });
        return;
      }
      const result = await this.decode(segment.samples);
      const text = String(result?.text ?? '').trim();
      if (!text && !hadPartial) return;
      /** @type {ListenEvent} */
      const event = { type: 'final', utterance, text, t0, t1 };
      if (this.words && text) event.words = wordsFromResult(result, t0);
      this.emit(event);
    });
  }

  schedulePartial() {
    if (!this.decode || this.partialBusy || this.stopped) return;
    this.sinceLastPartial = 0;
    const utterance = this.utterance;
    const from = Math.max(this.openStart, this.bufferStart) - this.bufferStart;
    const samples = this.buffer.slice(from, this.bufferLength);
    if (samples.length < SAMPLE_RATE * 0.25) return;
    this.partialBusy = true;
    this.enqueue(async () => {
      try {
        if (utterance !== this.utterance || !this.open) return;
        const result = await this.decode(samples);
        const text = String(result?.text ?? '').trim();
        if (utterance !== this.utterance || !text || text === this.lastPartialText) return;
        this.lastPartialText = text;
        this.emit({ type: 'partial', utterance, text });
      } finally {
        this.partialBusy = false;
      }
    });
  }

  /** @param {() => Promise<void>} task */
  enqueue(task) {
    this.chain = this.chain.then(async () => {
      if (this.cancelled) return;
      try {
        await task();
      } catch (error) {
        if (!this.cancelled) this.emit({ type: 'error', message: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  /** @param {Float32Array} window */
  append(window) {
    if (this.bufferLength + window.length > this.buffer.length) {
      const grown = new Float32Array(Math.max(this.buffer.length * 2, this.bufferLength + window.length));
      grown.set(this.buffer.subarray(0, this.bufferLength));
      this.buffer = grown;
    }
    this.buffer.set(window, this.bufferLength);
    this.bufferLength += window.length;
  }

  /** Forget audio before absolute sample `keepFrom`. */
  trimBuffer(keepFrom) {
    const drop = Math.min(this.bufferLength, Math.max(0, keepFrom - this.bufferStart));
    if (drop <= 0) return;
    this.buffer.copyWithin(0, drop, this.bufferLength);
    this.bufferLength -= drop;
    this.bufferStart += drop;
  }
}
