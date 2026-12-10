/**
 * Leading + trailing throttle: the first request runs at once, later ones inside
 * the interval collapse into one trailing run. `holdMs` defers every run (e.g.
 * while the user types) without dropping it, so the last request always lands.
 */
export interface LeadingTrailingThrottle {
  request(): void;
  /** Drop a pending trailing run and forget the last run time. */
  cancel(): void;
}

export function createLeadingTrailingThrottle(options: {
  intervalMs: number;
  run: () => void;
  /** Milliseconds to keep holding off; 0 or less means free to run. */
  holdMs?: () => number;
  now?: () => number;
}): LeadingTrailingThrottle {
  const clock = options.now ?? Date.now;
  const holdFor = () => Math.max(0, options.holdMs?.() ?? 0);
  let lastRun: number | null = null;
  let trailing: ReturnType<typeof setTimeout> | null = null;

  function request(): void {
    const now = clock();
    const elapsed = lastRun == null ? options.intervalMs : now - lastRun;
    const hold = holdFor();
    if (elapsed >= options.intervalMs && hold === 0) {
      if (trailing) {
        clearTimeout(trailing);
        trailing = null;
      }
      lastRun = now;
      options.run();
      return;
    }
    if (trailing) return;
    trailing = setTimeout(() => {
      trailing = null;
      if (holdFor() > 0) {
        request();
        return;
      }
      lastRun = clock();
      options.run();
    }, Math.max(options.intervalMs - elapsed, hold));
  }

  return {
    request,
    cancel() {
      if (trailing) clearTimeout(trailing);
      trailing = null;
      lastRun = null;
    },
  };
}
