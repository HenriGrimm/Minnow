/**
 * Words for a recording.
 *
 * Live: streaming STT (local backend with streaming) stamps each segment with
 * clip time on arrival. A stream is replaced every 4½ minutes, inside the
 * server's per-session limit. Always, when a mic and STT are there: the mic is
 * also recorded as audio, in pieces of about two minutes that end at a pause,
 * and after Stop each piece is transcribed and spread over its own speech
 * bursts when streaming was not available, failed, or started after speech
 * did. Pieces keep word times close on long recordings. Pause closes the
 * stream, so nothing said while paused is transcribed.
 */

import { loadVoiceMeta, type VoiceAudioConfig } from '../../config/voice-meta';
import { ensureVoiceWorker } from '../../voice/api-client';
import { recordedBlobToWav } from '../../voice/recorded-audio';
import { SttStreamClient } from '../../voice/stt-stream-client';
import { alignSegmentsToBursts, type FluidSegment, type FluidSpeechBurst } from '../../lib/fluid-storyboard.mjs';
import { splitTextAcrossBursts } from './levels';

export interface SttStatusLite {
  enabled: boolean;
  backend?: 'builtin' | 'local' | 'provider';
  healthy?: boolean;
  streamingSupported?: boolean;
}

export interface ArrivedSegment {
  text: string;
  arrivedAt: number;
}

export interface TranscriberCallbacks {
  /** Clip time now. */
  now: () => number;
  /** True while someone is talking; audio pieces end at a pause. */
  speaking?: () => boolean;
  onWords: (words: { final: string; partial: string }) => void;
  onNote: (note: string) => void;
}

export async function fetchSttStatusLite(): Promise<SttStatusLite | null> {
  try {
    const response = await fetch('/api/stt/status', { cache: 'no-store' });
    if (!response.ok) return null;
    return (await response.json()) as SttStatusLite;
  } catch {
    return null;
  }
}

export async function loadAudioSettings(): Promise<VoiceAudioConfig | null> {
  try {
    return (await loadVoiceMeta()).audio;
  } catch {
    return null;
  }
}

function pickAudioMime(): string {
  for (const mime of ['audio/webm;codecs=opus', 'audio/webm']) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

async function transcribeAudio(blob: Blob): Promise<string> {
  const wav = await recordedBlobToWav(blob);
  const form = new FormData();
  form.append('file', wav, 'audio.wav');
  const response = await fetch('/api/stt/transcribe', { method: 'POST', body: form });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: unknown };
    throw new Error(typeof body.error === 'string' ? body.error : 'Transcription failed');
  }
  const data = (await response.json()) as { text?: unknown };
  return typeof data.text === 'string' ? data.text.trim() : '';
}

/** Audio pieces end at the first pause after this long. */
export const AUDIO_PIECE_MS = 120_000;
/** …and no later than this, pause or not. */
export const AUDIO_PIECE_MAX_MS = 150_000;
/** A stream is replaced before the server's 300 s session limit ends it. */
export const STREAM_ROTATE_MS = 270_000;

interface AudioPiece {
  from: number;
  to: number | null;
  recorder: MediaRecorder;
  chunks: Blob[];
  done: Promise<Blob | null>;
}

/** Bursts inside `[from, to]`, clipped to it. */
export function burstsWithin(bursts: FluidSpeechBurst[], from: number, to: number): FluidSpeechBurst[] {
  return bursts
    .filter(burst => burst.to > from && burst.from < to)
    .map(burst => ({ from: Math.max(from, burst.from), to: Math.min(to, burst.to) }));
}

export class FluidTranscriber {
  private readonly callbacks: TranscriberCallbacks;
  private readonly deviceId: string;
  private readonly audio: VoiceAudioConfig | null;
  private status: SttStatusLite | null = null;
  private mode: 'off' | 'stream' | 'batch' = 'off';
  private client: SttStreamClient | null = null;
  /** Clients whose segments still count: the live one and those draining after Pause or Stop. */
  private readonly listening = new Set<SttStreamClient>();
  /** Segments from streaming clients that have finished (one per resume). */
  private readonly arrived: ArrivedSegment[] = [];
  private partial = '';
  private streamFailed = false;
  /** Clip time the first stream became ready; speech before it was missed live. */
  private streamReadyAt: number | null = null;
  private mic: MediaStream | null = null;
  private readonly pieces: AudioPiece[] = [];
  private pieceTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(deviceId: string, audio: VoiceAudioConfig | null, callbacks: TranscriberCallbacks) {
    this.deviceId = deviceId;
    this.audio = audio;
    this.callbacks = callbacks;
  }

  get source(): 'stream' | 'batch' | 'none' {
    if (this.mode === 'off') return 'none';
    return this.mode === 'stream' && !this.streamFailed ? 'stream' : 'batch';
  }

  /** Decides the mode and starts listening. `mic` is the recording's mic stream. */
  async begin(mic: MediaStream | null): Promise<void> {
    if (!mic) return;
    this.status = await fetchSttStatusLite();
    if (this.closed) return;
    if (!this.status?.enabled) {
      this.mode = 'off';
      this.callbacks.onNote('No transcript: speech-to-text is off');
      return;
    }
    this.startAudioRecorder(mic);
    // The local worker may be asleep; wake it while recording rather than block the start.
    if (this.status.backend === 'local' && !this.status.healthy) void ensureVoiceWorker().catch(() => undefined);
    if (this.status.backend === 'local' && this.status.streamingSupported) {
      this.mode = 'stream';
      this.startStream();
      return;
    }
    this.mode = 'batch';
    if (this.status.backend === 'builtin') void fetch('/api/stt/prepare', { method: 'POST' }).catch(() => undefined);
  }

  private get recorder(): MediaRecorder | null {
    const piece = this.pieces[this.pieces.length - 1];
    return piece && piece.to === null ? piece.recorder : null;
  }

  pause(): void {
    if (this.recorder?.state === 'recording') this.recorder.pause();
    if (this.client) {
      const client = this.client;
      this.client = null;
      // Its final text is already in the segments it sent; nothing said from now on is heard.
      void client.stop().catch(() => undefined);
      this.partial = '';
      this.publish();
    }
  }

  resume(): void {
    if (this.recorder?.state === 'paused') this.recorder.resume();
    if (this.mode === 'stream' && !this.streamFailed && !this.client && !this.closed) this.startStream();
  }

  /** Words heard so far, stamped on arrival. */
  arrivedSegments(): ArrivedSegment[] {
    return this.arrived.slice();
  }

  /**
   * Stops listening. The caller aligns `arrivedSegments()` for the card now;
   * `refined` resolves with a better transcript when one comes (the one-pass
   * transcription, or streamed words that arrived after Stop), else null.
   */
  stop(durationMs: number, bursts: FluidSpeechBurst[]): { refined: Promise<{ segments: FluidSegment[]; source: 'stream' | 'batch' } | null> } {
    this.closed = true;
    const client = this.client;
    this.client = null;
    const arrivedAtStop = this.arrived.length;
    const streamed = client ? client.stop().catch(() => '') : Promise.resolve('');
    const audio = this.stopAudioRecorder();
    const needsBatch = this.mode === 'batch' || this.streamFailed ||
      (this.mode === 'stream' && (this.streamReadyAt === null ||
        bursts.some(burst => burst.from < (this.streamReadyAt ?? 0) - 300)));
    const refined = (async (): Promise<{ segments: FluidSegment[]; source: 'stream' | 'batch' } | null> => {
      // Give draining clients (Pause, Stop) a moment to deliver their last words.
      await Promise.race([streamed, new Promise(resolve => setTimeout(resolve, 4000))]);
      this.listening.clear();
      if (this.mode === 'off') return null;
      if (needsBatch) {
        const pieces = (await audio).filter(piece => piece.blob && piece.blob.size >= 1024);
        if (pieces.length) {
          const segments: FluidSegment[] = [];
          let failed = 0;
          let lastError = '';
          for (const piece of pieces) {
            const to = Math.min(durationMs, piece.to ?? durationMs);
            try {
              const text = await transcribeAudio(piece.blob!);
              if (text) segments.push(...splitTextAcrossBursts(text, burstsWithin(bursts, piece.from, to), to));
            } catch (error) {
              failed += 1;
              lastError = error instanceof Error ? error.message : 'transcription failed';
            }
          }
          if (failed === pieces.length) {
            this.callbacks.onNote(`No transcript: ${lastError}`);
          } else {
            if (failed) this.callbacks.onNote(`Part of the transcript is missing: ${lastError}`);
            return { segments: segments.sort((a, b) => a.from - b.from), source: 'batch' };
          }
        }
      }
      if (this.arrived.length > arrivedAtStop) {
        return { segments: alignSegmentsToBursts(this.arrived, bursts), source: 'stream' };
      }
      return null;
    })();
    return { refined };
  }

  close(): void {
    this.closed = true;
    for (const client of this.listening) client.close();
    this.listening.clear();
    this.client?.close();
    this.client = null;
    if (this.pieceTimer) clearInterval(this.pieceTimer);
    this.pieceTimer = null;
    for (const piece of this.pieces) {
      if (piece.recorder.state === 'inactive') continue;
      try {
        piece.recorder.stop();
      } catch {
        // Already stopped.
      }
    }
    this.pieces.length = 0;
    this.mic = null;
  }

  /** `replacing`: the stream this one takes over from, stopped once this one is ready. */
  private startStream(replacing: SttStreamClient | null = null): void {
    const client = new SttStreamClient({
      inputDeviceId: this.deviceId,
      echoCancellation: this.audio?.echoCancellation ?? true,
      noiseSuppression: this.audio?.noiseSuppression ?? true,
      autoGainControl: this.audio?.autoGainControl ?? true,
      onSegment: (text) => {
        const trimmed = text.trim();
        if (!trimmed || !this.listening.has(client)) return;
        this.arrived.push({ text: trimmed, arrivedAt: this.callbacks.now() });
        this.partial = '';
        this.publish();
      },
      onPartial: (text) => {
        if (this.client !== client) return;
        this.partial = text.trim();
        this.publish();
      },
      onError: () => {
        if (this.client !== client) return;
        this.streamFailed = true;
      },
    });
    this.client = client;
    this.listening.add(client);
    client.start().then(() => {
      if (this.streamReadyAt === null) this.streamReadyAt = this.callbacks.now();
      // The old stream keeps listening until this one hears; its last words still count.
      if (replacing) void replacing.stop().catch(() => undefined);
      setTimeout(() => {
        if (this.client === client && !this.closed) this.startStream(client);
      }, STREAM_ROTATE_MS);
    }).catch(() => {
      if (replacing) void replacing.stop().catch(() => undefined);
      if (this.client === client) {
        this.client = null;
        this.streamFailed = true;
      }
    });
  }

  private publish(): void {
    this.callbacks.onWords({ final: this.arrived.map(segment => segment.text).join(' '), partial: this.partial });
  }

  private startAudioRecorder(mic: MediaStream): void {
    if (!mic.getAudioTracks().length || typeof MediaRecorder === 'undefined') return;
    this.mic = mic;
    if (!this.startPiece()) return;
    this.pieceTimer = setInterval(() => this.rotatePiece(), 500);
  }

  /** A new audio piece from now; each is a complete file the STT can read on its own. */
  private startPiece(): boolean {
    const tracks = this.mic?.getAudioTracks().filter(track => track.readyState === 'live') ?? [];
    if (!tracks.length) return false;
    const mime = pickAudioMime();
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(new MediaStream(tracks), mime ? { mimeType: mime, audioBitsPerSecond: 32_000 } : undefined);
    } catch {
      return false;
    }
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    const done = new Promise<Blob | null>(resolve => {
      recorder.addEventListener('stop', () => resolve(chunks.length ? new Blob(chunks, { type: 'audio/webm' }) : null), { once: true });
    });
    try {
      recorder.start(5000);
    } catch {
      return false;
    }
    this.pieces.push({ from: Math.max(0, Math.round(this.callbacks.now())), to: null, recorder, chunks, done });
    return true;
  }

  private endPiece(piece: AudioPiece): void {
    piece.to = Math.max(piece.from, Math.round(this.callbacks.now()));
    if (piece.recorder.state === 'inactive') return;
    try {
      piece.recorder.stop();
    } catch {
      // Already stopped; `done` resolved with what it had.
    }
  }

  /** Ends a long piece at the first pause and starts the next. */
  private rotatePiece(): void {
    const piece = this.pieces[this.pieces.length - 1];
    if (this.closed || !piece || piece.to !== null || piece.recorder.state !== 'recording') return;
    const age = this.callbacks.now() - piece.from;
    if (age < AUDIO_PIECE_MS) return;
    if (age < AUDIO_PIECE_MAX_MS && this.callbacks.speaking?.()) return;
    // Start the next piece first, so no word falls between the two.
    const started = this.startPiece();
    if (!started) return;
    this.endPiece(piece);
  }

  /** Every piece with its audio, once each recorder has flushed. */
  private stopAudioRecorder(): Promise<{ from: number; to: number | null; blob: Blob | null }[]> {
    if (this.pieceTimer) clearInterval(this.pieceTimer);
    this.pieceTimer = null;
    for (const piece of this.pieces) if (piece.to === null) this.endPiece(piece);
    const pieces = this.pieces.slice();
    return Promise.all(pieces.map(async piece => ({
      from: piece.from,
      to: piece.to,
      // A recorder that never fires `stop` must not hold the transcript forever.
      blob: await Promise.race([piece.done, new Promise<null>(resolve => setTimeout(() => resolve(null), 5000))]),
    })));
  }
}
