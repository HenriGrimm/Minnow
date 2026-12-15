/**
 * Clip time: milliseconds of recording, with paused stretches cut out.
 *
 * The window keeps its clock on `wallNow()` (monotonic). The sampler worker
 * and Electron's context events stamp epoch `Date.now()`; those are mapped
 * through an `EpochMap` measured at the start, because the two bases drift
 * apart over days of uptime and across sleep (never within one recording).
 * Everything then goes through one clock, so a pause removes the same stretch
 * from the video, the frames, the words and the events.
 */

/** High-resolution, monotonic milliseconds on the window's own time base. */
export function wallNow(): number {
  return performance.timeOrigin + performance.now();
}

/** Converts epoch stamps (`Date.now()` in main or a worker) onto `wallNow()`. */
export class EpochMap {
  private readonly delta: number;

  constructor(epochNow = Date.now(), wall = wallNow()) {
    this.delta = epochNow - wall;
  }

  toWall(epochAt: number): number {
    return epochAt - this.delta;
  }
}

export class ClipClock {
  private startedAt: number | null = null;
  /** Wall-clock pauses, in order; `to` is null while paused. */
  private readonly pauses: { from: number; to: number | null }[] = [];
  private stoppedAt: number | null = null;

  start(at: number): void {
    if (this.startedAt !== null) return;
    this.startedAt = at;
  }

  get started(): boolean {
    return this.startedAt !== null;
  }

  get paused(): boolean {
    const last = this.pauses[this.pauses.length - 1];
    return Boolean(last && last.to === null);
  }

  pause(at: number): boolean {
    if (this.startedAt === null || this.stoppedAt !== null || this.paused) return false;
    this.pauses.push({ from: Math.max(at, this.startedAt), to: null });
    return true;
  }

  resume(at: number): boolean {
    const last = this.pauses[this.pauses.length - 1];
    if (!last || last.to !== null) return false;
    last.to = Math.max(at, last.from);
    return true;
  }

  /** Freezes the clock; later times map to the end of the clip. */
  stop(at: number): void {
    if (this.startedAt === null || this.stoppedAt !== null) return;
    if (this.paused) this.resume(at);
    this.stoppedAt = Math.max(at, this.startedAt);
  }

  /** Recorded milliseconds up to `at` (clamped to the clip). */
  elapsed(at: number): number {
    if (this.startedAt === null) return 0;
    const end = this.stoppedAt !== null ? Math.min(at, this.stoppedAt) : at;
    if (end <= this.startedAt) return 0;
    let total = end - this.startedAt;
    for (const pause of this.pauses) {
      if (pause.from >= end) break;
      const to = pause.to === null ? end : Math.min(pause.to, end);
      total -= Math.max(0, to - pause.from);
    }
    return Math.max(0, Math.round(total));
  }

  /**
   * Clip time of a wall-clock moment, or null when it fell in a pause, before
   * the start, or after the stop. Moments a little after the stop (in-flight
   * events) map to the end when within `slackMs`.
   */
  toClip(at: number, slackMs = 0): number | null {
    if (this.startedAt === null || at < this.startedAt) return null;
    if (this.stoppedAt !== null && at > this.stoppedAt) {
      return at - this.stoppedAt <= slackMs ? this.elapsed(this.stoppedAt) : null;
    }
    for (const pause of this.pauses) {
      if (at >= pause.from && (pause.to === null || at < pause.to)) return null;
    }
    return this.elapsed(at);
  }
}
