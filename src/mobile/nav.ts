/**
 * Tab + stack navigation for the phone app.
 *
 * Each tab keeps its own stack, so switching tabs and back returns to the same
 * screen. Pushes add a history entry without touching the hash (the OS router
 * owns the hash). Each entry names its workspace scope, tab and screen, and an
 * in-memory list mirrors the session history, so Back undoes the push that
 * made the entry (on whichever tab it happened) and Forward redoes it. A
 * screen closed in the app leaves a dead entry that traversal steps over.
 */

import { el } from './dom';

export type MobileTabId = 'chats' | 'issues' | 'files';

export interface MobileScreen {
  /** Stable key, e.g. `chat:<id>`; pushing the top screen's key again is a no-op. */
  key: string;
  el: HTMLElement;
  /** Became the visible screen (first show and every return). */
  onShow?: () => void;
  /** Another screen covered it or its tab was hidden. */
  onHide?: () => void;
  /** Popped for good. */
  dispose?: () => void;
}

interface TabStack {
  host: HTMLElement;
  screens: MobileScreen[];
}

const HISTORY_MARK = 'minnowMobile';
const HISTORY_SCOPE = 'minnowMobileScope';
const HISTORY_ENTRY = 'minnowMobileEntry';
/** How long to wait for the popstate of a traversal the app started before giving up on it. */
const OWN_TRAVERSAL_TIMEOUT_MS = 1_000;
let workspaceScope = Date.now();

export function getMobileWorkspaceScope(): number {
  return workspaceScope;
}

/**
 * One session history entry of this workspace. `open`: its screen is in its
 * tab's stack. `retracted`: Back undid it; the screen is kept, hidden, for
 * Forward. `dead`: the screen was closed in the app; traversal steps over it.
 */
interface HistoryEntry {
  id: number;
  tab: MobileTabId | null;
  screen: MobileScreen | null;
  state: 'open' | 'retracted' | 'dead';
}

const rootEntry = (): HistoryEntry => ({ id: 0, tab: null, screen: null, state: 'open' });
let entries: HistoryEntry[] = [rootEntry()];
/** Index in `entries` of the session history's current entry. */
let pos = 0;
let nextEntryId = 1;
let backFlushScheduled = false;
/** A traversal the app started: its popstate only moves `pos`. */
let ownTraversal: { target: number; timer: ReturnType<typeof setTimeout> } | null = null;
/** Pushes made while an own traversal is in flight; recorded once it lands. */
let deferredPushes: HistoryEntry[] = [];

function historyState(entry: HistoryEntry, depth: number): Record<string, unknown> {
  return { ...history.state, [HISTORY_MARK]: depth, [HISTORY_SCOPE]: workspaceScope, [HISTORY_ENTRY]: entry.id };
}

function markRootHistory(): void {
  try {
    history.replaceState(historyState(entries[0], 1), '');
  } catch {}
}

const stacks = new Map<MobileTabId, TabStack>();
const tabListeners = new Set<(tab: MobileTabId) => void>();
let activeTab: MobileTabId = 'chats';
let installed = false;

function top(tab: MobileTabId): MobileScreen | undefined {
  const stack = stacks.get(tab);
  return stack?.screens[stack.screens.length - 1];
}

function setScreenVisible(screen: MobileScreen, visible: boolean): void {
  screen.el.hidden = !visible;
  screen.el.inert = !visible;
}

function animateIn(screen: MobileScreen): void {
  screen.el.classList.add('m-screen--entering');
  requestAnimationFrame(() => {
    requestAnimationFrame(() => screen.el.classList.remove('m-screen--entering'));
  });
}

function disposeRetracted(list: HistoryEntry[]): void {
  for (const entry of list) {
    if (entry.state === 'retracted') entry.screen?.dispose?.();
    entry.screen = null;
    entry.state = 'dead';
  }
}

/** Drop the forward entries (a push truncates them in the browser too). */
function discardForward(): void {
  disposeRetracted(entries.splice(pos + 1));
}

function endOwnTraversal(): void {
  if (!ownTraversal) return;
  clearTimeout(ownTraversal.timer);
  ownTraversal = null;
  const pending = deferredPushes;
  deferredPushes = [];
  for (const entry of pending) recordPush(entry);
}

/** Step the browser back over dead entries at the current position, once per task. */
function scheduleBackFlush(): void {
  if (backFlushScheduled) return;
  backFlushScheduled = true;
  queueMicrotask(() => {
    if (!backFlushScheduled) return;
    backFlushScheduled = false;
    let target = pos;
    while (target > 0 && entries[target].state === 'dead') target -= 1;
    const steps = pos - target;
    if (steps === 0 || ownTraversal) return;
    ownTraversal = { target: entries[target].id, timer: setTimeout(endOwnTraversal, OWN_TRAVERSAL_TIMEOUT_MS) };
    try {
      history.go(-steps);
    } catch {
      endOwnTraversal();
    }
  });
}

function recordPush(entry: HistoryEntry): void {
  if (entry.state !== 'open') return;
  backFlushScheduled = false;
  try {
    // A back gesture at the workspace root may have landed on an obsolete entry.
    if (history.state?.[HISTORY_SCOPE] !== workspaceScope) {
      disposeRetracted(entries.splice(1));
      pos = 0;
      markRootHistory();
    }
    discardForward();
    entries.push(entry);
    pos = entries.length - 1;
    history.pushState(historyState(entry, pos + 1), '');
  } catch {}
}

/** A screen left its stack in the app: its entry, if any, is dead. */
function forgetScreen(screen: MobileScreen): void {
  const deferred = deferredPushes.findIndex((entry) => entry.screen === screen);
  if (deferred >= 0) {
    deferredPushes.splice(deferred, 1);
    return;
  }
  const index = entries.findIndex((entry) => entry.screen === screen && entry.state === 'open');
  if (index < 0) return;
  entries[index].state = 'dead';
  entries[index].screen = null;
  if (index === pos) scheduleBackFlush();
}

function showTopOf(tab: MobileTabId): void {
  if (tab !== activeTab) return;
  const current = top(tab);
  if (current) {
    setScreenVisible(current, true);
    current.onShow?.();
  }
}

/** Back undid this entry: take its screen off its stack and keep it for Forward. */
function retract(entry: HistoryEntry): void {
  const stack = entry.tab ? stacks.get(entry.tab) : undefined;
  const screen = entry.screen;
  if (!stack || !screen || !entry.tab) return;
  const index = stack.screens.lastIndexOf(screen);
  if (index <= 0) {
    entry.state = 'dead';
    entry.screen = null;
    return;
  }
  const wasVisible = entry.tab === activeTab && index === stack.screens.length - 1;
  stack.screens.splice(index, 1);
  if (wasVisible) screen.onHide?.();
  screen.el.remove();
  entry.state = 'retracted';
  if (wasVisible) showTopOf(entry.tab);
}

/** Forward redid this entry: put its kept screen back on top of its stack. */
function restore(entry: HistoryEntry): boolean {
  const stack = entry.tab ? stacks.get(entry.tab) : undefined;
  const screen = entry.screen;
  if (!stack || !screen || !entry.tab || entry.state !== 'retracted') return false;
  const covered = top(entry.tab);
  if (covered) {
    if (entry.tab === activeTab) covered.onHide?.();
    setScreenVisible(covered, false);
  }
  stack.screens.push(screen);
  stack.host.append(screen.el);
  setScreenVisible(screen, true);
  entry.state = 'open';
  if (entry.tab === activeTab) screen.onShow?.();
  return true;
}

function goBackTo(index: number): void {
  let changedTab: MobileTabId | null = null;
  for (let j = pos; j > index; j -= 1) {
    const entry = entries[j];
    if (entry.state === 'open' && entry.tab) {
      retract(entry);
      changedTab = entry.tab;
    }
  }
  pos = index;
  const landed = entries[index];
  const tab = landed.state === 'open' && landed.tab ? landed.tab : changedTab;
  if (tab && tab !== activeTab) selectTab(tab, { popToRoot: false });
  // Nothing visible changed, or Back landed on a closed screen: keep going.
  if (index > 0 && (changedTab === null || landed.state === 'dead')) scheduleBackFlush();
}

function goForwardTo(index: number): void {
  for (let j = pos + 1; j <= index; j += 1) {
    const entry = entries[j];
    if (entry.tab && entry.tab !== activeTab && entry.state === 'retracted') selectTab(entry.tab, { popToRoot: false });
    restore(entry);
  }
  pos = index;
}

function onPopState(event: PopStateEvent): void {
  const state = event.state as Record<string, unknown> | null;
  // Entries of another workspace (or another page) stay ignored.
  if (state?.[HISTORY_SCOPE] !== workspaceScope) return;
  const index = entries.findIndex((entry) => entry.id === state[HISTORY_ENTRY]);
  if (index < 0) return;
  if (ownTraversal && ownTraversal.target === state[HISTORY_ENTRY]) {
    pos = index;
    endOwnTraversal();
    return;
  }
  if (index < pos) goBackTo(index);
  else if (index > pos) goForwardTo(index);
}

/** Register a tab's host and root screen. */
export function registerTab(tab: MobileTabId, host: HTMLElement, root: MobileScreen): void {
  host.append(root.el);
  stacks.set(tab, { host, screens: [root] });
  setScreenVisible(root, tab === activeTab);
  if (!installed) {
    installed = true;
    markRootHistory();
    window.addEventListener('popstate', onPopState);
  }
}

/** Retire every screen, including hidden tabs, without traversing the previous workspace's history. */
export function resetWorkspaceScreens(): void {
  workspaceScope++;
  resetHistoryMirror();
  markRootHistory();
  top(activeTab)?.onHide?.();
  for (const stack of stacks.values()) {
    for (const screen of stack.screens.reverse()) {
      screen.dispose?.();
      screen.el.remove();
    }
  }
  stacks.clear();
}

export function getActiveTab(): MobileTabId {
  return activeTab;
}

/** Subscribe to tab changes (the tab bar's selection). */
export function onTabChange(listener: (tab: MobileTabId) => void): () => void {
  tabListeners.add(listener);
  return () => tabListeners.delete(listener);
}

/** Show a tab. Re-selecting the active tab pops it to its root. */
export function selectTab(tab: MobileTabId, options: { popToRoot?: boolean } = {}): void {
  if (tab === activeTab) {
    if (options.popToRoot !== false) popToRoot(tab);
    return;
  }
  const previous = top(activeTab);
  if (previous) {
    previous.onHide?.();
    stacks.get(activeTab)!.host.hidden = true;
  }
  activeTab = tab;
  const stack = stacks.get(tab);
  if (stack) {
    stack.host.hidden = false;
    const current = top(tab);
    if (current) {
      setScreenVisible(current, true);
      current.onShow?.();
    }
  }
  for (const listener of tabListeners) listener(tab);
}

/** Push a screen on the active tab (or the given one, switching to it). */
export function pushScreen(screen: MobileScreen, tab: MobileTabId = activeTab): void {
  if (tab !== activeTab) selectTab(tab, { popToRoot: false });
  const stack = stacks.get(tab);
  if (!stack) return;
  const current = top(tab);
  if (current?.key === screen.key) {
    screen.dispose?.();
    current.onShow?.();
    return;
  }
  if (current) {
    current.onHide?.();
    setScreenVisible(current, false);
  }
  stack.screens.push(screen);
  stack.host.append(screen.el);
  setScreenVisible(screen, true);
  animateIn(screen);
  screen.onShow?.();
  const entry: HistoryEntry = { id: nextEntryId++, tab, screen, state: 'open' };
  if (ownTraversal) deferredPushes.push(entry);
  else recordPush(entry);
}

/**
 * Pop the active tab's top screen. A no-op at the root. When the screen's
 * entry is the current one, the session history steps back too (once per
 * task, however many screens close).
 */
export function popScreen(): void {
  const stack = stacks.get(activeTab);
  if (!stack || stack.screens.length <= 1) return;
  const leaving = stack.screens.pop()!;
  leaving.onHide?.();
  leaving.el.remove();
  leaving.dispose?.();
  forgetScreen(leaving);
  showTopOf(activeTab);
}

/** Pop everything above a tab's root. */
export function popToRoot(tab: MobileTabId = activeTab): void {
  const stack = stacks.get(tab);
  while (stack && stack.screens.length > 1) {
    if (tab === activeTab) popScreen();
    else {
      const leaving = stack.screens.pop()!;
      leaving.el.remove();
      leaving.dispose?.();
      forgetScreen(leaving);
    }
  }
}

/** Reveal the most recent thread on the Chats tab, or its list when no thread is open. */
export function returnToMobileChat(): void {
  const stack = stacks.get('chats');
  if (!stack) return;
  let destination = stack.screens.length - 1;
  while (destination > 0 && !stack.screens[destination].key.startsWith('chat:')) destination--;
  // App pages can be pushed on any tab. Close that page before changing tabs.
  if (activeTab !== 'chats' && top(activeTab)?.key.startsWith('app:')) popScreen();
  selectTab('chats', { popToRoot: false });
  while (stack.screens.length > destination + 1) popScreen();
}

/** The screen currently on top of the active tab. */
export function getTopScreen(): MobileScreen | undefined {
  return top(activeTab);
}

/** Standard screen frame: header + scrolling body (+ optional footer). */
export function screenFrame(options: {
  key: string;
  className?: string;
  header: HTMLElement;
  body: HTMLElement;
  footer?: HTMLElement | null;
}): HTMLElement {
  return el(
    'section',
    { className: `m-screen ${options.className ?? ''}`.trim(), dataset: { screen: options.key } },
    options.header,
    options.body,
    options.footer ?? null,
  );
}

function resetHistoryMirror(): void {
  if (ownTraversal) clearTimeout(ownTraversal.timer);
  ownTraversal = null;
  deferredPushes = [];
  backFlushScheduled = false;
  disposeRetracted(entries.splice(1));
  entries = [rootEntry()];
  pos = 0;
}

/** Test hook. */
export function resetMobileNavForTests(): void {
  stacks.clear();
  tabListeners.clear();
  activeTab = 'chats';
  resetHistoryMirror();
  if (installed) window.removeEventListener('popstate', onPopState);
  installed = false;
}
