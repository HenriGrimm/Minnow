import { isRenderIdle } from '../boot/render-idle';

/**
 * Motion for a live transcript: rows that arrive while you watch fade and rise in.
 * Opening a chat, paging history and swapping a live row for its saved copy are not
 * arrivals, so they stay still.
 */
const ENTER_MS = 260;
const ENTER_EASING = 'cubic-bezier(0.22, 0.8, 0.3, 1)';
const RISE_PX = 8;
/** Rows that land together follow each other in, up to this many steps. */
const STAGGER_MS = 40;
const STAGGER_MAX = 3;
/** A row leaving and its replacement can land a few frames apart. */
const REPLACED_MS = 400;

/** True when the reader wants motion and the window can show it. */
export function chatMotionAllowed(el: HTMLElement): boolean {
  const view = el.ownerDocument.defaultView;
  return typeof el.animate === 'function' && !isRenderIdle()
    && !el.ownerDocument.documentElement.hasAttribute('data-reduce-motion')
    && !view?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

/** What a row is to the reader, so a repaint of the same thing is not a new arrival. */
function rowKind(row: HTMLElement): string {
  if (row.matches('.msg.user')) return 'user';
  if (row.matches('.msg')) return 'assistant';
  return row.classList[0] ?? '';
}

function toolIds(row: HTMLElement): string[] {
  const calls = row.matches('.tool-call-msg') ? [row] : Array.from(row.querySelectorAll<HTMLElement>('.tool-call-msg'));
  return calls.flatMap(call => call.dataset.toolCallId ?? []);
}

/** Older history is prepended or folded in place; only the tail receives new work. */
function isHistory(row: HTMLElement): boolean {
  return /(?:^|\s)(?:history-|chat-history-|graphite-thread-summary)/.test(row.className);
}

/** Animate rows added directly to `mount` from now on. Rows already there never animate. */
export function animateChatArrivals(mount: HTMLElement): () => void {
  const view = mount.ownerDocument.defaultView;
  if (!view) return () => {};
  const seen = new WeakSet<Node>(mount.children);
  const seenTools = new Set(toolIds(mount));
  const removed = new Map<string, { at: number; row: HTMLElement }>();
  const entrances = new WeakMap<HTMLElement, Animation>();
  let armed = false;
  const observer = new view.MutationObserver(records => {
    const now = view.performance.now();
    const added = new Set<HTMLElement>();
    let calling = false;
    for (const record of records) {
      for (const node of record.removedNodes) {
        if (!(node instanceof view.HTMLElement)) continue;
        removed.set(rowKind(node), { at: now, row: node });
        calling ||= Boolean(node.dataset.streamPhase && node.querySelector('.tool-start-indicator'));
      }
      for (const node of record.addedNodes) if (node instanceof view.HTMLElement) added.add(node);
    }
    let step = 0;
    for (const row of added) {
      const ids = toolIds(row);
      const known = seen.has(row) || ids.some(id => seenTools.has(id));
      seen.add(row);
      for (const id of ids) seenTools.add(id);
      if (!armed || known || row.parentElement !== mount || isHistory(row)) continue;
      // "Calling …" turns into its tool row on the same line, so that line stays lit.
      if (ids.length && calling) { calling = false; continue; }
      if (!chatMotionAllowed(row)) continue;
      const enter = (options: KeyframeAnimationOptions = {}) => {
        const animation = row.animate(
          [{ opacity: 0, transform: `translateY(${RISE_PX}px)` }, { opacity: 1, transform: 'none' }],
          { duration: ENTER_MS, easing: ENTER_EASING, fill: 'backwards', ...options },
        );
        entrances.set(row, animation);
        return animation;
      };
      // A tool call has its own id, so another call leaving says nothing about this one.
      const prior = ids.length ? undefined : removed.get(rowKind(row));
      if (prior && now - prior.at < REPLACED_MS) {
        // The saved copy of a row still fading in picks up where that row was.
        const running = entrances.get(prior.row);
        if (running?.playState === 'running') enter().currentTime = running.currentTime;
        continue;
      }
      enter({ delay: Math.min(step++, STAGGER_MAX) * STAGGER_MS });
    }
  });
  observer.observe(mount, { childList: true });
  // The paint that installed this view finishes placing its own cards and notices first.
  const frame = view.requestAnimationFrame(() => { armed = true; });
  return () => { view.cancelAnimationFrame(frame); observer.disconnect(); };
}
