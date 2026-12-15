/**
 * Mic level → the strip's waveform and the speech bursts words are aligned to.
 * Pure: the caller samples an AnalyserNode and feeds clip-time readings.
 */

import type { FluidSegment, FluidSpeechBurst } from '../../lib/fluid-storyboard.mjs';
import { LEVEL_BUCKET_MS, SPEECH_HANGOVER_MS, SPEECH_LEVEL, SPEECH_OPEN_MS } from './constants';

export interface LevelTrackerOptions {
  bucketMs?: number;
  threshold?: number;
  openMs?: number;
  hangoverMs?: number;
}

export class LevelTracker {
  private readonly bucketMs: number;
  private readonly threshold: number;
  private readonly openMs: number;
  private readonly hangoverMs: number;
  /** Peak level per bucket. */
  readonly levels: number[] = [];
  readonly bursts: FluidSpeechBurst[] = [];
  latest = 0;
  /** First loud reading of a run that has not yet lasted `openMs`. */
  private loudSince: number | null = null;
  /** The open burst: its start and its last loud reading. */
  private open: { from: number; lastLoud: number } | null = null;

  constructor(options: LevelTrackerOptions = {}) {
    this.bucketMs = options.bucketMs ?? LEVEL_BUCKET_MS;
    this.threshold = options.threshold ?? SPEECH_LEVEL;
    this.openMs = options.openMs ?? SPEECH_OPEN_MS;
    this.hangoverMs = options.hangoverMs ?? SPEECH_HANGOVER_MS;
  }

  /** One reading: `level` is 0–1, `t` is clip time. */
  push(t: number, level: number): void {
    const value = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
    this.latest = value;
    const index = Math.max(0, Math.floor(t / this.bucketMs));
    while (this.levels.length <= index) this.levels.push(0);
    if (value > this.levels[index]!) this.levels[index] = Math.round(value * 1000) / 1000;

    const loud = value >= this.threshold;
    if (this.open) {
      if (loud) this.open.lastLoud = t;
      else if (t - this.open.lastLoud >= this.hangoverMs) this.closeOpen();
      return;
    }
    if (!loud) {
      this.loudSince = null;
      return;
    }
    if (this.loudSince === null) this.loudSince = t;
    if (t - this.loudSince >= this.openMs) {
      this.open = { from: this.loudSince, lastLoud: t };
      this.loudSince = null;
    }
  }

  /** True while a burst is open (someone is talking). */
  get speaking(): boolean {
    return this.open !== null;
  }

  /** Closes an open burst at its last loud reading (Stop). */
  finish(): FluidSpeechBurst[] {
    if (this.open) this.closeOpen();
    this.loudSince = null;
    return this.bursts.slice();
  }

  /** Bursts so far, the open one included up to its last loud reading. */
  snapshotBursts(): FluidSpeechBurst[] {
    return this.open ? [...this.bursts, { from: this.open.from, to: this.open.lastLoud }] : this.bursts.slice();
  }

  private closeOpen(): void {
    const open = this.open;
    this.open = null;
    if (!open) return;
    const to = Math.max(open.lastLoud, open.from + 1);
    const previous = this.bursts[this.bursts.length - 1];
    // Two bursts the hangover just missed joining are one breath apart.
    if (previous && open.from - previous.to < this.hangoverMs / 2) previous.to = to;
    else this.bursts.push({ from: open.from, to });
  }
}

/** Speaking rate used when no burst says how long a stretch of words took. */
const WORDS_PER_SECOND = 2.6;

/**
 * Spread a plain transcript over the bursts the meter heard, splitting its
 * words in proportion to each burst's length. One segment per burst; with no
 * bursts, one segment ending at `endMs` sized by its word count.
 */
export function splitTextAcrossBursts(text: string, bursts: FluidSpeechBurst[], endMs: number): FluidSegment[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const usable = bursts.filter(burst => burst.to > burst.from).sort((a, b) => a.from - b.from);
  if (!usable.length) {
    const to = Math.max(0, Math.round(endMs));
    const from = Math.max(0, Math.round(to - (words.length / WORDS_PER_SECOND) * 1000));
    return [{ from, to: Math.max(to, from + 1), text: words.join(' ') }];
  }
  const total = usable.reduce((sum, burst) => sum + (burst.to - burst.from), 0);
  const segments: FluidSegment[] = [];
  let taken = 0;
  let spent = 0;
  for (let i = 0; i < usable.length; i += 1) {
    const burst = usable[i]!;
    spent += burst.to - burst.from;
    const until = i === usable.length - 1 ? words.length : Math.round((spent / total) * words.length);
    const share = words.slice(taken, Math.max(taken, until));
    taken = Math.max(taken, until);
    if (!share.length) continue;
    segments.push({ from: Math.round(burst.from), to: Math.round(burst.to), text: share.join(' ') });
  }
  return segments;
}
