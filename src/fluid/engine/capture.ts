/**
 * Getting the screen: arm the shell's one-shot grant, call getDisplayMedia,
 * and crop a region. In a plain browser tab the browser's own picker runs.
 */

import type { MinnowFluidApi, MinnowFluidArmResult } from '../../electron';
import type { FluidSourceKind } from '../../lib/fluid-storyboard.mjs';
import { FluidStartError, type FluidChoice } from '../types';

type Crop = NonNullable<Extract<MinnowFluidArmResult, { ok: true }>['crop']>;

export interface DisplayCapture {
  kind: FluidSourceKind;
  /** The video the recorder and sampler use (cropped for a region). */
  video: MediaStreamTrack;
  /** Loopback audio, when system sound was asked for and granted. */
  systemAudio: MediaStreamTrack | null;
  /** The size at start: the stream's own when it reports one, else the shell's estimate. */
  width: number;
  height: number;
  /**
   * The size the stream reports now. A window's size from the shell is only an
   * estimate from its thumbnail, and a window can be resized while recording.
   */
  currentSize: () => { width: number; height: number };
  /** Fires once if the source goes away (window closed, sharing stopped). */
  onEnded: (listener: () => void) => void;
  stop: () => void;
}

interface ProcessorLike { readable: ReadableStream<VideoFrame> }
type ProcessorCtor = new (init: { track: MediaStreamTrack }) => ProcessorLike;
type GeneratorCtor = new (init: { kind: 'video' }) => MediaStreamTrack & { writable: WritableStream<VideoFrame> };

export function trackProcessorCtor(): ProcessorCtor | null {
  const ctor = (globalThis as { MediaStreamTrackProcessor?: ProcessorCtor }).MediaStreamTrackProcessor;
  return typeof ctor === 'function' ? ctor : null;
}

function trackGeneratorCtor(): GeneratorCtor | null {
  const ctor = (globalThis as { MediaStreamTrackGenerator?: GeneratorCtor }).MediaStreamTrackGenerator;
  return typeof ctor === 'function' ? ctor : null;
}

export function displayCaptureSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
}

async function armOrThrow(bridge: MinnowFluidApi, choice: FluidChoice): Promise<Extract<MinnowFluidArmResult, { ok: true }>> {
  if (choice.source.kind === 'tab') throw new FluidStartError('unsupported', 'Pick a source to record.');
  let result: MinnowFluidArmResult;
  try {
    result = await bridge.arm(choice.source, { systemAudio: choice.systemSound });
  } catch (error) {
    throw new FluidStartError('unsupported', error instanceof Error ? error.message : 'Screen recording is not available.');
  }
  if (result.ok) return result;
  if (result.reason === 'missing') throw new FluidStartError('source-missing', result.message || `${choice.label} is no longer open.`);
  if (result.reason === 'unsupported') throw new FluidStartError('unsupported', result.message || 'Screen recording is not available.');
  let permission = 'unknown';
  try {
    permission = (await bridge.listSources({ thumbnails: false })).screenPermission;
  } catch {
    // Keep the generic denial.
  }
  if (permission !== 'granted' && permission !== 'unknown') {
    throw new FluidStartError('screen-permission', 'Minnow needs screen recording permission.');
  }
  throw new FluidStartError('denied', result.message || 'Screen recording was refused.');
}

function mapGetDisplayMediaError(error: unknown, choice: FluidChoice): FluidStartError {
  const name = (error as { name?: string } | null)?.name ?? '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new FluidStartError('denied', choice.source.kind === 'tab' ? 'Screen sharing was cancelled.' : 'Screen recording was refused.');
  }
  if (name === 'NotFoundError' || name === 'NotReadableError') {
    return new FluidStartError('source-missing', `${choice.label || 'The source'} could not be captured.`);
  }
  return new FluidStartError('unsupported', error instanceof Error ? error.message : 'Screen recording is not available.');
}

/** Even values inside the frame, which subsampled formats require of a visible rect. */
export function alignCrop(crop: Crop, frameW: number, frameH: number, scaleX = 1, scaleY = 1): Crop {
  const even = (value: number) => Math.max(0, Math.floor(value / 2) * 2);
  const x = Math.min(even(crop.x * scaleX), Math.max(0, frameW - 2));
  const y = Math.min(even(crop.y * scaleY), Math.max(0, frameH - 2));
  const width = Math.max(2, Math.min(even(crop.width * scaleX), even(frameW - x)));
  const height = Math.max(2, Math.min(even(crop.height * scaleY), even(frameH - y)));
  return { x, y, width, height };
}

function cropWithGenerator(raw: MediaStreamTrack, crop: Crop, sourceW: number, sourceH: number): { track: MediaStreamTrack; stop: () => void } | null {
  const Processor = trackProcessorCtor();
  const Generator = trackGeneratorCtor();
  if (!Processor || !Generator || typeof VideoFrame === 'undefined') return null;
  const processor = new Processor({ track: raw });
  const generator = new Generator({ kind: 'video' });
  const abort = new AbortController();
  const transform = new TransformStream<VideoFrame, VideoFrame>({
    transform(frame, controller) {
      try {
        const rect = alignCrop(crop, frame.displayWidth, frame.displayHeight,
          frame.displayWidth / Math.max(1, sourceW), frame.displayHeight / Math.max(1, sourceH));
        controller.enqueue(new VideoFrame(frame, { visibleRect: rect }));
      } catch {
        // A malformed frame is dropped; the next one is cropped.
      } finally {
        frame.close();
      }
    },
  });
  void processor.readable.pipeThrough(transform, { signal: abort.signal })
    .pipeTo(generator.writable, { signal: abort.signal })
    .catch(() => undefined);
  return {
    track: generator,
    stop: () => {
      abort.abort();
      generator.stop();
    },
  };
}

function cropWithCanvas(raw: MediaStreamTrack, crop: Crop, sourceW: number, sourceH: number): { track: MediaStreamTrack; stop: () => void } {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = new MediaStream([raw]);
  void video.play().catch(() => undefined);
  const canvas = document.createElement('canvas');
  canvas.width = crop.width;
  canvas.height = crop.height;
  const context = canvas.getContext('2d');
  const stream = canvas.captureStream(15);
  const timer = window.setInterval(() => {
    if (!context || video.readyState < 2) return;
    const rect = alignCrop(crop, video.videoWidth, video.videoHeight,
      video.videoWidth / Math.max(1, sourceW), video.videoHeight / Math.max(1, sourceH));
    if (canvas.width !== rect.width || canvas.height !== rect.height) {
      canvas.width = rect.width;
      canvas.height = rect.height;
    }
    context.drawImage(video, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
  }, 1000 / 15);
  const track = stream.getVideoTracks()[0]!;
  return {
    track,
    stop: () => {
      window.clearInterval(timer);
      track.stop();
      video.srcObject = null;
    },
  };
}

/** Without the shell the browser's picker chose, so the source is only known as a tab. */
function sourceKind(choice: FluidChoice, bridge: MinnowFluidApi | null): FluidSourceKind {
  return bridge && choice.source.kind !== 'tab' ? choice.source.kind : 'tab';
}

export async function acquireDisplay(choice: FluidChoice, bridge: MinnowFluidApi | null): Promise<DisplayCapture> {
  if (!displayCaptureSupported()) throw new FluidStartError('unsupported', 'This browser cannot record the screen.');
  const armed = bridge && choice.source.kind !== 'tab' ? await armOrThrow(bridge, choice) : null;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 15, max: 15 } },
      audio: choice.systemSound,
    });
  } catch (error) {
    throw mapGetDisplayMediaError(error, choice);
  }
  const raw = stream.getVideoTracks()[0];
  if (!raw) {
    for (const track of stream.getTracks()) track.stop();
    throw new FluidStartError('source-missing', 'The source sent no video.');
  }
  try {
    raw.contentHint = 'detail';
  } catch {
    // Older engines lack contentHint.
  }
  const systemAudio = stream.getAudioTracks()[0] ?? null;
  const settings = raw.getSettings();
  let width = settings.width ?? armed?.width ?? 0;
  let height = settings.height ?? armed?.height ?? 0;
  let video = raw;
  let stopCrop: (() => void) | null = null;
  if (armed?.crop) {
    const sourceW = armed.width || width;
    const sourceH = armed.height || height;
    const cropped = cropWithGenerator(raw, armed.crop, sourceW, sourceH) ?? cropWithCanvas(raw, armed.crop, sourceW, sourceH);
    video = cropped.track;
    stopCrop = cropped.stop;
    const aligned = alignCrop(armed.crop, sourceW, sourceH);
    width = aligned.width;
    height = aligned.height;
    try {
      video.contentHint = 'detail';
    } catch {
      // Generator tracks may not take a hint.
    }
  }
  const endedListeners: (() => void)[] = [];
  let ended = false;
  const fireEnded = () => {
    if (ended) return;
    ended = true;
    for (const listener of endedListeners) listener();
  };
  raw.addEventListener('ended', fireEnded);
  const initial = { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
  const crop = armed?.crop ?? null;
  const sourceW = armed?.width || initial.width;
  const sourceH = armed?.height || initial.height;
  const currentSize = () => {
    let live: MediaTrackSettings;
    try {
      live = raw.getSettings();
    } catch {
      return initial;
    }
    if (!live.width || !live.height) return initial;
    if (!crop) return { width: Math.round(live.width), height: Math.round(live.height) };
    const rect = alignCrop(crop, live.width, live.height, live.width / Math.max(1, sourceW), live.height / Math.max(1, sourceH));
    return { width: rect.width, height: rect.height };
  };
  return {
    kind: sourceKind(choice, bridge),
    video,
    systemAudio,
    ...initial,
    currentSize,
    onEnded: listener => {
      endedListeners.push(listener);
    },
    stop: () => {
      ended = true;
      raw.removeEventListener('ended', fireEnded);
      stopCrop?.();
      for (const track of stream.getTracks()) track.stop();
      if (video !== raw) video.stop();
    },
  };
}
