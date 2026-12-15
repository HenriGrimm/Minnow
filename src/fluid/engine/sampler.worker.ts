/**
 * Fluid's sampler: reads the captured video at ~10 fps, diffs a 96×60 luma
 * thumbnail, and encodes the frames `SamplerPolicy` keeps as JPEG.
 *
 * Every VideoFrame is closed as soon as it is drawn, except the latest sampled
 * one, which is held for the `end` candidate and closed when the next arrives.
 */

import {
  CANDIDATE_QUALITY,
  LOWRES_QUALITY,
  SAMPLE_INTERVAL_MS,
  THUMB_H,
  THUMB_W,
} from './constants';
import { lumaFromRgba, scaleToLongEdge, type LumaThumb } from './diff';
import { SamplerPolicy } from './sampler-policy';
import type { SamplerInbound, SamplerOutbound } from './sampler-protocol';

type FrameSource = VideoFrame | ImageBitmap;

interface WorkerScope {
  postMessage: (message: SamplerOutbound) => void;
  onmessage: ((event: MessageEvent<SamplerInbound>) => void) | null;
  close: () => void;
}

const scope = self as unknown as WorkerScope;
const policy = new SamplerPolicy();

let candidateEdge = 1280;
let lowresEdge = 448;
let paused = false;
let closed = false;
let lastSampleAt = -Infinity;
let latest: FrameSource | null = null;
let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
/** Serializes sampling and the flush, since encoding is async. */
let chain: Promise<void> = Promise.resolve();
/** A sample is being drawn or encoded; a slow encode drops frames, never queues them. */
let inFlight = false;

let thumbCanvas: OffscreenCanvas | null = null;
let thumbContext: OffscreenCanvasRenderingContext2D | null = null;

/** Epoch ms, the base Electron's events use; the window maps both through one `EpochMap`. */
function now(): number {
  return Date.now();
}

function post(message: SamplerOutbound): void {
  if (!closed) scope.postMessage(message);
}

function sizeOf(source: FrameSource): { w: number; h: number } {
  if ('displayWidth' in source) return { w: source.displayWidth, h: source.displayHeight };
  return { w: source.width, h: source.height };
}

function release(source: FrameSource | null): void {
  if (!source) return;
  try {
    source.close();
  } catch {
    // Already closed.
  }
}

function readThumb(source: FrameSource): LumaThumb {
  if (!thumbCanvas || !thumbContext) {
    thumbCanvas = new OffscreenCanvas(THUMB_W, THUMB_H);
    thumbContext = thumbCanvas.getContext('2d');
    if (!thumbContext) throw new Error('No 2D canvas in the sampler worker');
  }
  thumbContext.drawImage(source, 0, 0, THUMB_W, THUMB_H);
  const image = thumbContext.getImageData(0, 0, THUMB_W, THUMB_H);
  return lumaFromRgba(image.data, THUMB_W, THUMB_H);
}

/** Draws synchronously, so the source may be closed as soon as this returns its promise. */
function encode(source: FrameSource, longEdge: number, quality: number): Promise<{ blob: Blob; w: number; h: number }> {
  const size = sizeOf(source);
  const { w, h } = scaleToLongEdge(size.w, size.h, longEdge);
  const canvas = new OffscreenCanvas(w, h);
  const context = canvas.getContext('2d');
  if (!context) return Promise.reject(new Error('No 2D canvas in the sampler worker'));
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, w, h);
  return canvas.convertToBlob({ type: 'image/jpeg', quality }).then(blob => ({ blob, w, h }));
}

async function sample(source: FrameSource, at: number): Promise<void> {
  let encodes: Promise<void>[] = [];
  try {
    const decision = policy.sample(at, readThumb(source));
    post({ type: 'activity', at, area: decision.area });
    const candidate = decision.candidate;
    if (candidate) {
      encodes.push(encode(source, candidateEdge, CANDIDATE_QUALITY).then(({ blob, w, h }) => post({
        type: 'candidate', at, w, h, reasons: candidate.reasons, change: candidate.change,
        ...(candidate.box ? { box: candidate.box } : {}), sig: candidate.sig, blob,
      })));
    }
    const lowres = decision.lowres;
    if (lowres) {
      encodes.push(encode(source, lowresEdge, LOWRES_QUALITY).then(({ blob, w, h }) => post({
        type: 'lowres', at, w, h, change: lowres.change, burst: lowres.burst, sig: lowres.sig, blob,
      })));
    }
  } catch (error) {
    encodes = [];
    post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
  // Every draw has happened; keep this frame for the end candidate only.
  release(latest);
  latest = source;
  await Promise.all(encodes).catch(error => post({ type: 'error', message: error instanceof Error ? error.message : String(error) }));
}

/** Takes ownership of `source`. */
function offer(source: FrameSource, at: number): void {
  if (closed || paused || inFlight || at - lastSampleAt < SAMPLE_INTERVAL_MS) {
    release(source);
    return;
  }
  lastSampleAt = at;
  inFlight = true;
  chain = chain.then(() => sample(source, at)).finally(() => {
    inFlight = false;
  });
}

async function pump(stream: ReadableStream<VideoFrame>): Promise<void> {
  reader = stream.getReader();
  try {
    while (!closed) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      offer(value, now());
    }
  } catch (error) {
    if (!closed) post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
}

async function flush(): Promise<void> {
  await chain;
  const end = policy.finish();
  if (end && latest) {
    try {
      const { blob, w, h } = await encode(latest, candidateEdge, CANDIDATE_QUALITY);
      post({ type: 'candidate', at: end.t, w, h, reasons: end.reasons, change: end.change,
        ...(end.box ? { box: end.box } : {}), sig: end.sig, blob });
    } catch (error) {
      post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }
  post({ type: 'flushed' });
}

function shutdown(): void {
  closed = true;
  void reader?.cancel().catch(() => undefined);
  release(latest);
  latest = null;
  scope.close();
}

scope.onmessage = (event) => {
  const message = event.data;
  switch (message.type) {
    case 'start':
      candidateEdge = message.candidateLongEdge;
      lowresEdge = message.lowresLongEdge;
      if (message.stream) void pump(message.stream);
      break;
    case 'bitmap':
      offer(message.bitmap, message.at);
      break;
    case 'click':
      policy.click(message.at);
      break;
    case 'pause':
      paused = true;
      break;
    case 'resume':
      paused = false;
      policy.resume();
      break;
    case 'flush':
      paused = true;
      chain = chain.then(flush);
      break;
    case 'close':
      shutdown();
      break;
    default:
      break;
  }
};
