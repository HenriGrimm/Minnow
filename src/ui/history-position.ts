import type { Chat } from '../types';
import { loadHistoryThrough } from './history-pager';
import { revealWorkIndex } from './history-work-range';
import { getTranscriptScroller } from './transcript-scroll';
import { revealChatRead } from './chat-read-groups';

type Position = { index: number; tool?: string; offset: number };
const positions = new WeakMap<HTMLElement, WeakMap<Chat, Position>>();
const pending = new WeakMap<HTMLElement, () => void>();

/** Search and switch restoration can both target a page that has not been built yet. */
export function visitHistoryRow(mount: HTMLElement, scroll: HTMLElement, index: number,
  visit: (row: HTMLElement) => void, tool?: string): void {
  pending.get(mount)?.();
  const view = mount.ownerDocument.defaultView!;
  const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
  const observer = new view.MutationObserver(show);
  const timer = view.setTimeout(cancel, 5000);
  function cancel(): void {
    observer.disconnect();
    view.clearTimeout(timer);
    for (const event of events) scroll.removeEventListener(event, cancel, true);
    pending.delete(mount);
  }
  function show(): void {
    const rows = mount.querySelectorAll<HTMLElement>(
      '.msg[data-history-index="' + index + '"], .tool-call-msg[data-history-index="' + index + '"]');
    const row = Array.from(rows).find(node => !tool || node.dataset.toolCallId === tool);
    if (!row) { revealWorkIndex(mount, index); return; }
    cancel();
    // The turn first, then the stretch inside it: opening the turn is what folds its stretches.
    for (const disclosure of ['chat-work', 'chat-fold']) {
      const hidden = row.closest<HTMLElement>(`.${disclosure}-hidden`);
      if (!hidden?.id) continue;
      const owner = Array.from(mount.querySelectorAll<HTMLButtonElement>(`.${disclosure}[aria-expanded="false"]`))
        .find(button => button.getAttribute('aria-controls')?.split(' ').includes(hidden.id));
      owner?.click();
    }
    for (let parent = row.parentElement; parent && parent !== mount; parent = parent.parentElement) {
      if (parent instanceof view.HTMLDetailsElement) parent.open = true;
    }
    revealChatRead(row);
    visit(row);
  }
  pending.set(mount, cancel);
  for (const event of events) scroll.addEventListener(event, cancel, { capture: true, passive: true });
  observer.observe(mount, { childList: true, subtree: true });
  loadHistoryThrough(mount, index);
  show();
}

/** Keep only coordinates per chat and viewport. A pinned chat always reopens at its latest reply. */
export function switchHistoryPosition(mount: HTMLElement, scroll: HTMLElement | null,
  previous: Chat | undefined, next?: Chat): (() => void) | undefined {
  pending.get(mount)?.();
  if (!scroll || previous === next) return;
  const saved = positions.get(mount) ?? new WeakMap<Chat, Position>();
  positions.set(mount, saved);
  const controller = getTranscriptScroller(scroll);
  if (previous) {
    saved.delete(previous);
    if (!controller.isPinned()) {
      const viewport = scroll.getBoundingClientRect();
      for (const row of mount.querySelectorAll<HTMLElement>('.msg[data-history-index], .tool-call-msg[data-history-index]')) {
        const rect = row.getBoundingClientRect();
        if (!rect.height || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
        saved.set(previous, { index: Number(row.dataset.historyIndex), tool: row.dataset.toolCallId,
          offset: rect.top - viewport.top });
        break;
      }
    }
  }
  if (!next) return;
  const position = saved.get(next);
  if (!position || !next.history[position.index]) return;
  return () => visitHistoryRow(mount, scroll, position.index,
    row => controller.reveal(row, position.offset), position.tool);
}
