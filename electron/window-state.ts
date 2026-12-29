import fs from 'node:fs/promises';
import path from 'node:path';
import { app, type BrowserWindow } from 'electron';
import { importServerModule } from './server-import.js';
import {
  DEFAULT_WINDOW_STATE,
  SOURCE_CONTROL_ROUTE,
  parseWindowSet,
  selectRestorableWindows,
  type PersistedWindowSet,
  type PersistedWindowState,
} from './window-state-schema.js';

export {
  parseWindowSet,
  selectRestorableWindows,
  type PersistedWindowSet,
  type PersistedWindowState,
} from './window-state-schema.js';

function getStateFilePath(): string {
  return path.join(app.getPath('userData'), 'minnow-window-state.json');
}

// parseWindowSet intentionally repairs junk to a default window. Don't mistake
// that default (or a partially filtered list) for a successful disk read.
function validWindow(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const w = value as PersistedWindowState;
  const folder = (p: unknown) => typeof p === 'string' && path.isAbsolute(p) && !p.includes('\0');
  return Number.isFinite(w.width) && w.width > 0 && Number.isFinite(w.height) && w.height > 0
    && (w.x === undefined || Number.isFinite(w.x)) && (w.y === undefined || Number.isFinite(w.y))
    && (w.isMaximized === undefined || typeof w.isMaximized === 'boolean')
    && (w.workspacePath === undefined || w.workspacePath === '' || folder(w.workspacePath))
    && (w.hidden === undefined || typeof w.hidden === 'boolean')
    && (w.restoreWorkspaces === undefined || typeof w.restoreWorkspaces === 'boolean')
    && (w.workspacePaths === undefined || (Array.isArray(w.workspacePaths)
      && w.workspacePaths.every(folder)
      && (!w.workspacePaths.length ? !w.workspacePath || w.restoreWorkspaces === false
        : !!w.workspacePath && w.workspacePaths.includes(w.workspacePath))));
}

async function readSet(file: string): Promise<PersistedWindowSet | 'missing' | 'invalid' | 'unreadable'> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    console.warn('[electron] Could not read window state:', error);
    return 'unreadable';
  }
  try {
    const data = JSON.parse(raw);
    if (data?.version === 2
      ? Array.isArray(data.windows) && data.windows.length && data.windows.every(validWindow)
      : data?.version === undefined && data?.windows === undefined && validWindow(data)) {
      return parseWindowSet(data);
    }
  } catch { /* truncated JSON */ }
  console.warn('[electron] Invalid window state:', file);
  return 'invalid';
}

async function readWindowFiles() {
  const file = getStateFilePath();
  const primary = await readSet(file);
  if (typeof primary !== 'string') return { set: primary, writable: true };
  const backup = await readSet(file + '.bak');
  if (typeof backup !== 'string') return { set: backup, writable: primary !== 'unreadable' };
  const fresh = primary === 'missing' && backup === 'missing';
  // Only a genuine first launch should adopt the default workspace.
  return {
    set: parseWindowSet(fresh ? null : { version: 2, windows: [{ workspacePaths: [] }] }),
    writable: fresh,
    // Never replace a file we couldn't inspect. If both copies are known
    // bad, a successful new workspace open can start a new session.
    allowNewSession: primary !== 'unreadable' && backup !== 'unreadable',
  };
}

export async function loadWindowSet(): Promise<PersistedWindowSet> {
  return (await readWindowFiles()).set;
}

/** Bounds for the first window, for callers that only need a default size. */
export async function loadWindowState(): Promise<PersistedWindowState> {
  const set = await loadWindowSet();
  return set.windows[0] ?? { ...DEFAULT_WINDOW_STATE };
}

/**
 * All writes go through one serialized queue. N windows each debouncing at 200ms
 * would otherwise interleave read-modify-write on the same file and lose entries.
 */
let writeQueue: Promise<void> = Promise.resolve();
let queued = false;
// Even an early second-instance window must wait for all boot reservations.
let writable = false;
let allowNewSession = false;
let trackedAnyWindow = false;

function enqueueWrite(): Promise<void> {
  if (savedForQuit || !writable || queued) return writeQueue;
  queued = true;
  writeQueue = writeQueue.then(persistLiveWindows, persistLiveWindows);
  return writeQueue;
}

/** Wait for already published changes without taking a new snapshot. */
export function flushWindowState(): Promise<void> {
  return writeQueue;
}

/** Reserve every window in file order before the first stat, claim or navigation.
 * A pending folder has not successfully opened yet, so its absence from a
 * renderer snapshot is not evidence that the user closed it. */
export interface WindowSlot {
  state: PersistedWindowState;
  pending: Set<string>;
}
const slots = new Set<WindowSlot>();
const liveWindowState = new Map<number, WindowSlot>();
const snapshots = new Map<number, () => void>();
let key = (folder: string) => folder;

export async function reserveWindowSet(normalize: typeof key): Promise<WindowSlot[]> {
  await flushWindowState();
  writable = false;
  const files = await readWindowFiles();
  writable = files.writable;
  allowNewSession = files.allowNewSession === true;
  key = normalize;
  slots.clear();
  for (const state of selectRestorableWindows(files.set.windows)) {
    const active = state.workspacePath;
    const paths = state.restoreWorkspaces === false ? [] : state.workspacePaths ?? [];
    if (state.restoreWorkspaces === false) state.workspacePaths = [];
    slots.add({ state, pending: new Set([...paths, ...(active ? [active] : [])].map(key)) });
  }
  const reserved = [...slots];
  for (const [id, slot] of liveWindowState) {
    slots.add(slot);
    for (const folder of slot.state.workspacePaths ?? []) workspaceOpened(id, folder);
  }
  return reserved.filter(slot => slots.has(slot));
}

/** A failed boot window is destroyed internally, not deliberately closed. */
export function retainFailedWindow(id: number): void {
  liveWindowState.delete(id);
}

/** Closing the last *visible view* replaces its host with the picker. Unlike
 * closing the window, this isn't a request to forget offline siblings. */
export function replaceLastView(id: number, gateId: number): void {
  const slot = liveWindowState.get(id);
  if (!slot || !slot.pending.size || savedForQuit) return;
  const state = slot.state;
  const pending = state.workspacePaths?.filter(p => slot.pending.has(key(p)));
  if (!pending?.length) return;
  state.workspacePaths = pending;
  if (!state.workspacePath || !slot.pending.has(key(state.workspacePath))) {
    state.workspacePath = pending[0];
    delete state.route;
  }
  liveWindowState.delete(id);
  const gate = liveWindowState.get(gateId);
  if (gate) slots.delete(gate);
  liveWindowState.delete(gateId);
}

/** A successful open (including a manual retry in another window) consumes
 * the reservation. Closing or detaching it later must not revive a ghost. */
export function workspaceOpened(id: number, folder: string): void {
  if (savedForQuit) return;
  if (allowNewSession) writable = true;
  const opened = key(folder);
  for (const slot of slots) {
    if (!slot.pending.delete(opened) || slot === liveWindowState.get(id)) continue;
    const state = slot.state;
    state.workspacePaths = state.workspacePaths?.filter(p => key(p) !== opened);
    if (state.workspacePath && key(state.workspacePath) === opened) {
      state.workspacePath = state.workspacePaths?.[0] ?? '';
      delete state.route;
    }
    if (!state.workspacePath && !state.workspacePaths?.length) slots.delete(slot);
  }
}

/**
 * During a quit every window closes, and a closing window normally drops itself
 * from the set so it does not reopen next boot. That is right for "the user
 * closed this window" and wrong for "the app is quitting" — the whole point of
 * the set is to restore it. Freeze removals once quitting starts.
 */
let quitting = false;

export function setWindowStateQuitting(value: boolean): void {
  quitting = value;
}

/** Set once the quit has saved the set. Nothing waits for a write that starts later. */
let savedForQuit = false;

/** The last save of a quit. Await it before letting the app exit. */
export async function saveWindowSetForQuit(): Promise<void> {
  for (const snapshot of snapshots.values()) {
    // An already torn-down renderer must not block quit or discard its last
    // published deck and the other windows' final geometry.
    try { snapshot(); }
    catch (error) { console.warn('[electron] Could not refresh window state:', error); }
  }
  const saved = enqueueWrite();
  savedForQuit = true;
  await saved;
}

async function persistLiveWindows(): Promise<void> {
  queued = false;
  // A quit before bootstrap has not learned anything about the saved session.
  if (!writable || (!slots.size && !trackedAnyWindow)) return;
  const windows = [...slots].map(slot => slot.state);
  const payload: PersistedWindowSet = {
    version: 2,
    windows: windows.length ? windows : [{ ...DEFAULT_WINDOW_STATE, workspacePath: '', workspacePaths: [] }],
  };
  try {
    if (!payload.windows.every(validWindow)) return;
    const data = JSON.stringify(payload, null, 2);
    // Written beside the file and renamed over it, so exiting mid-write leaves the
    // previous set instead of an empty file.
    const { writeFileAtomic } = await importServerModule<{
      writeFileAtomic: (target: string, data: string) => Promise<void>;
    }>('runtime/atomic-file.js');
    const file = getStateFilePath();
    await writeFileAtomic(file, data);
    // Mirror the latest complete set, not its predecessor: a deliberate close
    // must also survive a later corrupt primary.
    await writeFileAtomic(file + '.bak', data);
  } catch (err) {
    console.warn('[electron] Failed to save window state:', err);
  }
}

/**
 * Record a window's bounds (and the folder it is on) into the persisted set.
 * `getWorkspacePath` is read at save time so an in-window folder switch lands in
 * the file without re-wiring anything.
 */
export function trackWindowState(
  win: BrowserWindow,
  getWorkspacePath: () => string = () => '',
  getViews?: () => { paths: string[]; restore: boolean; url: string },
  reservation?: WindowSlot,
  temporaryGate = false,
): (select?: boolean) => void {
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const slot = reservation ?? { state: { ...DEFAULT_WINDOW_STATE }, pending: new Set<string>() };
  if (savedForQuit) return () => {};
  trackedAnyWindow = true;
  liveWindowState.set(win.id, slot);

  const getRoute = (workspacePath: string): PersistedWindowState['route'] =>
    workspacePath && URL.parse(getViews?.().url ?? win.webContents.getURL())?.hash === SOURCE_CONTROL_ROUTE
      ? SOURCE_CONTROL_ROUTE
      : undefined;

  const snapshot = (select = false): void => {
    if (win.isDestroyed() || !liveWindowState.has(win.id) || savedForQuit) return;
    const bounds = win.getBounds();
    const views = getViews?.();
    const previous = slot.state;
    if (views && !views.paths.length) return;
    if (!temporaryGate) slots.add(slot);
    if (views && !views.restore) slot.pending.clear();
    const paths = views?.restore ? [...views.paths] : [];
    if (slot.pending.size) {
      // Count only surviving neighbours. Closing A in [A, offline B, C]
      // must leave [B, C], not move B behind C.
      const live = new Set(paths.map(key));
      let index = 0;
      for (const folder of previous.workspacePaths ?? []) {
        if (live.has(key(folder))) index++;
        else if (slot.pending.has(key(folder))) paths.splice(index++, 0, folder);
      }
    }
    const keepActive = !select && previous.workspacePath && slot.pending.has(key(previous.workspacePath));
    const workspacePath = keepActive ? previous.workspacePath : getWorkspacePath();
    const route = keepActive ? previous.route : getRoute(workspacePath ?? '');
    slot.state = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized: win.isMaximized(),
      workspacePath,
      ...(views ? { workspacePaths: paths, restoreWorkspaces: views.restore }
        : !workspacePath ? { workspacePaths: [] } : {}),
      ...(route ? { route } : {}),
      // Backgrounding is reported explicitly by the caller rather than read off
      // `isVisible()`: a window is invisible before its first paint and, on
      // Windows, while minimized — neither means "kept in the tray".
      hidden: previous.hidden === true,
    };
  };

  const persist = (select = false): void => {
    snapshot(select);
    void enqueueWrite();
  };
  const debounce = (): void => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persist();
    }, 200);
  };

  snapshot();
  snapshots.set(win.id, snapshot);

  win.on('resize', debounce);
  win.on('move', debounce);
  const persistRouteChange = (): void => {
    if (getRoute(getWorkspacePath()) !== slot.state.route) debounce();
  };
  win.webContents.on('did-finish-load', persistRouteChange);
  win.webContents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    if (isMainFrame) persistRouteChange();
  });
  win.on('close', () => {
    // Capture the final bounds before the window goes away, then drop it from
    // the set so a closed window does not reopen on next boot.
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    persist();
  });
  win.on('closed', () => {
    if (saveTimer) clearTimeout(saveTimer);
    snapshots.delete(win.id);
    if (quitting) return;
    if (liveWindowState.delete(win.id)) slots.delete(slot);
    void enqueueWrite();
  });
  return persist;
}

/**
 * Record that a window was hidden to the tray (or shown again). Only a window
 * still on screen at quit time is restored on the next launch.
 */
export function markWindowBackgrounded(windowId: number, hidden: boolean): void {
  const entry = liveWindowState.get(windowId)?.state;
  if (!entry || entry.hidden === hidden || savedForQuit) return;
  entry.hidden = hidden;
  void enqueueWrite();
}

/** Test hook — forget every tracked window. */
export function resetTrackedWindowStateForTests(): void {
  liveWindowState.clear();
  slots.clear();
  trackedAnyWindow = false;
  writable = true; // Direct tracker tests start after bootstrap.
  allowNewSession = false;
  key = folder => folder;
  snapshots.clear();
  quitting = false;
  savedForQuit = false;
}
