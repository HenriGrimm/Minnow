/**
 * When the sampler keeps a frame. Pure: fed one luma thumbnail per sample,
 * returns what to encode. The worker owns pixels; this owns the decisions, so
 * the rules are testable on synthetic thumbnails.
 *
 * - candidates (full size): the first frame, a frame that settled after a
 *   change, the frame after a click, one every 10 s on a static screen, and
 *   the last frame (`finish`);
 * - the low-res track: one every 250 ms, plus one at the onset of each change
 *   of 2% or more, so a flash shorter than the interval is still kept.
 */

import type { FluidCandidateReason } from '../../lib/fluid-storyboard.mjs';
import {
  CLICK_DEADLINE_MS,
  CLICK_MIN_MS,
  INTERVAL_MS,
  KEEP_AREA,
  LOWRES_INTERVAL_MS,
  MOTION_AREA,
  SETTLE_MS,
  STILL_AREA,
} from './constants';
import { diffLuma, lumaSignature, type ChangeBox, type LumaThumb } from './diff';

export interface CandidateAction {
  reasons: FluidCandidateReason[];
  /** Changed area against the previous kept candidate. */
  change: number;
  box?: ChangeBox;
  sig: number[];
}

export interface LowresAction {
  burst: boolean;
  /** Changed area against the previous low-res frame. */
  change: number;
  sig: number[];
}

export interface SampleDecision {
  /** Changed area against the previous sample: the activity the motion track is built from. */
  area: number;
  candidate?: CandidateAction;
  lowres?: LowresAction;
}

export interface SamplerPolicyOptions {
  settleMs?: number;
  intervalMs?: number;
  lowresIntervalMs?: number;
}

export class SamplerPolicy {
  private readonly settleMs: number;
  private readonly intervalMs: number;
  private readonly lowresIntervalMs: number;
  private previous: LumaThumb | null = null;
  private previousArea = 0;
  private kept: LumaThumb | null = null;
  private lastKeptAt = -Infinity;
  private lowres: LumaThumb | null = null;
  private lastLowresAt = -Infinity;
  /** Last sample whose change from the one before was not still. */
  private lastChangeAt = -Infinity;
  /** Something moved since the last kept candidate. */
  private active = false;
  private pendingClick: number | null = null;
  private latest: { t: number; thumb: LumaThumb } | null = null;

  constructor(options: SamplerPolicyOptions = {}) {
    this.settleMs = options.settleMs ?? SETTLE_MS;
    this.intervalMs = options.intervalMs ?? INTERVAL_MS;
    this.lowresIntervalMs = options.lowresIntervalMs ?? LOWRES_INTERVAL_MS;
  }

  /** A click landed at `t`; the next quiet frame becomes a candidate. */
  click(t: number): void {
    this.pendingClick = this.pendingClick === null ? t : Math.min(this.pendingClick, t);
  }

  /** After a pause the next frame is compared with the one before it, but nothing is pending. */
  resume(): void {
    this.pendingClick = null;
  }

  sample(t: number, thumb: LumaThumb): SampleDecision {
    this.latest = { t, thumb };
    if (!this.previous || !this.kept) {
      this.previous = thumb;
      this.kept = thumb;
      this.lowres = thumb;
      this.lastKeptAt = t;
      this.lastLowresAt = t;
      const sig = lumaSignature(thumb);
      return {
        area: 0,
        candidate: { reasons: ['start'], change: 1, sig },
        lowres: { burst: false, change: 1, sig },
      };
    }

    const step = diffLuma(this.previous, thumb);
    const onset = step.area >= MOTION_AREA && this.previousArea < MOTION_AREA;
    this.previous = thumb;
    this.previousArea = step.area;
    if (step.area >= STILL_AREA) {
      this.lastChangeAt = t;
      this.active = true;
    }

    const decision: SampleDecision = { area: step.area };
    const quietFor = t - this.lastChangeAt;
    const reasons: FluidCandidateReason[] = [];

    if (this.pendingClick !== null && t >= this.pendingClick) {
      const sinceClick = t - this.pendingClick;
      const quietSinceClick = t - Math.max(this.lastChangeAt, this.pendingClick);
      if ((sinceClick >= CLICK_MIN_MS && quietSinceClick >= this.settleMs) || sinceClick >= CLICK_DEADLINE_MS) {
        reasons.push('click');
        this.pendingClick = null;
      }
    }

    let vsKept: ReturnType<typeof diffLuma> | null = null;
    if (this.active && quietFor >= this.settleMs) {
      vsKept = diffLuma(this.kept, thumb);
      this.active = false;
      if (vsKept.area >= KEEP_AREA) reasons.push('settle');
    }
    if (!reasons.length && !this.active && t - this.lastKeptAt >= this.intervalMs) reasons.push('interval');

    if (reasons.length) {
      vsKept ??= diffLuma(this.kept, thumb);
      decision.candidate = {
        reasons,
        change: vsKept.area,
        ...(vsKept.box ? { box: vsKept.box } : {}),
        sig: lumaSignature(thumb),
      };
      this.kept = thumb;
      this.lastKeptAt = t;
    }

    const due = t - this.lastLowresAt >= this.lowresIntervalMs;
    if (due || onset) {
      decision.lowres = {
        burst: onset && !due,
        change: this.lowres ? diffLuma(this.lowres, thumb).area : 1,
        sig: decision.candidate?.sig ?? lumaSignature(thumb),
      };
      this.lowres = thumb;
      this.lastLowresAt = t;
    }
    return decision;
  }

  /** The last frame becomes the `end` candidate. Null when nothing was sampled. */
  finish(): (CandidateAction & { t: number }) | null {
    if (!this.latest || !this.kept) return null;
    const vsKept = diffLuma(this.kept, this.latest.thumb);
    return {
      t: this.latest.t,
      reasons: ['end'],
      change: vsKept.area,
      ...(vsKept.box ? { box: vsKept.box } : {}),
      sig: lumaSignature(this.latest.thumb),
    };
  }
}
