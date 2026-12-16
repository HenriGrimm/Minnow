/**
 * Listening: the microphone, captured as 16 kHz mono Int16 in an AudioWorklet
 * and streamed to `/api/voice/listen` in 20 ms frames.
 *
 * The socket and the microphone open at the same moment and audio is sent
 * from the first frame, so nothing said while the engine starts is lost: the
 * server holds it until the model is ready. Dictation and Fluid both use this.
 */

import { withSessionToken } from '../api/session-token';
import type { VoiceSettings } from './config';

export const LISTEN_SAMPLE_RATE = 16_000;
const FRAME_SAMPLES = 320;

export type ListenErrorAction = 'open-voice-settings' | 'retry' | 'allow-microphone' | 'download';

export interface ListenWord {
  /** Start of the word, ms from the first audio frame. */
  t: number;
  w: string;
}

export interface ListenFinal {
  utterance: number;
  text: string;
  t0: number;
  t1: number;
  words?: ListenWord[];
}

export interface ListenError {
  code: string;
  message: string;
  action?: ListenErrorAction;
}

export interface ListenCallbacks {
  /** The server's engine state while it gets ready: download progress, then loading, then ready. */
  onState?: (state: { engine: 'downloading' | 'loading' | 'ready'; progress: number }) => void;
  onPartial?: (utterance: number, text: string) => void;
  onFinal?: (final: ListenFinal) => void;
  /** Level from 0 to 1, about 50 times a second. */
  onLevel?: (level: number) => void;
  /** The session ended with an error; `stop()` then resolves with what was heard. */
  onError?: (error: ListenError) => void;
}

export interface ListenOptions extends ListenCallbacks {
  purpose: 'dictation' | 'fluid';
  timestamps?: 'none' | 'word';
  /** Use this stream instead of opening the microphone; its tracks are left running. */
  stream?: MediaStream;
  audio?: VoiceSettings['audio'];
}

export class ListenFailure extends Error {
  constructor(readonly detail: ListenError) {
    super(detail.message);
  }
}

/**
 * The AudioWorklet: averages the input down to 16 kHz (or passes it through
 * when the context already runs at 16 kHz), converts to Int16 and posts
 * 20 ms frames with their peak level. Inline so no build step or extra file
 * has to serve it.
 */
const WORKLET_SOURCE = `
class MinnowPcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.target = options.processorOptions.targetRate;
    this.step = sampleRate / this.target;
    this.pos = 0;
    this.frame = new Int16Array(${FRAME_SAMPLES});
    this.fill = 0;
    this.peak = 0;
    this.acc = 0;
    this.count = 0;
  }
  push(value) {
    const v = Math.max(-1, Math.min(1, value));
    const abs = v < 0 ? -v : v;
    if (abs > this.peak) this.peak = abs;
    this.frame[this.fill++] = v < 0 ? v * 32768 : v * 32767;
    if (this.fill === this.frame.length) {
      this.port.postMessage({ pcm: this.frame, peak: this.peak }, [this.frame.buffer]);
      this.frame = new Int16Array(${FRAME_SAMPLES});
      this.fill = 0;
      this.peak = 0;
    }
  }
  process(inputs) {
    const channels = inputs[0];
    if (!channels || !channels.length) return true;
    const data = channels[0];
    if (this.step === 1) {
      for (let i = 0; i < data.length; i++) this.push(data[i]);
      return true;
    }
    for (let i = 0; i < data.length; i++) {
      this.acc += data[i];
      this.count += 1;
      this.pos += 1;
      if (this.pos >= this.step) {
        this.pos -= this.step;
        this.push(this.acc / this.count);
        this.acc = 0;
        this.count = 0;
      }
    }
    return true;
  }
}
registerProcessor('minnow-pcm-capture', MinnowPcmCapture);
`;

let workletUrl: string | null = null;

function getWorkletUrl(): string {
  workletUrl ??= URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
  return workletUrl;
}

function listenSocketUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return withSessionToken(`${proto}//${window.location.host}/api/voice/listen`);
}

/** The microphone failure as a listen error with the fix to offer. */
export function microphoneError(error: unknown): ListenError {
  const name = (error as DOMException)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return { code: 'mic-denied', message: 'Minnow is not allowed to use the microphone.', action: 'allow-microphone' };
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return { code: 'mic-missing', message: 'No microphone was found.', action: 'open-voice-settings' };
  }
  if (name === 'NotReadableError') {
    return { code: 'mic-busy', message: 'The microphone is in use by another app.', action: 'retry' };
  }
  return { code: 'mic-failed', message: error instanceof Error ? error.message : 'The microphone could not start.', action: 'retry' };
}

/** The constraints for the configured microphone. */
export function microphoneConstraints(audio?: VoiceSettings['audio']): MediaTrackConstraints {
  return {
    channelCount: 1,
    echoCancellation: audio?.echoCancellation ?? true,
    noiseSuppression: audio?.noiseSuppression ?? true,
    autoGainControl: audio?.autoGainControl ?? true,
    ...(audio?.inputDeviceId ? { deviceId: { exact: audio.inputDeviceId } } : {}),
  };
}

/**
 * One listening session. `start()` resolves once the microphone is capturing;
 * the engine may still be getting ready (see `onState`).
 */
export class ListenSession {
  private ws: WebSocket | null = null;
  private context: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private ownStream: MediaStream | null = null;
  private queued: ArrayBuffer[] = [];
  private finals: string[] = [];
  private stopping = false;
  private ended = false;
  private settle: ((text: string) => void) | null = null;
  private readonly finished: Promise<string>;
  private error: ListenError | null = null;
  stream: MediaStream | null = null;

  constructor(private readonly options: ListenOptions) {
    this.finished = new Promise((resolve) => {
      this.settle = resolve;
    });
  }

  async start(): Promise<void> {
    this.openSocket();
    try {
      this.stream = this.options.stream ?? (this.ownStream = await navigator.mediaDevices.getUserMedia({
        audio: microphoneConstraints(this.options.audio),
      }));
      if (this.ended || this.stopping) {
        this.releaseAudio();
        return;
      }
      await this.startCapture(this.stream);
    } catch (error) {
      const detail = microphoneError(error);
      this.cancel();
      throw new ListenFailure(detail);
    }
  }

  private openSocket(): void {
    const ws = new WebSocket(listenSocketUrl());
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'start',
        purpose: this.options.purpose,
        language: navigator.language,
        timestamps: this.options.timestamps ?? 'none',
      }));
      for (const frame of this.queued.splice(0)) ws.send(frame);
      if (this.stopping) ws.send(JSON.stringify({ type: 'stop' }));
    };
    ws.onmessage = (event) => {
      if (typeof event.data === 'string') this.onServerMessage(event.data);
    };
    ws.onerror = () => {
      if (!this.ended) this.fail({ code: 'connection', message: 'Minnow could not reach its voice service.', action: 'retry' });
    };
    ws.onclose = () => this.finish();
  }

  private async startCapture(stream: MediaStream): Promise<void> {
    let context: AudioContext;
    try {
      context = new AudioContext({ sampleRate: LISTEN_SAMPLE_RATE, latencyHint: 'interactive' });
    } catch {
      context = new AudioContext({ latencyHint: 'interactive' });
    }
    this.context = context;
    await context.audioWorklet.addModule(getWorkletUrl());
    if (this.ended || this.stopping) {
      this.releaseAudio();
      return;
    }
    const node = new AudioWorkletNode(context, 'minnow-pcm-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: { targetRate: LISTEN_SAMPLE_RATE },
    });
    node.port.onmessage = (event: MessageEvent<{ pcm: Int16Array; peak: number }>) => {
      this.options.onLevel?.(Math.min(1, event.data.peak * 1.6));
      this.sendFrame(event.data.pcm.buffer as ArrayBuffer);
    };
    this.node = node;
    this.source = context.createMediaStreamSource(stream);
    this.source.connect(node);
    if (context.state === 'suspended') await context.resume().catch(() => undefined);
  }

  private sendFrame(frame: ArrayBuffer): void {
    if (this.ended || this.stopping) return;
    const ws = this.ws;
    if (ws?.readyState === WebSocket.OPEN) ws.send(frame);
    else this.queued.push(frame);
  }

  private onServerMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (msg.type) {
      case 'state':
        this.options.onState?.({
          engine: msg.engine === 'downloading' || msg.engine === 'loading' ? msg.engine : 'ready',
          progress: typeof msg.progress === 'number' ? msg.progress : 0,
        });
        return;
      case 'partial':
        if (typeof msg.text === 'string') this.options.onPartial?.(Number(msg.utterance) || 0, msg.text);
        return;
      case 'final': {
        if (typeof msg.text !== 'string') return;
        this.finals.push(msg.text);
        this.options.onFinal?.({
          utterance: Number(msg.utterance) || 0,
          text: msg.text,
          t0: Number(msg.t0) || 0,
          t1: Number(msg.t1) || 0,
          ...(Array.isArray(msg.words) ? { words: msg.words as ListenWord[] } : {}),
        });
        return;
      }
      case 'done':
        this.finish(typeof msg.text === 'string' ? msg.text : undefined);
        return;
      case 'error':
        this.fail({
          code: typeof msg.code === 'string' ? msg.code : 'failed',
          message: typeof msg.message === 'string' ? msg.message : 'Dictation failed.',
          ...(typeof msg.action === 'string' ? { action: msg.action as ListenErrorAction } : {}),
        });
        return;
      default:
    }
  }

  /** Stop listening; resolves with everything heard once the last words are transcribed. */
  stop(): Promise<string> {
    if (!this.ended && !this.stopping) {
      this.stopping = true;
      this.releaseAudio();
      const ws = this.ws;
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stop' }));
      else if (!ws || ws.readyState !== WebSocket.CONNECTING) this.finish();
    }
    return this.finished;
  }

  /** Drop the session and everything not yet transcribed. */
  cancel(): void {
    if (this.ended) return;
    const ws = this.ws;
    if (ws?.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'cancel' })); } catch { /* closing */ }
    }
    this.finish();
  }

  /** The error the session ended with, if any. */
  get failure(): ListenError | null {
    return this.error;
  }

  /** Text committed so far. */
  get text(): string {
    return this.finals.join(' ');
  }

  private fail(error: ListenError): void {
    if (this.ended) return;
    this.error = error;
    this.options.onError?.(error);
    this.finish();
  }

  private finish(text?: string): void {
    if (this.ended) return;
    this.ended = true;
    this.releaseAudio();
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) {
      ws.onclose = null;
      try { ws.close(); } catch { /* already closed */ }
    }
    this.queued = [];
    this.settle?.(text ?? this.finals.join(' '));
    this.settle = null;
  }

  private releaseAudio(): void {
    this.source?.disconnect();
    this.source = null;
    if (this.node) {
      this.node.port.onmessage = null;
      this.node.disconnect();
      this.node = null;
    }
    void this.context?.close().catch(() => undefined);
    this.context = null;
    for (const track of this.ownStream?.getTracks() ?? []) track.stop();
    this.ownStream = null;
  }
}

/** Ask the server to load the dictation and voice models now, so the first press is instant. */
export function warmVoiceEngine(): void {
  void fetch('/api/voice/warm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ locale: navigator.language }),
  }).catch(() => undefined);
}
