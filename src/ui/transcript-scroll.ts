/** One owner for each transcript's follow state and programmatic scroll writes. */
export const CHAT_PIN_THRESHOLD_PX = 80;
const END_TOLERANCE_PX = 1;
const TOUCH_INTENT_PX = 2;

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

  constructor(private root: HTMLElement) {
    this.position = this.readPosition();
    root.addEventListener('scroll', () => this.onScroll(), { passive: true });
    root.addEventListener('scrollend', () => {
      // The browser scrolls to the end it last drew, which can trail the text by a few lines.
      const settled = this.downTarget !== null && this.root.scrollTop >= this.downTarget - CHAT_PIN_THRESHOLD_PX;
      this.downTarget = null;
      if (this.lastDirection === 'down' && !this.isPinned() && (settled || this.atEnd())) {
        this.pinned = true;
        return this.follow();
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
      return this.follow();
    } else if (intent === 'down' || this.scrubbing || down) {
      this.pinned = this.reachedEnd();
      this.lastDirection = 'down';
      if (this.pinned) return this.follow();
    }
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

  toBottom(): void {
    this.pinned = true;
    this.displaced = false;
    this.intent = this.lastDirection === 'up' && !this.atEnd() ? 'jump' : null;
    this.lastDirection = this.downTarget = null;
    this.writeTo(this.root.scrollHeight);
    this.notify();
  }

  follow(): void {
    this.restoreDisplaced();
    this.pinned ??= true;
    if (this.pinned) {
      // Record the position even without a write. A shrinking transcript clamps us
      // to its end, and against an older position the clamp's scroll event would
      // look like a scroll-up once the content returns.
      const now = this.position = this.readPosition();
      if (now.height - now.viewport - now.top > END_TOLERANCE_PX) this.writeTo(now.height);
    }
    this.notify();
  }

  /** Back from another app: the browser may have dropped the offset while this was hidden. */
  resume(): void {
    if (!this.isPinned() && this.root.scrollTop === 0 && this.position.top > 0) this.displaced = true;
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
    this.displaced = false;
    this.intent = this.lastDirection = this.downTarget = null;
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
    this.intent = this.lastDirection = this.downTarget = null;
    this.shiftBy((rect.top - viewport.top - target) / (scale || 1));
    this.notify();
  }

  /** Apply a prepend/disclosure change and its scroll policy as one synchronous operation. */
  preserve(mount: HTMLElement, mutate: () => void): void {
    if (this.isPinned()) {
      mutate();
      this.writeTo(this.root.scrollHeight);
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
