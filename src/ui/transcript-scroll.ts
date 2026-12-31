import { chatMotionAllowed } from './chat-motion';

/** One owner for each transcript's follow state and programmatic scroll writes. */
export const CHAT_PIN_THRESHOLD_PX = 80;
const END_TOLERANCE_PX = 1;
const TOUCH_INTENT_PX = 2;
/** Time the view takes to catch up with new text, roughly. */
const GLIDE_SMOOTH_S = 0.12;
/** Never trail the end by more than this share of the viewport. */
const GLIDE_MAX_VIEWPORTS = 0.5;
/** Small losses at the tail (a status line going away between steps) keep their space instead of dropping the text. */
const HOLD_MAX_PX = 160;
const HOLD_LIVE_MS = 900;
/** Rows folding away by more than this keep the newest text still; less is a line changing height. */
const FOLD_MIN_PX = 40;
const MARKS_MAX = 24;
/** A new turn travels most of the viewport, so it takes a little longer than following text. */
const TURN_SMOOTH_S = 0.17;
/** Space above the message that starts a turn, as long as nothing older shows in it. */
const TURN_GAP_PX = 28;
/** A long message keeps this share of the viewport free for its reply. */
const TURN_REPLY_SHARE = 0.5;

export interface TranscriptScrollAnchor {
  pinned: boolean;
  distanceFromBottom: number;
}

export function transcriptBottomDistance(root: HTMLElement): number {
  return Math.max(0, root.scrollHeight - root.clientHeight - root.scrollTop);
}

/** Saved messages, plus the reply being written, which has no history index yet. */
const MESSAGE_ROWS = '[data-history-index]:not(.history-work-range), .msg.assistant[data-stream-phase]';

function replyBlocks(row: HTMLElement): Element[] {
  return Array.from(row.querySelector(':scope > .msg-bubble')?.children ?? []);
}

/** Layout position inside the scrolled content. Unlike a client rect it ignores running transforms. */
function contentTop(el: HTMLElement, root: HTMLElement): number {
  let top = 0;
  for (let node: HTMLElement | null = el; node && node !== root; node = node.offsetParent as HTMLElement | null) {
    // A root that is not positioned is skipped by offsetParent and shares its own with the rows.
    if (node === root.offsetParent) return top - root.offsetTop;
    top += node.offsetTop;
  }
  return top;
}

/** A row on screen when the tail was last drawn. A reply is marked by a block, so its saved copy can stand in for the live row. */
interface TailMark { row: HTMLElement; block: number; top: number }
interface DrawnTail { top: number; viewport: number; width: number; marks: TailMark[]; floor: number | null }

const controllers = new WeakMap<HTMLElement, TranscriptScroller>();

export function getTranscriptScroller(root: HTMLElement): TranscriptScroller {
  let controller = controllers.get(root);
  if (!controller) {
    controller = new TranscriptScroller(root);
    controllers.set(root, controller);
  }
  return controller;
}

/**
 * After a click on plain transcript text the page body holds focus, yet the keyboard
 * still scrolls that transcript. Hand it the keys its own listener never sees.
 */
const pressed = new WeakMap<Document, WeakRef<HTMLElement>>();
const tracked = new WeakSet<Document>();
function trackPressedTranscript(doc: Document): void {
  if (tracked.has(doc)) return;
  tracked.add(doc);
  doc.addEventListener('pointerdown', event => {
    let node = event.target as HTMLElement | null;
    while (node && !controllers.has(node)) node = node.parentElement;
    if (node) pressed.set(doc, new WeakRef(node));
    else pressed.delete(doc);
  }, { capture: true, passive: true });
  doc.addEventListener('keydown', event => {
    if (event.target !== doc.body && event.target !== doc.documentElement) return;
    const root = pressed.get(doc)?.deref();
    if (root?.isConnected) controllers.get(root)?.onKey(event);
  });
}

class TranscriptScroller {
  // A fresh viewport follows by default, but may already have a reading
  // position when first captured, before any scroll or jump.
  private pinned?: boolean;
  private intent: 'up' | 'down' | 'jump' | null = null;
  private lastDirection: 'up' | 'down' | null = null;
  /** The end as it stood when the current downward gesture began. Native scrolling stops there even if the tail has moved on. */
  private downTarget: number | null = null;
  private position: { top: number; height: number; viewport: number };
  private listeners = new Set<() => void>();
  /** The offset was lost while hidden; `position` still holds where the reader was. */
  private displaced = false;
  private scrubbing = false;
  private touchY: number | null = null;
  /** Following eases towards the end instead of jumping there. */
  private smooth = false;
  private drawn: DrawnTail | null = null;
  private glide: { frame: number; last: number; velocity: number } | null = null;
  /** Empty space kept under the tail so a brief loss does not pull the text down. */
  private hold = 0;
  private holdBase = 0;
  private holdUntil = 0;
  private holdTimer: ReturnType<typeof setTimeout> | undefined;
  /** Finds the message that started the latest turn; null while it has not been painted. */
  private findTurn: (() => HTMLElement | null) | null = null;
  private turnRow: HTMLElement | null = null;
  /** Scroll offset that puts that message at the top. The end is never above it, so a short reply leaves empty space below. */
  private floor: number | null = null;
  private floorPx = 0;
  /** The next turn's message is on its way, or gliding to the top. */
  private arriving: 'awaited' | 'moving' | null = null;

  constructor(private root: HTMLElement) {
    this.position = this.readPosition();
    root.addEventListener('scroll', () => this.onScroll(), { passive: true });
    root.addEventListener('scrollend', () => {
      // The browser scrolls to the end it last drew, which can trail the text by a few lines.
      const settled = this.downTarget !== null && this.root.scrollTop >= this.downTarget - CHAT_PIN_THRESHOLD_PX;
      this.downTarget = null;
      if (this.lastDirection === 'down' && !this.isPinned() && (settled || this.atEnd())) {
        return this.repin();
      }
      this.notify();
    }, { passive: true });
    root.addEventListener('wheel', event => {
      if (event.deltaY) this.userIntent(event.deltaY < 0 ? 'up' : 'down');
    }, { passive: true });
    root.addEventListener('keydown', event => this.onKey(event));
    trackPressedTranscript(root.ownerDocument);
    root.addEventListener('touchstart', event => {
      this.touchY = event.touches.length === 1 ? event.touches[0].clientY : null;
    }, { passive: true });
    root.addEventListener('touchmove', event => {
      if (this.touchY === null || event.touches.length !== 1) return;
      const y = event.touches[0].clientY;
      const delta = this.touchY - y;
      if (Math.abs(delta) <= TOUCH_INTENT_PX) return;
      this.touchY = y;
      this.userIntent(delta < 0 ? 'up' : 'down');
    }, { passive: true });
    const endTouch = () => { this.touchY = null; };
    root.addEventListener('touchend', endTouch, { passive: true });
    root.addEventListener('touchcancel', endTouch, { passive: true });
    root.addEventListener('pointerdown', event => {
      if (this.intent === 'jump') this.intent = null;
      this.downTarget = null;
      if (event.pointerType === 'touch' || this.scrubbing) return;
      this.scrubbing = true;
      const doc = root.ownerDocument;
      const view = doc.defaultView;
      const end = () => {
        this.scrubbing = false;
        doc.removeEventListener('pointerup', end, true);
        doc.removeEventListener('pointercancel', end, true);
        view?.removeEventListener('blur', end);
      };
      doc.addEventListener('pointerup', end, true);
      doc.addEventListener('pointercancel', end, true);
      view?.addEventListener('blur', end);
    });
    root.addEventListener('load', () => this.follow(), true);
  }

  subscribe(listener: () => void): void { this.listeners.add(listener); }
  isPinned(): boolean { return this.pinned ?? true; }
  private atEnd(): boolean { return transcriptBottomDistance(this.root) <= END_TOLERANCE_PX; }
  /** A gesture to the bottom of a streaming chat ends where the bottom was, just short of the new text. */
  private reachedEnd(): boolean {
    return this.atEnd() || this.downTarget !== null && this.root.scrollTop >= this.downTarget - END_TOLERANCE_PX;
  }
  /** True for a row on screen while the reader is away from the tail. */
  isReading(row: Element): boolean {
    if (this.isPinned()) return false;
    const rect = row.getBoundingClientRect();
    const viewport = this.root.getBoundingClientRect();
    return rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom;
  }
  private notify(): void { for (const listener of this.listeners) listener(); }
  private readPosition() {
    return { top: this.root.scrollTop, height: this.root.scrollHeight, viewport: this.root.clientHeight };
  }

  onKey(event: KeyboardEvent): void {
    if (['Home', 'PageUp', 'ArrowUp'].includes(event.key)) this.userIntent('up');
    else if (['End', 'PageDown', 'ArrowDown'].includes(event.key)) this.userIntent('down');
    // Space scrolls the page too, unless it types or presses a control.
    else if (event.key === ' ' && !(event.target as Element).closest?.('button, a, summary, input, textarea, select, [contenteditable]')) {
      this.userIntent(event.shiftKey ? 'up' : 'down');
    }
  }

  private userIntent(direction: 'up' | 'down'): void {
    this.intent = this.lastDirection = direction;
    this.pinned = direction === 'down' && (this.isPinned() || this.atEnd());
    if (!this.pinned) this.forgetTail();
    // Later moves of one gesture keep its first target: the finger chases a bottom that keeps moving.
    if (direction === 'up') this.downTarget = null;
    else this.downTarget ??= Math.max(0, this.root.scrollHeight - this.root.clientHeight);
    this.notify();
  }

  private onScroll(): void {
    this.restoreDisplaced();
    const previous = this.position;
    if (!this.record()) return;
    const next = this.position;
    const sameLayout = next.height === previous.height && next.viewport === previous.viewport;
    const up = next.top < previous.top;
    const down = next.top > previous.top;
    const intent = this.intent;
    // A native Page Up can keep moving after an instant jump. Reassert the
    // jump until its write lands; fresh input replaces the intent immediately.
    if (intent === 'jump' && up && !this.scrubbing && !this.atEnd()) return this.follow();
    this.intent = null;
    if (intent === 'up' || up && (sameLayout || this.scrubbing)) {
      this.pinned = false;
      this.lastDirection = 'up';
    } else if (this.isPinned()) {
      // Downward input and delayed scroll events must not cancel a pending follow.
      // A glide hears its own writes; its next frame corrects the view anyway.
      if (this.glide && sameLayout) return;
      return this.follow();
    } else if (intent === 'down' || this.scrubbing || down) {
      this.pinned = this.reachedEnd();
      this.lastDirection = 'down';
      if (this.pinned) return this.repin();
    }
    if (!this.isPinned()) this.forgetTail();
    this.notify();
  }

  /**
   * A hidden chat has no height, and showing it again lays it out at full height first.
   * Both reset the offset without the reader moving, so keep their position to restore.
   */
  private record(): boolean {
    const next = this.readPosition();
    if (!this.isPinned() && this.position.top > 0 && next.height <= next.viewport) {
      this.displaced = true;
      return false;
    }
    this.position = next;
    this.displaced = false;
    return true;
  }

  /** Put the reader back as soon as the transcript has a real layout, before anything measures it. */
  private restoreDisplaced(): void {
    if (this.displaced && this.root.scrollHeight > this.root.clientHeight) this.writeTo(this.position.top);
  }

  // ── New turns ──────────────────────────────────────────────────────────────

  /**
   * Keep the message `find` returns at the top of the view until its reply outgrows it.
   * With `arrive` the message is still to come: the view stays put until then and glides to it.
   */
  setTurn(find: (() => HTMLElement | null) | null, arrive = false): void {
    this.findTurn = find;
    this.turnRow = null;
    this.arriving = find && arrive ? 'awaited' : null;
    if (!arrive) this.floor = null;
    this.syncTurn();
    this.paintFloor();
  }

  /** Measure where the turn starts. Rows above it can load, fold or reflow at any time. */
  private syncTurn(): void {
    if (!this.findTurn || !this.root.clientHeight) return;
    if (!this.turnRow?.isConnected) {
      this.turnRow = this.findTurn();
      this.turnRow?.classList.add('msg--turn-start');
    }
    const row = this.turnRow;
    // Between the sent bubble and its saved copy the last measured place still holds.
    if (!row?.offsetHeight) return;
    if (this.arriving === 'awaited') this.arriving = 'moving';
    const top = contentTop(row, this.root);
    let above = row.previousElementSibling as HTMLElement | null;
    while (above && !above.offsetHeight) above = above.previousElementSibling as HTMLElement | null;
    const clear = above ? contentTop(above, this.root) + above.offsetHeight : 0;
    this.floor = Math.max(0, Math.round(Math.max(top - TURN_GAP_PX, clear,
      top + row.offsetHeight - this.root.clientHeight * (1 - TURN_REPLY_SHARE))));
    this.paintFloor();
  }

  /** The transcript can scroll at least this far (`[data-turn-floor]` in messages.css). Held space comes on top. */
  private paintFloor(): void {
    const next = this.floor ? this.floor + this.hold : 0;
    if (next === this.floorPx) return;
    this.floorPx = next;
    this.root.toggleAttribute('data-turn-floor', next > 0);
    if (next) this.root.style.setProperty('--mn-turn-floor', `${next}px`);
    else this.root.style.removeProperty('--mn-turn-floor');
  }

  // ── Smooth following ───────────────────────────────────────────────────────

  /** Ease the view along with new content. Opening a chat, jumps and resizes stay instant. */
  setSmoothFollow(on: boolean): void {
    if (this.smooth === on) return;
    this.smooth = on;
    if (!on) { this.stopGlide(); this.releaseHold(); }
    this.drawn = null;
  }

  private rows(): HTMLElement[] {
    let host = this.root;
    while (host.childElementCount === 1 && !host.firstElementChild!.matches('.msg')) host = host.firstElementChild as HTMLElement;
    return Array.from(host.children) as HTMLElement[];
  }

  /** Remember where the tail stands so the next change can tell growth below from movement above. */
  private rememberTail(top: number): void {
    const marks: TailMark[] = [];
    const rows = this.rows();
    for (let i = rows.length - 1; i >= 0 && marks.length < MARKS_MAX; i--) {
      const row = rows[i];
      if (!row.offsetHeight) continue;
      const rowTop = contentTop(row, this.root);
      const blocks = row.matches('.msg.assistant') ? replyBlocks(row) as HTMLElement[] : [];
      const block = blocks.findIndex(node => node.offsetHeight > 0 && contentTop(node, this.root) + node.offsetHeight > top);
      marks.push({ row, block, top: block < 0 ? rowTop : contentTop(blocks[block], this.root) });
      if (rowTop + row.offsetHeight <= top) break;
    }
    this.drawn = { top, viewport: this.root.clientHeight, width: this.root.clientWidth, marks: marks.reverse(), floor: this.floor };
  }

  /**
   * How far the text on screen moved inside the content since it was last drawn.
   * Growth between rows on screen is left for the glide. Rows folding away between
   * them keep the newest row still, because that is what the reader is following.
   */
  private tailShift(marks: TailMark[]): number | null {
    const moved: number[] = [];
    for (const { row, block, top } of marks) {
      let node: HTMLElement | undefined = row;
      if (!row.isConnected) {
        node = block < 0 ? undefined
          : this.rows().filter(next => next.matches('.msg.assistant[data-history-index]') && next.offsetHeight > 0).at(-1);
      }
      if (node && block >= 0) node = replyBlocks(node)[block] as HTMLElement | undefined;
      if (node?.offsetHeight) moved.push(contentTop(node, this.root) - top);
    }
    if (!moved.length) return null;
    const first = moved[0];
    const newest = moved.at(-1)!;
    return first - newest > FOLD_MIN_PX ? newest : first;
  }

  /** The end of the real content, without any held space. */
  private end(): number {
    return Math.max(0, this.root.scrollHeight - this.hold - this.root.clientHeight);
  }

  private setHold(px: number): void {
    const next = Math.max(0, Math.round(px));
    if (next === this.hold) return;
    if (!this.hold) this.holdBase = parseFloat(this.root.ownerDocument.defaultView!.getComputedStyle(this.root).paddingBottom) || 0;
    this.hold = next;
    this.root.style.paddingBottom = next ? `${this.holdBase + next}px` : '';
    this.paintFloor();
  }

  private releaseHold(): void {
    clearTimeout(this.holdTimer);
    this.holdTimer = undefined;
    this.holdUntil = 0;
    this.setHold(0);
  }

  private stopGlide(): void {
    if (this.glide) this.root.ownerDocument.defaultView?.cancelAnimationFrame(this.glide.frame);
    this.glide = null;
  }

  /** Put the view back where it was last drawn, corrected for anything that moved above the tail. */
  private settleTail(): number | null {
    this.syncTurn();
    const drawn = this.drawn;
    if (!drawn || drawn.width !== this.root.clientWidth || !drawn.viewport) return null;
    const shift = this.tailShift(drawn.marks);
    if (shift === null) return null;
    const viewport = this.root.clientHeight;
    const end = this.end();
    // A panel opening or closing lands at once.
    if (Math.abs(viewport - drawn.viewport) > viewport * 0.25) return null;
    // A taller composer pushes the text up in the same paint, so it never covers the last line.
    // The space a shorter one frees glides in instead of dropping the text.
    let top = Math.max(0, drawn.top + shift + Math.max(0, drawn.viewport - viewport));
    // While the turn's message rests at the top, it stays there: rows folding below it bring no history
    // into view, and a taller composer only takes empty space.
    if (this.arriving !== 'moving' && this.floor !== null && drawn.floor !== null
      && Math.abs(drawn.top - drawn.floor) <= END_TOLERANCE_PX) {
      top = Math.min(Math.max(top, this.floor), end);
    }
    if (this.arriving === 'moving') top = Math.max(top, end - viewport);
    else {
      if (end - top > viewport) return null;
      top = Math.max(top, end - viewport * GLIDE_MAX_VIEWPORTS);
    }
    const lost = top - end;
    if (lost <= END_TOLERANCE_PX) this.releaseHold();
    else if (lost > HOLD_MAX_PX) { this.releaseHold(); top = end; }
    else {
      if (!this.hold) {
        const live = Boolean(this.root.querySelector('.msg[data-stream-phase], .chat-work--live'));
        this.holdUntil = live ? performance.now() + HOLD_LIVE_MS : 0;
      }
      this.setHold(lost);
    }
    return top;
  }

  private startGlide(): void {
    const view = this.root.ownerDocument.defaultView!;
    if (this.glide) return;
    const glide = this.glide = { frame: 0, last: performance.now(), velocity: 0 };
    const step = () => {
      if (this.glide !== glide) return;
      if (!this.isPinned() || !this.root.isConnected) { this.stopGlide(); return; }
      if (!this.canGlide()) { this.stopGlide(); this.follow(); return; }
      const now = performance.now();
      const dt = Math.min(0.05, Math.max(0.001, (now - glide.last) / 1000));
      glide.last = now;
      const from = this.settleTail();
      if (from === null) { this.stopGlide(); this.follow(); return; }
      // Critically damped spring: no kick at the start, no overshoot at the end.
      const omega = 2 / (this.arriving === 'moving' ? TURN_SMOOTH_S : GLIDE_SMOOTH_S);
      const x = omega * dt;
      const decay = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
      const end = this.end();
      const offset = from - end;
      const pull = (glide.velocity + omega * offset) * dt;
      glide.velocity = (glide.velocity - omega * pull) * decay;
      let top = end + (offset + pull) * decay;
      const holding = this.hold > 0 && now < this.holdUntil;
      if (holding) { top = from; glide.velocity = 0; }
      const done = !holding && (Math.abs(top - end) < 0.5 || (offset < 0) !== (top - end < 0));
      if (done) top = end;
      if (this.hold) this.setHold(Math.max(0, top - end));
      this.draw(top);
      if (done) { this.settleTurn(); this.releaseHold(); this.stopGlide(); return; }
      if (holding) {
        // Nothing moves until new text arrives or the space is given back.
        this.stopGlide();
        clearTimeout(this.holdTimer);
        this.holdTimer = setTimeout(() => { if (this.isPinned()) this.startGlide(); }, this.holdUntil - now + 1);
        return;
      }
      glide.frame = view.requestAnimationFrame(step);
    };
    glide.frame = view.requestAnimationFrame(step);
  }

  private settleTurn(): void {
    if (this.arriving === 'moving') this.arriving = null;
  }

  private draw(top: number): void {
    if (Math.abs(this.root.scrollTop - top) >= 0.5) this.writeTo(top);
    else this.record();
    this.rememberTail(top);
  }

  /** Land on the end at once and take that as the drawn position. */
  private jumpToEnd(): void {
    this.settleTurn();
    this.stopGlide();
    this.releaseHold();
    this.writeTo(this.root.scrollHeight);
    if (this.smooth) this.rememberTail(this.root.scrollTop);
  }

  /** The reader came back to the end; any text still below glides in. */
  private repin(): void {
    this.pinned = true;
    if (this.smooth) this.rememberTail(this.root.scrollTop);
    this.follow();
  }

  /** The reader is away from the tail, so nothing about it is on screen to keep still. */
  private forgetTail(): void {
    this.settleTurn();
    this.stopGlide();
    this.drawn = null;
    if (this.hold && this.root.scrollTop <= this.end()) this.releaseHold();
  }

  private canGlide(): boolean {
    return this.smooth && this.root.clientHeight > 0 && chatMotionAllowed(this.root);
  }

  /** Follow with motion. False when this change has to land at once. */
  private glideToEnd(): boolean {
    if (!this.canGlide()) return false;
    const top = this.settleTail();
    if (top === null) return false;
    this.draw(top);
    if (Math.abs(this.end() - top) > END_TOLERANCE_PX) this.startGlide();
    return true;
  }

  /** Explicit instant operations avoid CSS smooth-scroll overrides and delayed release flags. */
  private writeTo(top: number): void {
    this.root.scrollTo({ top, behavior: 'instant' });
    this.record();
  }

  private shiftBy(delta: number): void {
    if (Math.abs(delta) > 0.01) this.root.scrollBy({ top: delta, behavior: 'instant' });
    if (this.downTarget !== null) this.downTarget += delta;
    this.record();
  }

  pin(): void {
    this.pinned = true;
    this.intent = this.lastDirection = this.downTarget = null;
    this.position = this.readPosition();
    this.notify();
  }

  /** Land on the end. With `ease` the last stretch glides, for a jump the reader asked for. */
  toBottom(ease = false): void {
    this.syncTurn();
    this.pinned = true;
    this.displaced = false;
    this.intent = this.lastDirection === 'up' && !this.atEnd() ? 'jump' : null;
    this.lastDirection = this.downTarget = null;
    if (ease && this.canGlide()) {
      const top = Math.max(this.root.scrollTop, this.end() - this.root.clientHeight * GLIDE_MAX_VIEWPORTS);
      this.draw(top);
      this.startGlide();
    } else this.jumpToEnd();
    this.notify();
  }

  follow(): void {
    this.restoreDisplaced();
    this.pinned ??= true;
    this.syncTurn();
    if (this.pinned && !this.glideToEnd()) {
      this.settleTurn();
      this.stopGlide();
      this.releaseHold();
      // Record the position even without a write. A shrinking transcript clamps us
      // to its end, and against an older position the clamp's scroll event would
      // look like a scroll-up once the content returns.
      const now = this.position = this.readPosition();
      if (now.height - now.viewport - now.top > END_TOLERANCE_PX) this.writeTo(now.height);
      if (this.smooth) this.rememberTail(this.root.scrollTop);
    }
    this.notify();
  }

  /** Back from another app: the browser may have dropped the offset while this was hidden. */
  resume(): void {
    if (!this.isPinned() && this.root.scrollTop === 0 && this.position.top > 0) this.displaced = true;
    // Whatever arrived meanwhile was not watched, so land on it instead of gliding.
    this.drawn = null;
    this.follow();
  }

  capture(): TranscriptScrollAnchor {
    const distanceFromBottom = transcriptBottomDistance(this.root);
    // Once follow is established, a gap can just mean the transcript grew
    // before the scheduled follow frame. Don't turn it into a scroll-up.
    const pinned = this.pinned ?? (distanceFromBottom <= CHAT_PIN_THRESHOLD_PX);
    return { pinned, distanceFromBottom };
  }

  restore(anchor: TranscriptScrollAnchor): void {
    if (anchor.pinned) { this.toBottom(); return; }
    this.pinned = anchor.pinned;
    this.stopGlide();
    this.releaseHold();
    this.drawn = null;
    this.displaced = false;
    this.intent = this.lastDirection = this.downTarget = null;
    this.syncTurn();
    const max = Math.max(0, this.root.scrollHeight - this.root.clientHeight);
    this.writeTo(Math.max(0, max - anchor.distanceFromBottom));
    this.notify();
  }

  /** An explicit search or restored reading position must survive later page measurements. */
  reveal(row: HTMLElement, offset?: number): void {
    const viewport = this.root.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    const scale = this.root.offsetHeight ? viewport.height / this.root.offsetHeight : 1;
    const target = offset ?? Math.max(0, (viewport.height - rect.height) / 2);
    this.pinned = this.displaced = false;
    this.forgetTail();
    this.intent = this.lastDirection = this.downTarget = null;
    this.shiftBy((rect.top - viewport.top - target) / (scale || 1));
    this.notify();
  }

  /** Apply a prepend/disclosure change and its scroll policy as one synchronous operation. */
  preserve(mount: HTMLElement, mutate: () => void): void {
    if (this.isPinned()) {
      mutate();
      if (!this.glideToEnd()) this.jumpToEnd();
      this.notify();
      return;
    }
    this.restoreDisplaced();
    const height = this.root.scrollHeight;
    const viewport = this.root.getBoundingClientRect();
    const scale = this.root.offsetHeight > 0 ? viewport.height / this.root.offsetHeight : 1;
    const before = new Set(mount.querySelectorAll<HTMLElement>(MESSAGE_ROWS));
    const visible = (node: Element) => {
      const rect = node.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom;
    };
    // Any row on screen can disappear in the change (steps fold away when a turn ends),
    // so measure them all and keep the first survivor still. Work buttons are not
    // anchors: grouping can move them to an older tool row.
    const anchors = Array.from(before).filter(visible).map(row => {
      // The finished reply replaces the live row. Match it by the block being read.
      const blocks = row.dataset.streamPhase ? replyBlocks(row) : [];
      const block = blocks.findIndex(visible);
      return { row, top: row.getBoundingClientRect().top, block, blockTop: blocks[block]?.getBoundingClientRect().top };
    });
    mutate();
    this.syncTurn();
    let delta = this.root.scrollHeight - height;
    for (const { row, top, block, blockTop } of anchors) {
      let node: Element | undefined = row;
      let from = top;
      if (!row.isConnected) {
        const saved = blockTop === undefined ? undefined
          : Array.from(mount.querySelectorAll<HTMLElement>(MESSAGE_ROWS)).filter(next => !before.has(next) && next.matches('.assistant')).at(-1);
        node = saved && replyBlocks(saved)[block];
        from = blockTop ?? top;
      }
      const rect = node?.getBoundingClientRect();
      if (!rect?.height) continue;
      delta = (rect.top - from) / (scale || 1);
      break;
    }
    this.shiftBy(delta);
    this.notify();
  }
}
