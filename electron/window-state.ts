import fs from 'node:fs/promises';
import path from 'node:path';
import { app, type BrowserWindow } from 'electron';
import { importServerModule } from './server-import.js';
import {
  DEFAULT_WINDOW_STATE,
  SOURCE_CONTROL_ROUTE,
  parseWindowSet,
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

export async function loadWindowSet(): Promise<PersistedWindowSet> {
  try {
    const raw = await fs.readFile(getStateFilePath(), 'utf8');
    return parseWindowSet(JSON.parse(raw));
  } catch {
    return { version: 2, windows: [{ ...DEFAULT_WINDOW_STATE }] };
  }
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

function enqueueWrite(task: () => Promise<void>): Promise<void> {
  if (savedForQuit) return writeQueue;
  writeQueue = writeQueue.then(task, task);
  return writeQueue;
}

/** Live window bounds, keyed by `BrowserWindow.id`. */
const liveWindowState = new Map<number, PersistedWindowState>();
/** Re-reads one window into `liveWindowState`. Same keys. */
const snapshots = new Map<number, () => void>();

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
  for (const snapshot of snapshots.values()) snapshot();
  const saved = enqueueWrite(persistLiveWindows);
  savedForQuit = true;
  await saved;
}

async function persistLiveWindows(): Promise<void> {
  const windows = [...liveWindowState.values()];
  const payload: PersistedWindowSet = {
    version: 2,
    windows: windows.length ? windows : [{ ...DEFAULT_WINDOW_STATE }],
  };
  try {
    // Written beside the file and renamed over it, so exiting mid-write leaves the
    // previous set instead of an empty file.
    const { writeFileAtomic } = await importServerModule<{
      writeFileAtomic: (target: string, data: string) => Promise<void>;
    }>('runtime/atomic-file.js');
    await writeFileAtomic(getStateFilePath(), JSON.stringify(payload, null, 2));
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
): () => void {
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  const getRoute = (workspacePath: string): PersistedWindowState['route'] =>
    workspacePath && URL.parse(getViews?.().url ?? win.webContents.getURL())?.hash === SOURCE_CONTROL_ROUTE
      ? SOURCE_CONTROL_ROUTE
      : undefined;

  const snapshot = (): void => {
    if (win.isDestroyed()) return;
    const bounds = win.getBounds();
    const workspacePath = getWorkspacePath();
    const route = getRoute(workspacePath);
    const views = getViews?.();
    liveWindowState.set(win.id, {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized: win.isMaximized(),
      workspacePath,
      ...(views ? { workspacePaths: views.restore ? views.paths : [], restoreWorkspaces: views.restore }
        : !workspacePath ? { workspacePaths: [] } : {}),
      ...(route ? { route } : {}),
      // Backgrounding is reported explicitly by the caller rather than read off
      // `isVisible()`: a window is invisible before its first paint and, on
      // Windows, while minimized — neither means "kept in the tray".
      hidden: liveWindowState.get(win.id)?.hidden === true,
    });
  };

  const persist = (): void => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      snapshot();
      void enqueueWrite(persistLiveWindows);
    }, 200);
  };

  snapshot();
  snapshots.set(win.id, snapshot);

  win.on('resize', persist);
  win.on('move', persist);
  const persistRouteChange = (): void => {
    if (getRoute(getWorkspacePath()) !== liveWindowState.get(win.id)?.route) persist();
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
    snapshot();
    void enqueueWrite(persistLiveWindows);
  });
  win.on('closed', () => {
    snapshots.delete(win.id);
    if (quitting) return;
    liveWindowState.delete(win.id);
    void enqueueWrite(persistLiveWindows);
  });
  return persist;
}

/**
 * Record that a window was hidden to the tray (or shown again). Only a window
 * still on screen at quit time is restored on the next launch.
 */
export function markWindowBackgrounded(windowId: number, hidden: boolean): void {
  const entry = liveWindowState.get(windowId);
  if (!entry || entry.hidden === hidden) return;
  entry.hidden = hidden;
  void enqueueWrite(persistLiveWindows);
}

/** Test hook — forget every tracked window. */
export function resetTrackedWindowStateForTests(): void {
  liveWindowState.clear();
  snapshots.clear();
  quitting = false;
  savedForQuit = false;
}
