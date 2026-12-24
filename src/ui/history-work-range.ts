import { isRenderIdle, subscribeRenderIdle } from '../boot/render-idle';
import type { Chat } from '../types';
import { collectTranscriptTurns } from '../chat/transcript-turns';
import { isToolResultFailure } from '../lib/tool-result-failure';
import { getTranscriptScroller } from './transcript-scroll';

// Keep small turns on the ordinary path. Never recycle an interactive owner.
const PAGE = 10;
const MIN_ROUNDS = 24;
export interface WorkRange {
  start: number;
  end: number;
  indices: number[];
  /** Whole older turns must never be split between independent disclosure owners. */
  turnEnds?: number[];
}

export function indexWorkRanges(chat: Chat, protectedIndices: ReadonlySet<number>): Map<number, WorkRange> {
  const ranges = new Map<number, WorkRange>();
  if (chat.history.length < MIN_ROUNDS * 2) return ranges;
  const turns = collectTranscriptTurns(chat);
  const replies = new Set(turns.flatMap(turn => turn.finalIndices));
  const results = new Map<string, boolean>();
  for (const message of chat.history) if (message.role === 'tool') {
    results.set(message.tool_call_id, !isToolResultFailure(message.content));
  }
  let indices: number[] = [];
  function finish(end: number): void {
    if (indices.length >= MIN_ROUNDS) {
      const range = { start: indices[0], end, indices };
      for (let i = range.start; i < end; i++) ranges.set(i, range);
    }
    indices = [];
  }
  chat.history.forEach((message, i) => {
    if (message.role === 'tool') return;
    if (message.role === 'assistant' && 'tool_calls' in message && message.tool_calls?.length &&
        !message.stopped && !protectedIndices.has(i) && !replies.has(i) && message.tool_calls.every(call =>
          results.has(call.id) && (results.get(call.id) || Boolean(message.content?.trim())) &&
          !/^(ask_question|spawn_sub_agent|agent_|task_|factory_)/.test(call.function.name))) {
      indices.push(i);
    } else finish(i);
  });
  finish(chat.history.length);

  // Short, complete turns can also accumulate thousands of rows. Keep recent
  // turns and interactive owners in the main transcript. Page older turns whole.
  let ends: number[] = [];
  function finishTurns(): void {
    if (ends.length >= 24) {
      const range = { start: indices[0], end: indices.at(-1)! + 1, indices, turnEnds: ends };
      for (const i of indices) ranges.set(i, range);
    }
    indices = [];
    ends = [];
  }
  for (const turn of turns.slice(0, -2)) {
    const settled = turn.finalIndex !== null && (!turn.executionStatus || turn.executionStatus === 'completed') &&
      turn.end - turn.fork < MIN_ROUNDS * 2 && chat.history.slice(turn.fork, turn.end + 1).every((m, offset) => {
        if (ranges.has(turn.fork + offset) || protectedIndices.has(turn.fork + offset)) return false;
        if (m.role === 'user') return offset === 0 && !m.factoryTools?.length && !m.provenance;
        if (m.role === 'tool') return true;
        if (m.role !== 'assistant' || m.stopped) return false;
        if ('tool_calls' in m) return m.tool_calls.every(call => results.has(call.id) &&
          !/^(ask_question|spawn_sub_agent|agent_|task_|factory_)/.test(call.function.name));
        return !m.failed && !m.truncated;
      });
    if (!settled) { finishTurns(); continue; }
    for (let i = turn.fork; i <= turn.end; i++) indices.push(i);
    ends.push(indices.length);
  }
  finishTurns();
  return ranges;
}

type Render = (host: HTMLElement, index: number) => void;
interface RangeView {
  range: WorkRange;
  render: Render;
  externalDisclosures: boolean;
  open: Set<string>;
  pages: HTMLElement[];
  reveal?: (index: number) => void;
  decorate?: (rows: HTMLElement[]) => void;
  mountPage?: (page: HTMLElement) => void;
  disposePage?: (page: HTMLElement) => void;
  refresh?: () => void;
  cancel?: () => void;
  append?: (start: number, end: number) => void;
}
const views = new WeakMap<HTMLElement, RangeView>();

export function createWorkRange(range: WorkRange, render: Render, externalDisclosures = false): HTMLElement {
  const root = document.createElement('div');
  root.className = range.turnEnds ? 'history-work-range history-turn-range' : 'history-work-range';
  root.dataset.historyIndex = String(range.start);
  views.set(root, { range, render, externalDisclosures, open: new Set(), pages: [] });
  return root;
}

/** History indices of the rounds a folded range stands for. */
export function workRangeIndices(root: HTMLElement): readonly number[] {
  return views.get(root)?.range.indices ?? [];
}

function disclosureKey(el: HTMLElement): string {
  const owner = el.closest<HTMLElement>('[data-history-index]');
  const kind = el.matches('.thoughts-toggle') ? 'thought' : el.matches('.tool-call-batch') ? 'batch' : 'tool';
  return [owner?.dataset.historyIndex, owner?.dataset.toolCallId, kind].join('/');
}

function remember(page: HTMLElement, state: RangeView): void {
  for (const el of page.querySelectorAll<HTMLElement>('details, .thoughts-toggle')) {
    const key = disclosureKey(el);
    if (el.matches('[open], [aria-expanded="true"]')) state.open.add(key);
    else state.open.delete(key);
  }
}

export function releaseWorkRange(root: HTMLElement): void {
  const state = views.get(root);
  if (!state) return;
  state.cancel?.();
  state.append = undefined;
  state.reveal = undefined;
  for (const page of state.pages) {
    remember(page, state);
    state.disposePage?.(page);
  }
  state.pages = [];
  state.decorate = state.mountPage = state.disposePage = undefined;
  root.replaceChildren();
}

/** Absorb settled append-only rounds in batches. Keep the current live owner in place. */
export function compactAppendedWork(mount: HTMLElement, ranges: Map<number, WorkRange>, render: Render, scroll?: HTMLElement | null): void {
  const loaded = Number(mount.dataset.historyStart);
  const selection = mount.ownerDocument.getSelection();
  const mounted = Array.from(mount.querySelectorAll<HTMLElement>(':scope > .history-work-range')).reverse();
  for (const candidate of new Set(ranges.values())) {
    // Never claim rows the older-history pager still owns. Extend the last
    // matching segment when earlier pages have subsequently been prepended.
    const last = mounted.find(node => ranges.get(Number(node.dataset.historyIndex)) === candidate);
    const start = last ? Number(last.dataset.historyIndex) : loaded;
    let range = candidate;
    if (start > candidate.start) {
      let offset = candidate.indices.findIndex(i => i >= start);
      if (offset < 0) continue;
      if (candidate.turnEnds && !candidate.turnEnds.includes(offset)) {
        offset = candidate.turnEnds.find(end => end > offset) ?? candidate.indices.length;
      }
      if (offset >= candidate.indices.length) continue;
      range = { start: candidate.indices[offset], end: candidate.end, indices: candidate.indices.slice(offset),
        turnEnds: candidate.turnEnds?.filter(end => end > offset).map(end => end - offset) };
    }
    const first = mount.querySelector<HTMLElement>(':scope > [data-history-index="' + range.start + '"]');
    if (!first) continue;
    const prior = views.get(first);
    if (prior && Boolean(prior.range.turnEnds) !== Boolean(range.turnEnds)) continue;
    const count = prior?.range.indices.length ?? 0;
    if (range.indices.length - count < MIN_ROUNDS) continue;
    const rows = Array.from(mount.children).filter(node => {
      const i = Number((node as HTMLElement).dataset.historyIndex);
      return i >= range.indices[count] && i < range.end;
    });
    if (!rows.length || rows.some(node => node.contains(document.activeElement) ||
        node.matches('[open]') || node.querySelector('[open], .sub-agent-card, .sub-agent-group') ||
        (selection && !selection.isCollapsed && selection.containsNode(node, true)))) continue;
    // Folded pages start at estimated heights, so never fold what is being read. A later round tries again.
    if (scroll && rows.some(node => getTranscriptScroller(scroll).isReading(node))) continue;
    if (prior) {
      prior.range = range;
      prior.render = render;
      prior.append?.(count, range.indices.length);
    } else first.before(createWorkRange(range, render));
    for (const row of rows) row.remove();
  }
}

interface Page {
  start: number;
  end: number;
  height: number;
  node?: HTMLElement;
}

export function revealWorkIndex(mount: HTMLElement, index: number): void {
  for (const root of mount.querySelectorAll<HTMLElement>(':scope > .history-work-range')) {
    const state = views.get(root);
    if (!state || index < state.range.start || index >= state.range.end) continue;
    if (root.classList.contains('chat-work-hidden')) {
      mount.querySelector<HTMLButtonElement>('.chat-work[aria-controls~="' + root.id + '"]')?.click();
    }
    if (root.classList.contains('chat-fold-hidden')) {
      mount.querySelector<HTMLButtonElement>('.chat-fold[aria-controls~="' + root.id + '"]')?.click();
    }
    state.reveal?.(index);
    return;
  }
}

/** Keep measured gaps between visible pages. Focus and selection can pin additional pages. */
export function showWorkRange(root: HTMLElement, show: boolean, scroll: HTMLElement,
  decorate: (rows: HTMLElement[]) => void, mountPage?: (page: HTMLElement) => void,
  disposePage?: (page: HTMLElement) => void): void {
  const state = views.get(root);
  if (!state) return;
  state.decorate = decorate;
  state.mountPage = mountPage;
  state.disposePage = disposePage;
  if (!show) {
    if (state.append) releaseWorkRange(root);
    return;
  }
  if (state.append) { state.refresh?.(); return; }
  const view = root.ownerDocument.defaultView!;
  const scroller = getTranscriptScroller(scroll);
  const pages: Page[] = [];
  const gaps = new Map<number, HTMLElement>();
  let frame: number | undefined;
  let building: { page: Page; host: HTMLElement; index: number } | undefined;
  let target: Page | undefined;
  let width = 0;
  function schedule(): void {
    if (frame === undefined) frame = view.requestAnimationFrame(update);
  }
  function update(): void {
    frame = undefined;
    if (!state || !root.isConnected || isRenderIdle()) return;
    const rect = root.getBoundingClientRect();
    const viewport = scroll.getBoundingClientRect();
    const zoom = scroll.offsetHeight ? viewport.height / scroll.offsetHeight || 1 : 1;
    const gap = parseFloat(view.getComputedStyle(root).rowGap) || 0;
    const buffer = Math.max(600, viewport.height * 1.5);
    const selection = root.ownerDocument.getSelection();
    const wanted = new Set<Page>();
    let visible: Page | undefined;
    let y = rect.top;
    for (const page of pages) {
      const node = page.node;
      if (node?.childElementCount) page.height = node.offsetHeight || page.height;
      else if (width !== rect.width) page.height = (page.end - page.start) * 72;
      const bottom = y + page.height * zoom;
      if (!visible && bottom >= viewport.top && y <= viewport.bottom && !node?.childElementCount) visible = page;
      if (page === target || (bottom >= viewport.top - buffer && y <= viewport.bottom + buffer) ||
          (node && (node.contains(document.activeElement) ||
            (selection && !selection.isCollapsed && selection.containsNode(node, true))))) wanted.add(page);
      y = bottom + gap * zoom;
    }
    width = rect.width;
    const nodes: HTMLElement[] = [];
    let skipped = 0, first = 0;
    function spacer(): void {
      if (!skipped) return;
      const el = gaps.get(first) ?? document.createElement('div');
      if (!el.className) el.className = 'history-work-gap';
      const height = Math.max(0, skipped - gap) + 'px';
      if (el.style.height !== height) el.style.height = height;
      gaps.set(first, el);
      nodes.push(el);
      skipped = 0;
    }
    for (const page of pages) {
      if (!wanted.has(page)) {
        if (page.node) {
          remember(page.node, state);
          state.disposePage?.(page.node);
        }
        page.node = undefined;
        if (!skipped) first = page.start;
        skipped += page.height + gap;
        continue;
      }
      spacer();
      if (!page.node) {
        page.node = document.createElement('div');
        page.node.className = 'history-work-page chat-thread';
        page.node.style.height = page.height + 'px';
        page.node.dataset.start = String(page.start);
      }
      nodes.push(page.node);
    }
    spacer();
    const retained = new Set(nodes);
    for (const [key, el] of gaps) if (!retained.has(el)) gaps.delete(key);
    for (const el of Array.from(root.children)) if (!retained.has(el as HTMLElement)) el.remove();
    nodes.forEach((node, i) => {
      if (root.children[i] !== node) root.insertBefore(node, root.children[i] ?? null);
    });
    state.pages = [...wanted].map(page => page.node!);
    if (building && !wanted.has(building.page)) building = undefined;
    const page = building?.page ?? (target && !target.node?.childElementCount ? target : visible ?? [...wanted].find(p => !p.node?.childElementCount));
    if (!page) return;
    building ??= { page, host: document.createElement('div'), index: page.start };
    const deadline = performance.now() + 6;
    do { state.render(building.host, state.range.indices[building.index++]); }
    while (building.index < page.end && performance.now() < deadline);
    if (building.index === page.end) {
      const host = building.host;
      state.decorate?.(Array.from(host.children) as HTMLElement[]);
      scroller.preserve(root.parentElement!, () => {
        const node = page.node!;
        node.style.height = '';
        node.replaceChildren(...host.childNodes);
        state.mountPage?.(node);
        for (const el of node.querySelectorAll<HTMLElement>('details, .thoughts-toggle')) {
          const open = state.open.has(disclosureKey(el));
          // Embedded renderers already restore their own disclosure preferences.
          if (!open && (state.range.turnEnds || state.externalDisclosures)) continue;
          if (el instanceof view.HTMLDetailsElement) el.open = open;
          else if ((el.getAttribute('aria-expanded') === 'true') !== open) el.click();
        }
      });
      if (target === page) target = undefined;
      building = undefined;
    }
    schedule();
  }
  const unwatch = subscribeRenderIdle(idle => { if (!idle) schedule(); });
  const resize = view.ResizeObserver ? new view.ResizeObserver(schedule) : undefined;
  resize?.observe(scroll);
  resize?.observe(root);
  scroll.addEventListener('scroll', schedule, { passive: true });
  state.refresh = schedule;
  state.cancel = () => {
    state.refresh = undefined;
    if (frame !== undefined) view.cancelAnimationFrame(frame);
    unwatch();
    resize?.disconnect();
    scroll.removeEventListener('scroll', schedule);
    state.cancel = undefined;
  };
  state.reveal = index => {
    let offset = state.range.indices.length - 1;
    while (offset >= 0 && state.range.indices[offset] > index) offset--;
    target = pages.find(page => page.start <= offset && page.end > offset);
    if (target?.node?.childElementCount) target = undefined;
    schedule();
  };
  state.append = (start, end) => {
    let height = 0;
    let added = 0;
    for (let i = start; i < end;) {
      const boundary = state.range.turnEnds?.find(n => n >= i + PAGE) ?? (state.range.turnEnds ? end : i + PAGE);
      const size = Math.min(boundary, end) - i;
      pages.push({ start: i, end: i + size, height: size * 72 });
      height += size * 72;
      added++;
      i += size;
    }
    // Establish scroll extent synchronously, before initial pinning or prepend anchoring.
    const gap = document.createElement('div');
    const spacing = parseFloat(view.getComputedStyle(root).rowGap) || 0;
    height += spacing * (added - 1);
    gap.className = 'history-work-gap';
    gap.style.height = height + 'px';
    root.append(gap);
    schedule();
  };
  state.append(0, state.range.indices.length);
}
