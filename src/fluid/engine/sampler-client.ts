/**
 * The window's half of the sampler: starts the worker, feeds it frames, and
 * turns its messages into clip-time candidates, low-res frames and activity.
 */

import { CANDIDATE_LONG_EDGE, FLUSH_WAIT_MS, LOWRES_LONG_EDGE, SAMPLE_INTERVAL_MS } from './constants';
import { trackProcessorCtor } from './capture';
import type { SamplerInbound, SamplerOutbound } from './sampler-protocol';

export type SamplerMessage = Exclude<SamplerOutbound, { type: 'flushed' }>;

export interface SamplerClient {
  click: (at: number) => void;
  pause: () => void;
  resume: () => void;
  /** Asks for the `end` frame; resolves when it arrived or after a short wait. */
  flush: () => Promise<void>;
  close: () => void;
}

function createWorker(): Worker {
  return new Worker(new URL('./sampler.worker.ts', import.meta.url), { type: 'module', name: 'fluid-sampler' });
}

/** Feed from a hidden `<video>` when the window has no MediaStreamTrackProcessor. */
function startBitmapFeed(track: MediaStreamTrack, worker: Worker, isPaused: () => boolean): () => void {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = new MediaStream([track]);
  void video.play().catch(() => undefined);
  let busy = false;
  const timer = window.setInterval(() => {
    if (busy || isPaused() || video.readyState < 2) return;
    busy = true;
    const at = Date.now();
    createImageBitmap(video)
      .then(bitmap => worker.postMessage({ type: 'bitmap', bitmap, at } satisfies SamplerInbound, [bitmap]))
      .catch(() => undefined)
      .finally(() => {
        busy = false;
      });
  }, SAMPLE_INTERVAL_MS);
  return () => {
    window.clearInterval(timer);
    video.srcObject = null;
  };
}

export function startSampler(track: MediaStreamTrack, onMessage: (message: SamplerMessage) => void): SamplerClient {
  const worker = createWorker();
  const feedTrack = track.clone();
  let paused = false;
  let closed = false;
  let flushWaiter: (() => void) | null = null;
  let stopFeed: (() => void) | null = null;

  worker.onmessage = (event: MessageEvent<SamplerOutbound>) => {
    const message = event.data;
    if (message.type === 'flushed') {
      flushWaiter?.();
      flushWaiter = null;
      return;
    }
    onMessage(message);
  };
  worker.onerror = (event) => {
    onMessage({ type: 'error', message: event.message || 'The frame sampler stopped' });
  };

  const send = (message: SamplerInbound, transfer: Transferable[] = []) => {
    if (!closed) worker.postMessage(message, transfer);
  };

  const Processor = trackProcessorCtor();
  if (Processor) {
    try {
      const { readable } = new Processor({ track: feedTrack });
      send({ type: 'start', stream: readable, candidateLongEdge: CANDIDATE_LONG_EDGE, lowresLongEdge: LOWRES_LONG_EDGE },
        [readable as unknown as Transferable]);
    } catch {
      send({ type: 'start', candidateLongEdge: CANDIDATE_LONG_EDGE, lowresLongEdge: LOWRES_LONG_EDGE });
      stopFeed = startBitmapFeed(feedTrack, worker, () => paused);
    }
  } else {
    send({ type: 'start', candidateLongEdge: CANDIDATE_LONG_EDGE, lowresLongEdge: LOWRES_LONG_EDGE });
    stopFeed = startBitmapFeed(feedTrack, worker, () => paused);
  }

  return {
    click: at => send({ type: 'click', at }),
    pause: () => {
      paused = true;
      send({ type: 'pause' });
    },
    resume: () => {
      paused = false;
      send({ type: 'resume' });
    },
    flush: () => {
      if (closed) return Promise.resolve();
      return new Promise<void>(resolve => {
        const timer = window.setTimeout(() => {
          flushWaiter = null;
          resolve();
        }, FLUSH_WAIT_MS);
        flushWaiter = () => {
          window.clearTimeout(timer);
          resolve();
        };
        send({ type: 'flush' });
      });
    },
    close: () => {
      if (closed) return;
      send({ type: 'close' });
      closed = true;
      stopFeed?.();
      feedTrack.stop();
      // The worker closes itself; terminate shortly after in case it is stuck in an encode.
      window.setTimeout(() => worker.terminate(), 1000);
    },
  };
}
