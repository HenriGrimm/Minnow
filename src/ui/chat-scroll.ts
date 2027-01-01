import { getSharedChatHost } from './shared-chat-host-state';
import { isChatAppForeground } from './chat-mount';
import { queryCodeMapChatHost } from './code-map/chat-state';
import { CHAT_PIN_THRESHOLD_PX, getTranscriptScroller, transcriptBottomDistance, type TranscriptScrollAnchor } from './transcript-scroll';

export { CHAT_PIN_THRESHOLD_PX };
export const CHAT_JUMP_CHIP_ID = 'chatJumpLatest';
export const CHAT_APP_JUMP_CHIP_ID = 'chatAppJumpLatest';

let chatAreaEl: HTMLElement | null = null;
let jumpChipEl: HTMLButtonElement | null = null;
let chatAppJumpChipEl: HTMLButtonElement | null = null;
const DESKTOP_CHAT_TRANSCRIPT_SELECTOR = '.mn-os-chat-transcript';

let frameCachedScrollRoot: HTMLElement | null | undefined;
let frameCacheHandle = 0;
export type ChatScrollAnchor = TranscriptScrollAnchor;

/** Drop the per-frame scroll-root cache (chat switch). */
export function invalidateChatScrollRootCache(): void {
  frameCachedScrollRoot = undefined;
  if (frameCacheHandle && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameCacheHandle);
  frameCacheHandle = 0;
}

function resolveChatScrollRoot(): HTMLElement | null {
  if (getSharedChatHost()) return getSharedChatHost()!.transcript;
  const mapChatHost = queryCodeMapChatHost();
  if (mapChatHost) return mapChatHost;
  if (isChatAppForeground()) return document.getElementById('chatAppArea') ?? chatAreaEl;
  return chatAreaEl;
}

/** Scroll container for the currently presented conversation. */
export function getChatScrollRoot(): HTMLElement | null {
  if (typeof requestAnimationFrame !== 'function') return resolveChatScrollRoot();
  if (frameCachedScrollRoot !== undefined) return frameCachedScrollRoot;
  const root = resolveChatScrollRoot();
  frameCachedScrollRoot = root;
  frameCacheHandle = requestAnimationFrame(() => {
    frameCacheHandle = 0;
    frameCachedScrollRoot = undefined;
  });
  return root;
}

export function isChatAtBottom(el?: HTMLElement): boolean {
  const root = el ?? getChatScrollRoot();
  return !root || transcriptBottomDistance(root) <= CHAT_PIN_THRESHOLD_PX;
}

function updateJumpChipVisibility(): void {
  const root = getChatScrollRoot();
  if (!root) return;
  const chatApp = isChatAppForeground();
  const show = !getTranscriptScroller(root).isPinned() && root.scrollHeight > root.clientHeight;
  jumpChipEl?.classList.toggle('hidden', chatApp || !show);
  chatAppJumpChipEl?.classList.toggle('hidden', !chatApp || !show);
}

export function scrollChatIfPinned(): void {
  const root = getChatScrollRoot();
  if (root) getTranscriptScroller(root).follow();
  updateJumpChipVisibility();
}

// Stream writes and resize notifications share one read after DOM updates.
const pendingFollow = new WeakMap<HTMLElement, { frame?: number }>();
export function scheduleChatFollow(): void {
  const root = getChatScrollRoot();
  const view = root?.ownerDocument.defaultView;
  if (!root || !view || pendingFollow.has(root)) return;
  const pending: { frame?: number } = {};
  pendingFollow.set(root, pending);
  pending.frame = view.requestAnimationFrame(() => {
    if (pendingFollow.get(root) !== pending) return;
    pendingFollow.delete(root);
    if (root.isConnected && getChatScrollRoot() === root) getTranscriptScroller(root).follow();
  });
}

/** Observe row sizes as well as the fixed-height host, including late image/Markdown reflow. */
export function observeChatScrollLayout(mount: HTMLElement): () => void {
  const view = mount.ownerDocument.defaultView;
  if (!view?.ResizeObserver) return () => {};
  const root = getChatScrollRoot();
  if (root) getTranscriptScroller(root).setSmoothFollow(true);
  const resize = new view.ResizeObserver(() => {
    if (!mount.isConnected) return;
    const activeRoot = getChatScrollRoot();
    if (!activeRoot || (activeRoot !== mount && !activeRoot.contains(mount))) return;
    // ResizeObserver runs after layout. Follow before paint to avoid a visible jump.
    // A growing composer can shrink the viewport after the animation callbacks
    // have run. Consume any queued follow here so the tail is visible this paint.
    const pending = pendingFollow.get(activeRoot);
    if (pending?.frame !== undefined) view.cancelAnimationFrame(pending.frame);
    pendingFollow.delete(activeRoot);
    scrollChatIfPinned();
  });
  resize.observe(mount);
  if (root && root !== mount) resize.observe(root);
  for (const child of mount.children) resize.observe(child);
  const children = new view.MutationObserver(records => {
    for (const record of records) {
      for (const node of record.removedNodes) if (node instanceof view.Element) resize.unobserve(node);
    }
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof view.Element && node.parentElement === mount) resize.observe(node);
      }
    }
    // With room below the turn, a row leaving above it is not corrected by the browser, and no size changes.
    if (root?.hasAttribute('data-turn-floor') && getChatScrollRoot() === root
      && records.some(record => record.removedNodes.length)) scrollChatIfPinned();
  });
  children.observe(mount, { childList: true });
  // Returning from another app can leave every size unchanged, so nothing above fires.
  const shown = root && view.IntersectionObserver ? new view.IntersectionObserver(entries => {
    if (entries.at(-1)?.isIntersecting && getChatScrollRoot() === root) getTranscriptScroller(root).resume();
  }) : undefined;
  if (root) shown?.observe(root);
  return () => { shown?.disconnect(); children.disconnect(); resize.disconnect(); };
}

export function scrollChatToBottom(ease = false): void {
  const root = getChatScrollRoot();
  if (root) getTranscriptScroller(root).toBottom(ease);
  updateJumpChipVisibility();
}

// Where each chat's latest typed turn starts, kept so switching away and back shows the same view.
const turnStarts = new Map<string, number>();

/** The message that starts the turn: its sent bubble first, then its saved copy. Steering joins a turn and never starts one. */
function findTurnRow(root: HTMLElement, from: number): HTMLElement | null {
  for (const row of root.querySelectorAll<HTMLElement>('.msg.user[data-history-index]')) {
    if (Number(row.dataset.historyIndex) >= from && row.offsetHeight) return row;
  }
  return root.querySelector<HTMLElement>('.msg.user.msg--sending[data-pending-kind="send"]');
}

/**
 * A message typed into an idle chat moves to the top, with the history above it, once it is painted.
 * Returns an undo for a message that was not accepted.
 */
export function startChatTurn(chatId: string, historyLength: number): (shown: boolean) => void {
  const root = getChatScrollRoot();
  // The first message is at the top already.
  if (!root || !historyLength) return () => {};
  const previous = turnStarts.get(chatId);
  turnStarts.set(chatId, historyLength);
  getTranscriptScroller(root).setTurn(() => findTurnRow(root, historyLength), true);
  return shown => {
    if (turnStarts.get(chatId) !== historyLength) return;
    if (previous === undefined) turnStarts.delete(chatId);
    else turnStarts.set(chatId, previous);
    if (shown) restoreChatTurn(chatId);
  };
}

/** A repainted transcript has new rows; find this chat's turn among them. */
export function restoreChatTurn(chatId: string): void {
  const root = getChatScrollRoot();
  if (!root) return;
  const from = turnStarts.get(chatId);
  getTranscriptScroller(root).setTurn(from === undefined ? null : () => findTurnRow(root, from));
}

export function pinChatScroll(): void {
  const root = getChatScrollRoot();
  if (root) getTranscriptScroller(root).pin();
  updateJumpChipVisibility();
}

export function isChatScrollPinned(): boolean {
  const root = getChatScrollRoot();
  return !root || getTranscriptScroller(root).isPinned();
}

export function refreshChatJumpChipVisibility(): void { updateJumpChipVisibility(); }

export function captureChatScrollAnchor(): ChatScrollAnchor | null {
  const root = getChatScrollRoot();
  return root ? getTranscriptScroller(root).capture() : null;
}

export function restoreChatScrollAnchor(anchor: ChatScrollAnchor | null): void {
  const root = getChatScrollRoot();
  if (root && anchor) getTranscriptScroller(root).restore(anchor);
  updateJumpChipVisibility();
}

function bindScrollTarget(el: HTMLElement | null): void {
  if (!el || el.dataset.chatScrollBound === '1') return;
  el.dataset.chatScrollBound = '1';
  getTranscriptScroller(el).subscribe(updateJumpChipVisibility);
}

export function bindDesktopChatTranscriptScroll(): void {
  bindScrollTarget(document.querySelector<HTMLElement>(DESKTOP_CHAT_TRANSCRIPT_SELECTOR));
}

export function bindCodeMapChatScroll(): void {
  invalidateChatScrollRootCache();
  bindScrollTarget(queryCodeMapChatHost());
}

function bindJumpChip(chip: HTMLButtonElement | null): void {
  if (!chip || chip.dataset.chatJumpBound === '1') return;
  chip.dataset.chatJumpBound = '1';
  chip.addEventListener('click', () => scrollChatToBottom(true));
}

export function initChatScroll(): void {
  invalidateChatScrollRootCache();
  chatAreaEl = document.getElementById('chatArea');
  jumpChipEl = document.getElementById(CHAT_JUMP_CHIP_ID) as HTMLButtonElement | null;
  chatAppJumpChipEl = document.getElementById(CHAT_APP_JUMP_CHIP_ID) as HTMLButtonElement | null;
  bindScrollTarget(chatAreaEl);
  bindScrollTarget(document.getElementById('chatAppArea'));
  bindDesktopChatTranscriptScroll();
  bindJumpChip(jumpChipEl);
  bindJumpChip(chatAppJumpChipEl);
  updateJumpChipVisibility();
}

export function bindSharedChatScroll(): void {
  invalidateChatScrollRootCache();
  bindScrollTarget(getSharedChatHost()?.transcript ?? null);
}
