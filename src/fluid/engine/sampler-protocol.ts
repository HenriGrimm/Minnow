/** Messages between the window and the sampler worker. Times are epoch ms (`Date.now()`), the same base as Electron's events. */

import type { FluidCandidateReason } from '../../lib/fluid-storyboard.mjs';
import type { ChangeBox } from './diff';

export type SamplerInbound =
  | {
    type: 'start';
    /** Frames from `MediaStreamTrackProcessor`, when the window has it. */
    stream?: ReadableStream<VideoFrame>;
    candidateLongEdge: number;
    lowresLongEdge: number;
  }
  /** Fallback feed: one bitmap per sample, drawn from a hidden `<video>`. */
  | { type: 'bitmap'; bitmap: ImageBitmap; at: number }
  | { type: 'click'; at: number }
  | { type: 'pause' }
  | { type: 'resume' }
  /** Encode the last frame as the `end` candidate, then answer `flushed`. */
  | { type: 'flush' }
  | { type: 'close' };

export type SamplerOutbound =
  | { type: 'activity'; at: number; area: number }
  | {
    type: 'candidate';
    at: number;
    w: number;
    h: number;
    reasons: FluidCandidateReason[];
    change: number;
    box?: ChangeBox;
    sig: number[];
    blob: Blob;
  }
  | { type: 'lowres'; at: number; w: number; h: number; change: number; burst: boolean; sig: number[]; blob: Blob }
  | { type: 'flushed' }
  | { type: 'error'; message: string };
