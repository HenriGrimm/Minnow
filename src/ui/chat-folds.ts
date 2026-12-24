import type { Chat } from '../types';
import { ChatRunLine, type RunLineStep } from './chat-run-line';
import { createIcon } from './icon';
import { workRangeIndices } from './history-work-range';
import { runningToolAction, getToolAction } from './tool-call-presentation';
import { workCallKind, workCallsIcon, workCallsLabel, type WorkCall } from './tool-call-batch';

/**
 * Compact view: the work between two messages is one line. While it runs, the line says what is
 * happening now; then it settles to a tally. Its rows stay at their mount and only change class,
 * so history paging, message actions and open tool calls keep working.
 */
interface Fold {
  key: string;
  button: HTMLButtonElement;
  items: HTMLElement[];
  run?: ChatRunLine;
  label?: string;
}

export interface ChatFolds {
  folds: Map<string, Fold>;
  /** What the reader chose, by key, so a rebuilt page opens the same stretches again. */
  choices: Map<string, boolean>;
  /** How a stretch starts: open once the reader opened a whole live turn. */
  startOpen: boolean;
  /** The line of the work in flight. Its key can change when its first row is saved. */
  live?: Fold;
}

export interface FoldOptions {
  chat: Chat;
  /** The turn is generating, so its last stretch is the work in flight. */
  live: boolean;
  /** Repaint after a click. */
  repaint: () => void;
}

interface Stretch {
  key: string;
  items: HTMLElement[];
  /** Work that has no row of its own yet: a call being written under this message. */
  after?: HTMLElement;
  live: boolean;
}

const LIVE_KEY = 'live';
const ITEM_CLASSES = ['chat-fold-item', 'chat-fold-hidden'] as const;
let nextId = 0;

export function createChatFolds(choices = new Map<string, boolean>()): ChatFolds {
  return { folds: new Map(), choices, startOpen: false };
}

/** Rows that must be seen whatever the reader folded. */
function needsReader(row: HTMLElement, live: boolean): boolean {
  if (row.matches('.sub-agent-card, .sub-agent-group')) return true;
  // A model that stopped answering offers Stop and Switch model on its own row.
  if (row.querySelector(':scope > .stream-status--stalled:not(.hidden)')) return true;
  return live && (row.dataset.toolName === 'ask_question' || Boolean(row.querySelector('[data-tool-name="ask_question"]')));
}

/** A paged range of saved rounds with no words of their own is one more piece of the same work. */
export function isSilentRange(row: HTMLElement, chat: Chat): boolean {
  if (!row.classList.contains('history-work-range')) return false;
  const indices = workRangeIndices(row);
  return indices.length > 0 && indices.every((i) => {
    const message = chat.history[i];
    return message?.role === 'assistant' && 'tool_calls' in message && !message.content?.trim();
  });
}

function stretchesOf(rows: readonly HTMLElement[], options: FoldOptions): Stretch[] {
  const stretches: Stretch[] = [];
  let current: Stretch | null = null;
  const start = (row: HTMLElement): Stretch => {
    const stretch: Stretch = { key: row.dataset.historyIndex ?? LIVE_KEY, items: [], live: false };
    stretches.push(stretch);
    return stretch;
  };
  for (const row of rows) {
    if (row.hidden || row.matches('.tool-call-msg--delegated, .tool-call-batch--delegated')) continue;
    if ((row.matches('.chat-step, .chat-read-folded') || isSilentRange(row, options.chat)) && !needsReader(row, options.live)) {
      current ??= start(row);
      current.items.push(row);
      continue;
    }
    // The thought that led to this message belongs to the work before it.
    const thought = row.matches('.msg.assistant') ? row.querySelector<HTMLElement>(':scope > .thoughts-panel-wrap:not(.thoughts-panel-wrap--live)') : null;
    if (current && thought && !needsReader(row, options.live)) current.items.push(thought);
    current = null;
    if (options.live && row.matches('.msg.assistant[data-live-tool], .msg.assistant:has(> .tool-start-indicator)')) {
      current = start(row);
      current.after = row;
    }
  }
  if (options.live && current) current.live = true;
  return stretches;
}

function callsOf(items: readonly HTMLElement[], chat: Chat): { calls: WorkCall[]; failed: number; rows: HTMLElement[] } {
  const calls: WorkCall[] = [];
  const rows: HTMLElement[] = [];
  let failed = 0;
  for (const item of items) {
    if (item.classList.contains('history-work-range')) {
      for (const i of workRangeIndices(item)) {
        const message = chat.history[i];
        if (message?.role !== 'assistant' || !('tool_calls' in message)) continue;
        for (const call of message.tool_calls ?? []) calls.push({ name: call.function.name });
      }
      continue;
    }
    const tools = item.matches('.tool-call-msg') ? [item] : Array.from(item.querySelectorAll<HTMLElement>('.tool-call-msg'));
    for (const tool of tools) {
      if (tool.hidden || tool.classList.contains('tool-call-msg--delegated')) continue;
      calls.push({ name: tool.dataset.toolName?.trim() || 'tool', file: tool.dataset.filePath });
      if (tool.classList.contains('tool-call-msg--fail')) failed++;
      rows.push(tool);
    }
  }
  return { calls, failed, rows };
}

function rowText(row: HTMLElement, selector: string): string {
  return row.querySelector(selector)?.textContent?.trim() ?? '';
}

function toolStep(row: HTMLElement): RunLineStep {
  const name = row.dataset.toolName?.trim() || 'tool';
  return {
    kind: workCallKind(name),
    verb: runningToolAction(rowText(row, '.tool-call-action') || getToolAction(name)),
    what: rowText(row, '.tool-call-target:not(.hidden)'),
  };
}

/** A call still being written: its name is known, and for a file the name and how much has arrived. */
function preparingStep(row: HTMLElement, name: string): RunLineStep {
  const [subject = '', ...size] = (rowText(row, '.stream-status__detail')).split(' · ');
  const file = subject.replace(/^(?:Preparing|Pending|Running) /, '');
  return {
    kind: workCallKind(name),
    verb: runningToolAction(getToolAction(name)),
    what: file === name ? '' : file,
    detail: size.join(' · '),
  };
}

/** What the agent is doing now, read from the tail: the work in flight is always last. */
export function currentStep(items: readonly HTMLElement[], tools: readonly HTMLElement[], after?: HTMLElement): RunLineStep {
  const running = tools.filter((row) => row.querySelector('.tool-call-summary--running')).at(-1);
  if (running) return toolStep(running);
  const row = after ?? items.filter((item) => item.matches('.msg.assistant[data-stream-phase]')).at(-1);
  if (row?.dataset.liveTool) return preparingStep(row, row.dataset.liveTool);
  if (row) {
    const heading = rowText(row, '.thoughts-panel-wrap--live .thoughts-toggle__heading:not([hidden]) .thoughts-toggle__heading-text');
    if (heading || row.dataset.streamPhase === 'thinking') return { kind: 'think', verb: 'Thinking', what: heading };
    // Loading a model, reading the prompt and waiting for a slot say so. Plain waiting reads as thinking.
    const status = row.querySelector<HTMLElement>(':scope > .stream-status:not(.hidden)');
    const label = status && !status.classList.contains('stream-status--generating') ? rowText(status, '.stream-status__label') : '';
    const detail = status ? rowText(status, '.stream-status__detail') : '';
    const verb = label.replace(/…$/, '');
    // Between calls every model reads its prompt for a moment. Only one that reports progress is worth naming.
    return { kind: 'think', verb: !verb || verb === 'Processing prompt' && !detail ? 'Thinking' : verb, what: '', detail };
  }
  const last = tools.at(-1);
  return last ? toolStep(last) : { kind: 'think', verb: 'Thinking', what: '' };
}

/** "Read src/queue.ts" for one call, a tally for more. */
function settledLabel(calls: readonly WorkCall[], rows: readonly HTMLElement[]): string {
  if (!calls.length) return 'Thoughts';
  if (calls.length === 1 && rows[0]) {
    return [rowText(rows[0], '.tool-call-action'), rowText(rows[0], '.tool-call-target:not(.hidden)')].filter(Boolean).join(' ');
  }
  return workCallsLabel(calls);
}

function chevron(): SVGElement | HTMLElement {
  return createIcon('chevronRight', { className: 'chat-fold__chevron', size: 14 });
}

function setAttr(el: HTMLElement, name: string, value: string): void {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}

function setClass(el: HTMLElement, name: string, on: boolean): void {
  if (el.classList.contains(name) !== on) el.classList.toggle(name, on);
}

function makeFold(key: string): Fold {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'chat-fold';
  return { key, button, items: [] };
}

function paintLive(fold: Fold, stretch: Stretch, calls: readonly WorkCall[], rows: readonly HTMLElement[]): void {
  if (!fold.run) {
    fold.run = new ChatRunLine(chevron(), () => paintName(fold, ''));
    fold.button.replaceChildren(fold.run.el);
    fold.label = undefined;
  }
  setClass(fold.button, 'chat-fold--live', true);
  fold.run.update(currentStep(stretch.items, rows, stretch.after), calls.length);
  paintName(fold, '');
}

function paintSettled(fold: Fold, calls: readonly WorkCall[], failed: number, rows: readonly HTMLElement[]): void {
  const text = settledLabel(calls, rows);
  const key = `${text}|${failed}`;
  if (fold.label !== key || fold.run) {
    fold.run?.dispose();
    fold.run = undefined;
    fold.label = key;
    const label = document.createElement('span');
    label.className = 'chat-fold__label';
    label.textContent = text;
    const parts: Array<Element> = [createIcon(calls.length ? workCallsIcon(calls) : 'thinkingBrain', { className: 'chat-fold__icon', size: 15 }), label];
    if (failed) {
      const bad = document.createElement('span');
      bad.className = 'chat-fold__failed';
      bad.textContent = `${failed} failed`;
      parts.push(bad);
    }
    fold.button.replaceChildren(...parts, chevron());
  }
  setClass(fold.button, 'chat-fold--live', false);
  paintName(fold, failed ? `${text}, ${failed} failed` : text);
}

function paintName(fold: Fold, settled: string): void {
  const text = settled || fold.run?.text || '';
  setAttr(fold.button, 'aria-label', `${text}. ${fold.button.getAttribute('aria-expanded') === 'true' ? 'Hide steps' : 'Show steps'}`);
}

function release(fold: Fold): void {
  fold.run?.dispose();
  fold.button.remove();
}

function clearItems(rows: Iterable<HTMLElement>): void {
  for (const row of rows) {
    // Alone again, the group keeps showing its rows only if the reader had opened the fold.
    if (isPlainBatch(row) && row.classList.contains('chat-fold-item')) row.open = !row.classList.contains('chat-fold-hidden');
    for (const name of ITEM_CLASSES) setClass(row, name, false);
  }
}

/** A group of calls inside a fold shows its rows at once: its own line would repeat the fold's. */
function isPlainBatch(row: HTMLElement): row is HTMLDetailsElement {
  return row.matches('.tool-call-batch:not([data-reasoning-summary-title])');
}

/**
 * Fold each stretch of `rows`, the visible work of one turn in order. Classes and nodes are only
 * written when they change: a live turn repaints on every step it takes.
 */
export function syncChatFolds(rows: readonly HTMLElement[], state: ChatFolds, options: FoldOptions): void {
  const stretches = stretchesOf(rows, options);
  const claimed = new Set<string>();
  const folded = new Set<HTMLElement>();
  const previousLive = state.live;
  state.live = undefined;
  const keys = new Set(stretches.map((stretch) => stretch.key));
  for (const stretch of stretches) {
    const { calls, failed, rows: tools } = callsOf(stretch.items, options.chat);
    // One settled step is already one line.
    if (!stretch.live && (!stretch.items.length || (stretch.items.length === 1 && !stretch.items[0]!.matches('.history-work-range')))) continue;
    let fold = state.folds.get(stretch.key);
    if (!fold && previousLive && !keys.has(previousLive.key) && state.folds.get(previousLive.key) === previousLive) {
      // The same work, now that its first row has a saved index.
      fold = previousLive;
      state.folds.delete(fold.key);
      const choice = state.choices.get(fold.key);
      state.choices.delete(fold.key);
      if (choice !== undefined) state.choices.set(stretch.key, choice);
      fold.key = stretch.key;
      state.folds.set(fold.key, fold);
    }
    if (!fold) {
      fold = makeFold(stretch.key);
      state.folds.set(stretch.key, fold);
      const made = fold;
      made.button.addEventListener('click', () => {
        state.choices.set(made.key, made.button.getAttribute('aria-expanded') !== 'true');
        options.repaint();
      });
    }
    claimed.add(fold.key);
    const open = state.choices.get(fold.key) ?? state.startOpen;
    const focused = document.activeElement;
    if (!open && focused && stretch.items.some((item) => item.contains(focused))) queueMicrotask(() => fold.button.focus());
    fold.items = stretch.items;
    if (stretch.items.length) {
      setAttr(fold.button, 'aria-expanded', String(open));
      for (const item of stretch.items) {
        folded.add(item);
        if (!item.id) item.id = `chat-fold-item-${++nextId}`;
        setClass(item, 'chat-fold-item', true);
        if (isPlainBatch(item) && !item.open) item.open = true;
        setClass(item, 'chat-fold-hidden', !open);
      }
      setAttr(fold.button, 'aria-controls', stretch.items.map((item) => item.id).join(' '));
    } else {
      fold.button.removeAttribute('aria-expanded');
      fold.button.removeAttribute('aria-controls');
    }
    fold.button.disabled = !stretch.items.length;
    if (stretch.live) { state.live = fold; paintLive(fold, stretch, calls, tools); }
    else paintSettled(fold, calls, failed, tools);
    const first = stretch.items[0];
    if (stretch.after && !first) {
      if (stretch.after.nextElementSibling !== fold.button) stretch.after.after(fold.button);
    } else if (first && first.previousElementSibling !== fold.button) first.before(fold.button);
  }
  for (const [key, fold] of state.folds) {
    if (claimed.has(key)) continue;
    release(fold);
    state.folds.delete(key);
    clearItems(fold.items.filter((item) => !folded.has(item)));
  }
  clearItems(rows.filter((row) => !folded.has(row)));
}

/** Give every row back, for the full view, a closed turn or a disposed mount. */
export function releaseChatFolds(state: ChatFolds): void {
  for (const fold of state.folds.values()) {
    release(fold);
    clearItems(fold.items);
  }
  state.folds.clear();
  state.live = undefined;
}

/** The one-second tick: headings and arriving characters change without any structural mutation. */
export function tickChatFolds(state: ChatFolds): void {
  const fold = state.live;
  if (!fold?.run) return;
  const tools = fold.items.flatMap((item) => (item.matches('.tool-call-msg') ? [item] : Array.from(item.querySelectorAll<HTMLElement>('.tool-call-msg'))));
  const before = fold.button.previousElementSibling;
  const after = fold.items.length ? undefined : before instanceof HTMLElement ? before : undefined;
  fold.run.update(currentStep(fold.items, tools, after), fold.run.calls);
  paintName(fold, '');
}
