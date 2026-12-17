import { formatWorkDuration } from '../chat/transcript-turns';

/**
 * Elapsed time on a running tool row. A long command otherwise shows only a
 * spinner, which reads as stuck. The start comes from the server's dispatch
 * stamp, so a reload or a second window shows the real running time.
 */

/** A quick call finishes before it needs a clock. */
export const RUNNING_TOOL_CLOCK_DELAY_MS = 5_000;
const MAX_TRACKED = 256;
/** Ticks with no matching running row before the interval stops. */
const IDLE_TICKS = 5;

const started = new Map<string, number>();
let timer: ReturnType<typeof setInterval> | undefined;
let idleTicks = 0;

export function noteRunningToolStart(toolCallId: string | undefined, startedAt: number | undefined): void {
  if (!toolCallId || typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return;
  if (started.get(toolCallId) !== startedAt) {
    started.delete(toolCallId);
    started.set(toolCallId, startedAt);
    if (started.size > MAX_TRACKED) started.delete(started.keys().next().value!);
  }
  idleTicks = 0;
  timer ??= setInterval(tickRunningToolClocks, 1000);
  tickRunningToolClocks();
}

/** Repaint every tracked running row. Exported for tests. */
export function tickRunningToolClocks(now = Date.now()): void {
  const doc = globalThis.document;
  if (!doc) return;
  let matched = false;
  for (const row of doc.querySelectorAll<HTMLElement>('.tool-call-msg[data-tool-call-id]')) {
    const id = row.dataset.toolCallId!;
    const at = started.get(id);
    if (at === undefined) continue;
    const summary = row.querySelector<HTMLElement>('.tool-call-summary');
    if (!summary?.classList.contains('tool-call-summary--running')) {
      // The result replaced the outcome zone; this call is done everywhere.
      started.delete(id);
      continue;
    }
    matched = true;
    const elapsed = now - at;
    if (elapsed < RUNNING_TOOL_CLOCK_DELAY_MS) continue;
    const outcome = summary.querySelector<HTMLElement>('.tool-call-outcome');
    if (!outcome) continue;
    let clock = outcome.querySelector<HTMLElement>(':scope > .tool-call-elapsed');
    if (!clock) {
      clock = doc.createElement('span');
      clock.className = 'tool-call-elapsed';
      outcome.replaceChildren(clock);
      outcome.classList.remove('hidden');
    }
    const text = formatWorkDuration(elapsed);
    if (clock.textContent !== text) clock.textContent = text;
  }
  if (matched) idleTicks = 0;
  else if (++idleTicks >= IDLE_TICKS) stopRunningToolClocks();
}

export function stopRunningToolClocks(): void {
  if (timer !== undefined) clearInterval(timer);
  timer = undefined;
  idleTicks = 0;
}

/** Test reset. */
export function resetRunningToolClocks(): void {
  stopRunningToolClocks();
  started.clear();
}
