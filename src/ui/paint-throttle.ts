/**
 * Run `paint` at most once per `intervalMs`. The first call after a quiet spell paints on the
 * next task; calls inside the interval land together once at its end.
 */
export function createPaintThrottle(intervalMs: number, paint: () => void, now: () => number = () => performance.now()): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let paintedAt = -Infinity;
  return () => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      paintedAt = now();
      paint();
    }, Math.max(0, paintedAt + intervalMs - now()));
  };
}
