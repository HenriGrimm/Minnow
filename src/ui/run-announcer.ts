/**
 * The one polite status region for agent runs (WCAG 4.1.3). Screen readers hear
 * "Working" when a turn starts and "Done, edited 2 files", "Failed" or
 * "Stopped" when it ends, for the chat on screen only. The visible run line
 * above the composer ticks every second, so it stays silent (aria-live="off").
 */

import type { Message } from '../types';
import { summarizeTurn } from '../chat/turn-summary';

export type RunOutcome = 'working' | 'done' | 'failed' | 'stopped';

const REGION_ID = 'runAnnouncer';

/** Files the last turn edited: distinct targets of edit tools after the last user message. */
export function editedFileCount(history: readonly Message[]): number {
  let fork = history.length - 1;
  while (fork >= 0 && history[fork]?.role !== 'user') fork--;
  if (fork + 1 > history.length - 1) return 0;
  const summary = summarizeTurn(history, fork + 1, history.length - 1);
  return summary.entries.find((entry) => entry.kind === 'edit')?.count ?? 0;
}

/** What the status region says for a run outcome. */
export function runAnnouncementText(outcome: RunOutcome, edited = 0): string {
  switch (outcome) {
    case 'working': return 'Working';
    case 'failed': return 'Failed';
    case 'stopped': return 'Stopped';
    case 'done':
      return edited > 0 ? `Done, edited ${edited} file${edited === 1 ? '' : 's'}` : 'Done';
  }
}

function region(doc: Document): HTMLElement {
  let el = doc.getElementById(REGION_ID);
  if (!el) {
    el = doc.createElement('div');
    el.id = REGION_ID;
    el.className = 'visually-hidden';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.setAttribute('aria-atomic', 'true');
    doc.body.appendChild(el);
  }
  return el;
}

let pending: ReturnType<typeof setTimeout> | undefined;

/** Say `text` once. Clearing first lets the same words announce twice in a row. */
export function announceRunStatus(text: string, doc: Document = document): void {
  const el = region(doc);
  el.textContent = '';
  if (pending !== undefined) clearTimeout(pending);
  pending = setTimeout(() => {
    pending = undefined;
    el.textContent = text;
  }, 50);
}
