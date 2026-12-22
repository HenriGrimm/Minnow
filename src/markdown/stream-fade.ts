import { chatMotionAllowed } from '../ui/chat-motion';

/**
 * Text arriving in a streamed reply fades in. The words are painted through CSS
 * custom highlights, so nothing is added to the rendered Markdown and no line moves.
 * Without highlight support the text simply appears.
 */
const FADE_MS = 280;
/** One `::highlight(mn-fresh-N)` rule per level in chat-thread.css, faintest first. */
const LEVELS = 7;
/** A first paint longer than this is a reply being reopened, not new words. */
const REOPENED_CHARS = 400;
/** Blocks with a surface of their own, which highlighted text alone would not fade. */
const SURFACE_BLOCKS = /^(?:PRE|DIV|TABLE|HR|FIGURE)$/;

interface FreshText { start: number; at: number }
interface FadeState { length: number; blocks: number; chunks: FreshText[]; surfaces: Map<number, number>; painted: string }

const states = new WeakMap<HTMLElement, FadeState>();
const active = new Set<HTMLElement>();
let frame: number | null = null;
/** Elements that already carry their own text colour for the highlight rules to mix from. */
const inked = new WeakSet<Element>();
/** Markdown elements that take the reply's own colour, so they need no lookup. */
const PLAIN_TEXT = /^(?:P|LI|UL|OL|STRONG|EM|B|I|DEL|TD|TH|H[1-6])$/;

/** `currentColor` is black inside a highlight's color-mix(), so hand each element's colour over as `--mn-ink`. */
function ink(bubble: HTMLElement, ranges: Range[][]): void {
  const fresh = new Map<HTMLElement, string>();
  for (const el of [bubble, ...ranges.flat().map(range => range.startContainer.parentElement)]) {
    if (!el || inked.has(el) || (el !== bubble && PLAIN_TEXT.test(el.tagName))) continue;
    inked.add(el);
    fresh.set(el, el.ownerDocument.defaultView!.getComputedStyle(el).color);
  }
  for (const [el, color] of fresh) el.style.setProperty('--mn-ink', color);
}

function highlightsFor(bubble: HTMLElement): HighlightRegistry | null {
  const view = bubble.ownerDocument.defaultView as (Window & typeof globalThis) | null;
  return view && 'Highlight' in view ? view.CSS?.highlights ?? null : null;
}

/** Call after each streamed paint of `bubble`; whatever it added since the last call fades in. */
export function fadeStreamedText(bubble: HTMLElement): void {
  // The renderer ends a block with a newline that later words push along.
  const length = bubble.textContent?.trimEnd().length ?? 0;
  const blocks = bubble.childElementCount;
  const known = states.get(bubble);
  const state = known ?? { length: 0, blocks: 0, chunks: [], surfaces: new Map(), painted: '' };
  states.set(bubble, state);
  const now = performance.now();
  const from = state.length;
  const firstBlock = state.blocks;
  state.length = length;
  state.blocks = blocks;
  if (!highlightsFor(bubble) || !chatMotionAllowed(bubble) || (!known && length > REOPENED_CHARS)) return;

  // Closing a `**` or a link shortens the text, so a chunk can start past its end.
  state.chunks = state.chunks.filter(chunk => now - chunk.at < FADE_MS && chunk.start < length);
  if (length > from) state.chunks.push({ start: from, at: now });
  fadeSurfaces(bubble, state, firstBlock, now);
  state.painted = '';
  active.add(bubble);
  paint(now);
}

/** The last block is rebuilt on every paint, so its fade carries on from where it was. */
function fadeSurfaces(bubble: HTMLElement, state: FadeState, firstBlock: number, now: number): void {
  for (let i = firstBlock; i < bubble.childElementCount; i++) state.surfaces.set(i, now);
  for (const [index, at] of state.surfaces) {
    const block = bubble.children[index];
    if (!block || now - at >= FADE_MS) { state.surfaces.delete(index); continue; }
    if (!SURFACE_BLOCKS.test(block.tagName) || block.getAnimations().length) continue;
    block.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, easing: 'ease-out' }).currentTime = now - at;
  }
}

/** Ranges for the fresh tail, found by walking back from the end so a long reply costs nothing extra. */
function freshRanges(bubble: HTMLElement, state: FadeState, now: number): Range[][] {
  const levels: Range[][] = Array.from({ length: LEVELS }, () => []);
  const doc = bubble.ownerDocument;
  const walker = doc.createTreeWalker(bubble, 4 /* NodeFilter.SHOW_TEXT */);
  let last: Node = bubble;
  while (last.lastChild) last = last.lastChild;
  walker.currentNode = last;
  let node = last.nodeType === 3 ? last : walker.previousNode();
  let end = bubble.textContent?.length ?? 0;
  let i = state.chunks.length - 1;
  while (node && i >= 0) {
    const text = node as Text;
    const start = end - text.length;
    for (let upTo = end; i >= 0 && upTo > start;) {
      const chunk = state.chunks[i];
      const begin = Math.max(start, chunk.start);
      const level = Math.floor((now - chunk.at) / FADE_MS * LEVELS);
      if (begin < upTo && level < LEVELS) {
        const range = doc.createRange();
        range.setStart(text, begin - start);
        range.setEnd(text, upTo - start);
        levels[level].push(range);
      }
      upTo = Math.min(upTo, begin);
      if (chunk.start < start) break;
      i--;
    }
    end = start;
    node = walker.previousNode();
  }
  return levels;
}

function paint(now: number): void {
  let changed = false;
  for (const bubble of active) {
    const state = states.get(bubble)!;
    state.chunks = state.chunks.filter(chunk => now - chunk.at < FADE_MS);
    const painted = state.chunks.map(chunk => `${chunk.start}:${Math.floor((now - chunk.at) / FADE_MS * LEVELS)}`).join();
    if (painted !== state.painted || !painted) changed = true;
    state.painted = painted;
    if (!bubble.isConnected) { state.chunks = []; changed = true; }
  }
  const view = active.values().next().value?.ownerDocument.defaultView as (Window & typeof globalThis) | undefined;
  if (!view) return;
  if (changed) {
    const levels: Range[][] = Array.from({ length: LEVELS }, () => []);
    for (const bubble of active) {
      const state = states.get(bubble)!;
      if (!state.chunks.length) { active.delete(bubble); continue; }
      const fresh = freshRanges(bubble, state, now);
      ink(bubble, fresh);
      fresh.forEach((ranges, level) => levels[level].push(...ranges));
    }
    levels.forEach((ranges, level) => {
      const name = `mn-fresh-${level}`;
      if (ranges.length) view.CSS.highlights.set(name, new view.Highlight(...ranges));
      else view.CSS.highlights.delete(name);
    });
  }
  if (active.size && frame === null) {
    frame = view.requestAnimationFrame(() => { frame = null; paint(performance.now()); });
  }
}
