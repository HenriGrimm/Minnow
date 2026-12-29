/**
 * Assistant markdown rendering: marked → DOMPurify → highlight.js.
 *
 * Streaming reuses prefix DOM: only dirty trailing tokens are parsed, sanitized,
 * highlighted and decorated. Lexing still examines the full Markdown string.
 * Non-streaming callers keep a one-shot
 * marked.parse + innerHTML fast path.
 */

import DOMPurify from 'dompurify';
import { Marked, Renderer, type Token } from 'marked';
import { withSessionToken } from '../api/session-token';
import { createShotGrid } from '../ui/chat-screenshots';
import { chatScreenshot } from './lead-images';
import { highlightCodeElement } from './highlighter';
import { applyMarkdownHeadingIds, decorateRenderedMarkdown, hardenMarkdownAnchors, initMarkdownLinkRouting, markdownWorkspaceFor, normalizeMarkedFileHref } from './links';
import { fadeStreamedText } from './stream-fade';
import { wrapMarkdownTables } from './tables';
import { ASSISTANT_RENDER_DEBOUNCE_MS } from '../constants';
import {
  assistantRenderDebounceTimer,
  setAssistantRenderDebounceTimer,
} from '../app-state';
import { announceStreamingProse } from '../ui/a11y/stream-announcer';
import { scrollBottom } from '../ui/input';

// ── State ────────────────────────────────────────────────────────────────────

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    code(token) {
      // Marked appends a newline even to a single command. Preserve only source newlines.
      const html = Renderer.prototype.code.call(this, token);
      return token.text.endsWith('\n') ? html : html.replace('\n</code>', '</code>');
    },
    link(token) {
      const href = normalizeMarkedFileHref(token.href);
      return href === token.href ? false : Renderer.prototype.link.call(this, { ...token, href });
    },
  },
});

/** Per-bubble incremental render state (WeakMap so detached bubbles GC cleanly). */
interface RenderState {
  /** FNV-1a of each committed token's `raw` — hashes, not raw, to avoid O(n) memory. */
  signatures: number[];
  /** DOM nodes produced per token (space tokens may yield zero nodes). */
  nodes: Node[][];
  /** Heading slugs per token, so replacing a suffix can roll back only its counts. */
  headingBases: string[][];
  headingCounts: Map<string, number>;
  /** Trailing flush for the remaining throttle window (not reset on every chunk). */
  timer: ReturnType<typeof setTimeout> | null;
  /** Guarantees a paint during continuous fast streams (mirrors file-tree max-delay). */
  maxWaitTimer: ReturnType<typeof setTimeout> | null;
  /** Latest markdown/cursor to paint on the next flush. */
  pendingMarkdown: string | null;
  pendingCursor: HTMLElement | null;
  /** Wall time of the last scheduled paint (`0` = never painted via scheduler). */
  lastRenderedAt: number;
  renderCostMs: number;
  pendingOptions?: AssistantBubbleRenderOptions;
}

const renderStateByBubble = new WeakMap<HTMLElement, RenderState>();
/** Strong refs for bubbles with an active debounce timer (cancel-all needs iteration). */
const bubblesWithActiveTimer = new Set<HTMLElement>();

/**
 * Live streaming caret class. CSS matches this token only so model HTML with a
 * generic `cursor` class cannot keep blinking after the reply settles.
 */
export const STREAMING_CARET_CLASS = 'cursor--prose';
export const STREAMING_CARET_SELECTOR = '.cursor--prose';

/** Drop leftover streaming carets under `root`, optionally keeping one live node. */
export function removeStreamingCarets(root: ParentNode, keep?: HTMLElement | null): void {
  for (const el of [...root.querySelectorAll(STREAMING_CARET_SELECTOR)]) {
    if (keep && el === keep) continue;
    el.remove();
  }
}

function clearPendingPaint(state: RenderState): void {
  state.pendingMarkdown = null;
  state.pendingCursor = null;
  state.pendingOptions = undefined;
}

function getRenderState(bubble: HTMLElement): RenderState {
  let state = renderStateByBubble.get(bubble);
  if (!state) {
    state = {
      signatures: [],
      nodes: [],
      headingBases: [],
      headingCounts: new Map(),
      timer: null,
      maxWaitTimer: null,
      pendingMarkdown: null,
      pendingCursor: null,
      lastRenderedAt: 0,
      renderCostMs: 0,
    };
    renderStateByBubble.set(bubble, state);
  }
  return state;
}

/** FNV-1a 32-bit — cheap stable hash of token.raw for dirty detection. */
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function clearBubbleTimers(bubble: HTMLElement, state: RenderState): void {
  if (state.timer != null) {
    if (assistantRenderDebounceTimer === state.timer) {
      setAssistantRenderDebounceTimer(null);
    }
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (state.maxWaitTimer != null) {
    clearTimeout(state.maxWaitTimer);
    state.maxWaitTimer = null;
  }
  bubblesWithActiveTimer.delete(bubble);
}

/**
 * Cancel debounced streaming renders.
 * Pass a bubble to cancel only that bubble; omit to cancel every active timer
 * (existing chat.ts / loop.ts call sites).
 */
export function cancelAssistantBubbleRenderDebounce(bubble?: HTMLElement): void {
  if (bubble) {
    const state = renderStateByBubble.get(bubble);
    if (state) {
      clearBubbleTimers(bubble, state);
      clearPendingPaint(state);
    }
    return;
  }
  if (assistantRenderDebounceTimer != null) {
    clearTimeout(assistantRenderDebounceTimer);
    setAssistantRenderDebounceTimer(null);
  }
  for (const b of [...bubblesWithActiveTimer]) {
    const state = renderStateByBubble.get(b);
    if (state) {
      clearBubbleTimers(b, state);
      clearPendingPaint(state);
    }
  }
}

/** Stop pending paints and strip every streaming caret from a finished bubble. */
export function finishStreamingBubbleRender(
  bubble: HTMLElement,
  cursor?: HTMLElement | null,
): void {
  cancelAssistantBubbleRenderDebounce(bubble);
  cursor?.remove();
  removeStreamingCarets(bubble);
  const wrap = bubble.parentElement;
  if (wrap) removeStreamingCarets(wrap);
}

export interface AssistantBubbleOptions {
  streaming?: boolean;
  streamCursor?: HTMLElement | null;
  modeId?: string;
}

function codeCopyButton(code: HTMLElement): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'md-code-copy';
  const icon = document.createElement('i');
  icon.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.setAttribute('aria-live', 'polite');
  button.append(icon, label);

  function show(message: 'Copy' | 'Copied' | 'Copy failed'): void {
    label.textContent = message;
    const glyph = message === 'Copied' ? 'check' : message === 'Copy failed' ? 'cross-small' : 'copy';
    icon.className = 'fi fi-rr-' + glyph;
    button.classList.toggle('is-copied', message === 'Copied');
    button.classList.toggle('is-failed', message === 'Copy failed');
  }

  show('Copy');
  let reset: number | undefined;
  button.addEventListener('click', async (event) => {
    event.stopPropagation();
    if (button.getAttribute('aria-busy') === 'true') return;
    window.clearTimeout(reset);
    button.setAttribute('aria-busy', 'true');
    show('Copy');
    try {
      await window.navigator.clipboard.writeText(code.textContent ?? '');
      show('Copied');
    } catch {
      show('Copy failed');
    } finally {
      button.removeAttribute('aria-busy');
      reset = window.setTimeout(() => show('Copy'), 2000);
    }
  });
  return button;
}

/** Keep the pre itself stable for the incremental renderer's token bookkeeping. */
function decorateCodeBlocks(root: ParentNode, bubble: HTMLElement): void {
  const chat = bubble.classList.contains('msg-bubble');
  root.querySelectorAll('pre').forEach((pre) => {
    const code = pre.querySelector('code');
    if (!code) return;
    const m = /\blanguage-([\w-]+)\b/.exec(code.className || '');
    if (m) pre.setAttribute('data-lang', m[1]);
    else pre.removeAttribute('data-lang');
    if (chat && code.parentElement === pre) {
      pre.classList.add('md-code-block');
      code.tabIndex = 0;
      pre.prepend(codeCopyButton(code));
    }
  });
}

/** Highlight code blocks under root; optionally skip the last unfinished fence. */
function highlightCodeBlocks(
  root: ParentNode,
  options: { skipUnterminatedFinalFence?: boolean; finalToken?: Token | null } = {},
): void {
  const { skipUnterminatedFinalFence = false, finalToken = null } = options;
  const skipFinal =
    skipUnterminatedFinalFence &&
    finalToken != null &&
    finalToken.type === 'code' &&
    !/```\s*$/.test(finalToken.raw ?? '');

  const blocks = root.querySelectorAll('pre code');
  blocks.forEach((block, index) => {
    if (skipFinal && index === blocks.length - 1) return;
    if (!block.classList.contains('hljs')) {
      void highlightCodeElement(block as HTMLElement);
    }
  });
}

/** Reset incremental bookkeeping after a destructive full replace. */
function resetIncrementalState(bubble: HTMLElement): void {
  const state = getRenderState(bubble);
  state.signatures = [];
  state.nodes = [];
  state.headingBases = [];
  state.headingCounts.clear();
}

// ── Incremental ──────────────────────────────────────────────────────────────

/** Authenticate screenshot and watched image previews on detached DOM, never source Markdown. */
function authenticateScreenshotImages(root: ParentNode, bubble: HTMLElement): void {
  const row = bubble.closest('.msg.assistant');
  const origin = window.location.origin;
  if (!/^https?:\/\//i.test(origin)) return;
  root.querySelectorAll<HTMLImageElement>('img[src]').forEach((image) => {
    try {
      const src = image.getAttribute('src') ?? '';
      if (src.startsWith('lead-images/') || (row && !/^(?:[a-z][\w+.-]*:|\/)/i.test(src) &&
          /\.(?:png|jpe?g|webp|gif|avif)$/i.test(src))) {
        const shot = chatScreenshot(src, image.alt, row ? markdownWorkspaceFor(row) : undefined);
        const host = image.closest('a') ?? image;
        host.replaceWith(shot ? createShotGrid([shot], 'chat-turn-shots__grid')
          : document.createTextNode(image.alt || 'Image unavailable'));
        return;
      }
      const url = new URL(src, `${origin}/`);
      if (url.origin !== origin || url.username || url.password ||
          !/^\/api\/browser\/screenshot\/[a-zA-Z0-9_-]+(?:\.png)?$/.test(url.pathname)) return;
      // Rebuild from the path so old credentials/queries cannot override this view's scope.
      image.setAttribute('src', withSessionToken(url.pathname));
      image.setAttribute('referrerpolicy', 'no-referrer');
    } catch {
      // Malformed and non-HTTP sources remain as sanitized by DOMPurify.
    }
  });
}

/** One-shot full render (non-streaming / final flush). */
function renderFull(
  bubble: HTMLElement,
  raw: string,
  streaming: boolean,
  streamCursor: HTMLElement | null,
): void {
  let html: string;
  try {
    html = marked.parse(raw) as string;
  } catch {
    bubble.textContent = raw;
    if (streaming && streamCursor) bubble.appendChild(streamCursor);
    resetIncrementalState(bubble);
    return;
  }

  const clean = DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
  const template = document.createElement('template');
  template.innerHTML = clean;
  authenticateScreenshotImages(template.content, bubble);
  wrapMarkdownTables(template.content);
  bubble.replaceChildren(template.content);
  decorateCodeBlocks(bubble, bubble);
  highlightCodeBlocks(bubble);
  decorateRenderedMarkdown(bubble);

  if (streaming && streamCursor) {
    removeStreamingCarets(bubble);
    placeStreamCursor(bubble, streamCursor);
  } else {
    removeStreamingCarets(bubble);
  }
  resetIncrementalState(bubble);
}

/**
 * Incremental streaming render: lex whole string, reuse unchanged prefix DOM,
 * re-parse only from the first dirty token (always including the growing last block).
 */
function renderIncremental(
  bubble: HTMLElement,
  raw: string,
  streamCursor: HTMLElement | null,
): void {
  const state = getRenderState(bubble);

  let tokens: Token[];
  try {
    tokens = marked.lexer(raw) as Token[];
  } catch {
    renderFull(bubble, raw, true, streamCursor);
    return;
  }

  let dirtyFrom = 0;
  const limit = Math.min(tokens.length, state.signatures.length);
  while (dirtyFrom < limit) {
    if (fnv1a32(tokens[dirtyFrom]!.raw ?? '') !== state.signatures[dirtyFrom]) break;
    dirtyFrom += 1;
  }
  if (tokens.length === 0) {
    dirtyFrom = 0;
  } else {
    dirtyFrom = Math.min(dirtyFrom, tokens.length - 1);
  }

  for (let i = dirtyFrom; i < state.nodes.length; i++) {
    for (const base of state.headingBases[i] ?? []) {
      const count = (state.headingCounts.get(base) ?? 1) - 1;
      if (count === 0) state.headingCounts.delete(base);
      else state.headingCounts.set(base, count);
    }
    for (const node of state.nodes[i] ?? []) {
      node.parentNode?.removeChild(node);
    }
  }
  state.nodes.length = dirtyFrom;
  state.signatures.length = dirtyFrom;
  state.headingBases.length = dirtyFrom;

  if (streamCursor?.parentNode) streamCursor.remove();
  removeStreamingCarets(bubble);

  const fragment = document.createDocumentFragment();
  const newNodeGroups: Node[][] = [];

  for (let i = dirtyFrom; i < tokens.length; i++) {
    const token = tokens[i]!;
    let html: string;
    try {
      html = marked.parser([token]) as string;
    } catch {
      html = '';
    }
    const wrapped = html.trim() ? `<div data-mn-md-wrap>${html}</div>` : '';
    const cleanWrapped = DOMPurify.sanitize(wrapped, { USE_PROFILES: { html: true } });
    const template = document.createElement('template');
    template.innerHTML = cleanWrapped;
    const wrapEl = template.content.querySelector('[data-mn-md-wrap]');
    const sourceRoot: ParentNode = wrapEl ?? template.content;
    authenticateScreenshotImages(sourceRoot, bubble);
    wrapMarkdownTables(sourceRoot);
    state.headingBases.push(applyMarkdownHeadingIds(sourceRoot, state.headingCounts));
    hardenMarkdownAnchors(sourceRoot);
    const children = Array.from(sourceRoot.childNodes).filter((n) => {
      if (n.nodeType === 1) return true;
      if (n.nodeType === 3) return (n.textContent ?? '').length > 0;
      return false;
    });
    for (const child of children) {
      fragment.appendChild(child);
    }
    newNodeGroups.push(children);
    state.signatures.push(fnv1a32(token.raw ?? ''));
  }

  decorateCodeBlocks(fragment, bubble);
  highlightCodeBlocks(fragment, {
    skipUnterminatedFinalFence: true,
    finalToken: tokens[tokens.length - 1] ?? null,
  });

  bubble.appendChild(fragment);
  for (const group of newNodeGroups) {
    state.nodes.push(group);
  }

  initMarkdownLinkRouting();

  if (streamCursor) placeStreamCursor(bubble, streamCursor);
}

const TEXT_BLOCK_TAGS = /^(?:P|LI|UL|OL|BLOCKQUOTE|H[1-6])$/;

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

function lastContentChild(parent: Element): ChildNode | null {
  let node = parent.lastChild;
  while (node && node.nodeType === TEXT_NODE && !node.textContent?.trim()) node = node.previousSibling;
  return node;
}

/**
 * End the caret on the last line of text. After a block it would take a line of
 * its own, and the reply would lose that line the moment it settles.
 */
function placeStreamCursor(bubble: HTMLElement, cursor: HTMLElement): void {
  let host: Element = bubble;
  for (let last = lastContentChild(host); last?.nodeType === ELEMENT_NODE && TEXT_BLOCK_TAGS.test((last as Element).tagName);
    last = lastContentChild(host)) {
    host = last as Element;
  }
  (/^(?:P|LI|H[1-6])$/.test(host.tagName) ? host : bubble).appendChild(cursor);
}

// ── Source blocks ────────────────────────────────────────────────────────────

/** One top-level markdown block and the `[start, end)` source range it came from. */
export interface MarkdownSourceBlock {
  type: string;
  start: number;
  end: number;
}

/** Block types that render nothing visible, so there is nothing to click on. */
const INVISIBLE_BLOCK_TYPES = new Set(['space', 'def']);

/**
 * Full render where every element is tagged `data-md-block="<index>"` with the
 * source range of the top-level token that produced it. Ranges come from the
 * real source, not the lexer, so splicing an edited block back is lossless.
 */
export function renderMarkdownSourceBlocks(
  bubble: HTMLElement,
  raw: string,
): MarkdownSourceBlock[] {
  bubble.classList.add('msg-bubble--md');

  let tokens: Token[] & { links?: unknown };
  try {
    tokens = marked.lexer(raw) as Token[] & { links?: unknown };
  } catch {
    renderFull(bubble, raw, false, null);
    return [];
  }

  const blocks: MarkdownSourceBlock[] = [];
  const fragment = document.createDocumentFragment();
  let cursor = 0;
  for (const token of tokens) {
    const tokenRaw = token.raw ?? '';
    const at = tokenRaw ? raw.indexOf(tokenRaw, cursor) : -1;
    // The lexer rewrote this text (it should not after EOL normalization) — render, never edit.
    const located = at >= 0;
    if (located) cursor = at + tokenRaw.length;
    if (INVISIBLE_BLOCK_TYPES.has(token.type)) continue;

    let html: string;
    try {
      // Reference-style links resolve against the whole document's definitions.
      html = marked.parser(Object.assign([token], { links: tokens.links }) as Token[]) as string;
    } catch {
      html = '';
    }
    if (!html.trim()) continue;
    const template = document.createElement('template');
    template.innerHTML = DOMPurify.sanitize(`<div data-mn-md-wrap>${html}</div>`, {
      USE_PROFILES: { html: true },
    });
    const sourceRoot: ParentNode = template.content.querySelector('[data-mn-md-wrap]') ?? template.content;
    authenticateScreenshotImages(sourceRoot, bubble);
    const index = located ? blocks.length : -1;
    if (located) blocks.push({ type: token.type, start: at, end: at + tokenRaw.length });
    for (const child of Array.from(sourceRoot.childNodes)) {
      if (child.nodeType === 1 && index >= 0) {
        (child as HTMLElement).dataset.mdBlock = String(index);
      }
      if (child.nodeType === 1 || (child.textContent ?? '').trim()) fragment.appendChild(child);
    }
  }

  bubble.replaceChildren(fragment);
  decorateCodeBlocks(bubble, bubble);
  highlightCodeBlocks(bubble);
  decorateRenderedMarkdown(bubble);
  resetIncrementalState(bubble);
  return blocks;
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Render assistant markdown: marked → DOMPurify → highlight.js.
 * When streaming, re-appends the live cursor after updates and uses incremental DOM.
 */
export function setAssistantBubbleContent(
  bubble: HTMLElement,
  markdown: string | null | undefined,
  options: AssistantBubbleOptions = {},
): void {
  const streaming = options.streaming === true;
  const streamCursor = options.streamCursor || null;

  bubble.classList.add('msg-bubble--md');

  const raw = markdown == null ? '' : String(markdown);

  if (!raw.trim() && streaming && streamCursor) {
    bubble.textContent = '';
    bubble.appendChild(streamCursor);
    resetIncrementalState(bubble);
    return;
  }

  if (!raw.trim() && !streaming) {
    bubble.innerHTML = '';
    removeStreamingCarets(bubble);
    resetIncrementalState(bubble);
    return;
  }

  if (streaming) {
    renderIncremental(bubble, raw, streamCursor);
    return;
  }

  renderFull(bubble, raw, false, null);
}

/** Options for a streaming markdown flush. */
export interface AssistantBubbleRenderOptions {
  /**
   * When false, skip `scrollBottom` on this flush. The chat painter (MIN-729)
   * owns stream follow-scroll so one rAF tick is not two forced layouts.
   * Debounce-timer flushes keep the default (true) so a paused stream still pins.
   */
  pinScroll?: boolean;
  /** Reasoning uses the same scheduler without announcing it as assistant prose. */
  announce?: boolean;
  /**
   * Paint now even inside the debounce window. Tool-start / tool-call flushes
   * use this so a pending full sentence is not hidden under "Calling…".
   */
  immediate?: boolean;
  /** Runs only after the pending Markdown actually reaches the DOM, including timer flushes. */
  onPaint?: () => void;
}

/** Paint the latest pending markdown for a streaming assistant bubble. */
export function flushAssistantBubbleRender(
  bubble: HTMLElement,
  opts?: AssistantBubbleRenderOptions,
): void {
  const state = renderStateByBubble.get(bubble);
  if (!state || state.pendingMarkdown == null) {
    return;
  }

  clearBubbleTimers(bubble, state);

  const { pendingMarkdown, pendingCursor, pendingOptions } = state;
  const paintOptions = opts ?? pendingOptions;
  clearPendingPaint(state);
  const started = performance.now();
  setAssistantBubbleContent(bubble, pendingMarkdown, {
    streaming: true,
    streamCursor: pendingCursor,
  });
  fadeStreamedText(bubble);
  if (paintOptions?.announce !== false) announceStreamingProse(pendingMarkdown);
  if (paintOptions?.onPaint) {
    paintOptions.onPaint();
  } else if (paintOptions?.pinScroll !== false) {
    scrollBottom();
  }
  state.renderCostMs = Math.max(performance.now() - started, state.renderCostMs * 0.8);
  state.lastRenderedAt = Date.now();
}

/**
 * Throttled markdown refresh while the assistant reply is still streaming.
 * Paints immediately on first token, then uses a short interval with an adaptive
 * cost budget. A max-wait timer guarantees paints during continuous SSE delivery.
 */
export function scheduleAssistantBubbleRender(
  bubble: HTMLElement,
  markdown: string,
  streamCursor: HTMLElement | null,
  opts?: AssistantBubbleRenderOptions,
): void {
  const state = getRenderState(bubble);
  state.pendingMarkdown = markdown;
  state.pendingCursor = streamCursor;
  state.pendingOptions = opts;

  if (opts?.immediate) {
    flushAssistantBubbleRender(bubble, opts);
    return;
  }

  const now = Date.now();
  const neverRendered = state.lastRenderedAt === 0;
  // Short replies stay fluid; expensive growing Markdown keeps at least 75% of the time free.
  const interval = Math.max(ASSISTANT_RENDER_DEBOUNCE_MS, Math.min(100, state.renderCostMs * 4));
  const throttleElapsed = now - state.lastRenderedAt >= interval;

  if (neverRendered || throttleElapsed) {
    flushAssistantBubbleRender(bubble, opts);
    return;
  }

  if (state.timer == null) {
    const remaining = interval - (now - state.lastRenderedAt);
    const timer = setTimeout(() => {
      flushAssistantBubbleRender(bubble);
    }, remaining);
    state.timer = timer;
    bubblesWithActiveTimer.add(bubble);
    setAssistantRenderDebounceTimer(timer);
  }

  if (state.maxWaitTimer == null) {
    state.maxWaitTimer = setTimeout(() => {
      flushAssistantBubbleRender(bubble);
    }, interval);
  }
}

/** Test helper — read incremental state for a bubble. */
export function getAssistantBubbleRenderStateForTests(bubble: HTMLElement): {
  signatureCount: number;
  nodeGroupCount: number;
  firstNode: Node | null;
  lastRenderedAt: number;
} {
  const state = renderStateByBubble.get(bubble);
  return {
    signatureCount: state?.signatures.length ?? 0,
    nodeGroupCount: state?.nodes.length ?? 0,
    firstNode: state?.nodes[0]?.[0] ?? null,
    lastRenderedAt: state?.lastRenderedAt ?? 0,
  };
}
