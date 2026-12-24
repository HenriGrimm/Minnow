import { chatMotionAllowed } from './chat-motion';
import type { WorkCallKind } from './tool-call-batch';

export type RunLineKind = WorkCallKind | 'think';

/** What the agent is doing right now: "Reading" "src/queue.ts". */
export interface RunLineStep {
  kind: RunLineKind;
  verb: string;
  what: string;
  /** Progress that ticks inside one step ("1,240 characters"); it changes without motion. */
  detail?: string;
}

/**
 * Nine cells of the logo's grid form a figure per kind of step: lines for reading, a lens for
 * searching, a pencil for editing, a prompt for running. A digit is how many cells share a place.
 */
const FIGURES: Record<RunLineKind, readonly string[]> = {
  think: ['.....', '.....', '3.3.3', '.....', '.....'],
  read: ['1111.', '.....', '111..', '.....', '11...'],
  find: ['.11..', '1..1.', '1..1.', '.11..', '....1'],
  edit: ['...11', '..11.', '.11..', '11...', '1....'],
  run: ['1....', '.1...', '..2..', '.1...', '1.111'],
};

const CELL_PX = 3;
const MOVE_MS = 420;
const EASING = 'cubic-bezier(0.16, 1, 0.3, 1)';
/** Steps that finish faster than this share one change of the line. */
const DWELL_MS = 450;
/** A pause between two calls only becomes "Thinking" once it lasts. */
const THINK_DWELL_MS = 900;

interface Cell { el: HTMLElement; r: number; c: number }

function places(kind: RunLineKind): Array<{ r: number; c: number }> {
  return FIGURES[kind].flatMap((row, r) => [...row].flatMap((n, c) =>
    Array.from({ length: Number(n) || 0 }, () => ({ r, c }))));
}

function span(className: string, parent?: HTMLElement, text?: string): HTMLElement {
  const el = document.createElement('span');
  el.className = className;
  if (text != null) el.textContent = text;
  parent?.append(el);
  return el;
}

/** The line that says what is happening now. It changes in place, so nothing around it moves. */
export class ChatRunLine {
  readonly el = span('chat-run-line');
  private readonly mark = span('chat-run-line__mark', this.el);
  private readonly words = span('chat-run-line__words', this.el);
  private readonly tail = span('chat-run-line__tail', this.el);
  private readonly count = span('chat-run-line__count', this.tail);
  private readonly cells: Cell[];
  private layer = span('chat-run-line__layer', this.words);
  private shown: RunLineStep | null = null;
  private pending: { step: RunLineStep; calls: number } | null = null;
  private changedAt = 0;
  /** Calls so far, counting any the line has not caught up with. */
  calls = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(chevron: Element, private readonly onChange: () => void = () => {}) {
    this.mark.setAttribute('aria-hidden', 'true');
    this.tail.append(chevron);
    this.cells = places('think').map((place) => {
      const el = span('chat-run-line__cell', this.mark);
      span('chat-run-line__pixel', el);
      return { el, ...place };
    });
  }

  /** The words on the line, for its accessible name. */
  get text(): string {
    return this.shown ? [this.shown.verb, this.shown.what].filter(Boolean).join(' ') : '';
  }

  update(step: RunLineStep, calls: number): void {
    const now = this.shown;
    this.calls = calls;
    if (!now || (now.verb === step.verb && now.what === step.what && now.kind === step.kind)) {
      this.clearPending();
      this.show(step, calls);
      return;
    }
    const dwell = step.kind === 'think' && now.kind !== 'think' && !step.what ? THINK_DWELL_MS : DWELL_MS;
    const wait = this.changedAt + dwell - Date.now();
    if (wait <= 0) { this.clearPending(); this.show(step, calls); return; }
    this.pending = { step, calls };
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const next = this.pending;
      this.clearPending();
      if (next) this.show(next.step, next.calls);
    }, wait);
    // Tests run this under Node; a held change must not keep the process alive.
    (this.timer as { unref?: () => void }).unref?.();
  }

  dispose(): void {
    this.clearPending();
  }

  private clearPending(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = null;
  }

  private show(step: RunLineStep, calls: number): void {
    const from = this.shown;
    const same = from && from.verb === step.verb && from.what === step.what;
    this.shown = step;
    const animate = Boolean(from) && this.el.isConnected && chatMotionAllowed(this.el);
    if (from?.kind !== step.kind) this.arrange(step.kind, animate);
    if (same) {
      this.setDetail(step.detail);
      this.setCount(calls);
      return;
    }
    this.changedAt = Date.now();
    const before = animate ? this.tail.getBoundingClientRect().left : 0;
    this.swap(step, from, animate);
    this.setCount(calls);
    // The count follows the words' new length by gliding there.
    const shift = animate ? before - this.tail.getBoundingClientRect().left : 0;
    if (Math.abs(shift) > 0.5) {
      this.tail.animate([{ transform: `translateX(${shift}px)` }, { transform: 'none' }], { duration: 260, easing: EASING });
    }
    this.onChange();
  }

  private setCount(calls: number): void {
    const text = calls ? `${calls} step${calls === 1 ? '' : 's'}` : '';
    if (this.count.textContent !== text) this.count.textContent = text;
  }

  private setDetail(detail = ''): void {
    const el = this.layer.querySelector<HTMLElement>('.chat-run-line__detail');
    if (el && el.textContent !== detail) el.textContent = detail;
  }

  /** New words take the flow; the old ones are lifted out of it and fade where they were. */
  private swap(step: RunLineStep, from: RunLineStep | null, animate: boolean): void {
    const old = this.layer;
    const layer = span('chat-run-line__layer');
    const verb = span('chat-run-line__verb', layer, step.verb);
    if (step.what) layer.append(' ');
    const what = span('chat-run-line__what', layer, step.what);
    span('chat-run-line__detail', layer, step.detail ?? '');
    this.layer = layer;
    // A burst can land mid-fade; only one set of old words is ever on its way out.
    this.words.querySelectorAll('.chat-run-line__layer--out').forEach((el) => el.remove());
    this.words.append(layer);
    if (!animate) { old.remove(); return; }
    old.classList.add('chat-run-line__layer--out');
    // The verb holds still while only the file changes.
    const partial = from?.verb === step.verb && Boolean(from.what && step.what);
    if (partial) old.querySelector<HTMLElement>('.chat-run-line__verb')!.style.visibility = 'hidden';
    old.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 130, easing: 'ease-out', fill: 'forwards' })
      .finished.then(() => old.remove(), () => old.remove());
    for (const el of partial ? [what] : [verb, what]) {
      el.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
        { duration: 320, delay: 100, easing: EASING, fill: 'backwards' });
    }
  }

  /** Each cell takes the nearest free place, so one figure folds into the next instead of scattering. */
  private arrange(kind: RunLineKind, animate: boolean): void {
    this.mark.dataset.kind = kind;
    const free = places(kind);
    const pairs = this.cells.flatMap((cell) => free.map((place) => ({
      cell, place, distance: (place.r - cell.r) ** 2 + (place.c - cell.c) ** 2,
    }))).sort((a, b) => a.distance - b.distance);
    const settled = new Set<unknown>();
    const moves: Array<{ cell: Cell; r: number; c: number }> = [];
    for (const { cell, place } of pairs) {
      if (settled.has(cell) || settled.has(place)) continue;
      settled.add(cell).add(place);
      moves.push({ cell, ...place });
    }
    for (const { cell, r, c } of moves) {
      const from = `translate(${cell.c * CELL_PX}px, ${cell.r * CELL_PX}px)`;
      const to = `translate(${c * CELL_PX}px, ${r * CELL_PX}px)`;
      cell.el.style.transform = to;
      cell.el.style.setProperty('--run-c', String(c));
      cell.el.style.setProperty('--run-r', String(r));
      // The prompt's underscore is the part that blinks.
      cell.el.classList.toggle('chat-run-line__cell--blink', kind === 'run' && r === 4 && c > 1);
      if (animate && from !== to) {
        cell.el.animate([{ transform: from }, { transform: to }],
          { duration: MOVE_MS, delay: (c + r) * 16, easing: EASING, fill: 'backwards' });
      }
      cell.r = r;
      cell.c = c;
    }
  }
}
