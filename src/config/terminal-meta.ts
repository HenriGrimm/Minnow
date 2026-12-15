/**
 * Terminal panel preferences in ~/.minnow/config.json (`terminal` block).
 */

import { TERMINAL_PANEL_MIN_HEIGHT_PX } from '../ui/terminal-layout';
import { normalizeWorkspacePath } from '../lib/normalize-workspace-path';
import { readWorkspaceMapRow } from '../lib/workspace-scoped-map';
import { getWorkspacePath } from '../state/workspace';

export interface TerminalTabMeta {
  id: string;
  shellProfileId: string;
  title?: string;
  /** Absolute cwd when the PTY tab was opened (MIN-349 tab scope labels). */
  boundCwd?: string;
  chatId?: string | null;
  /** Live PTY session id for reconnect after SPA reload (server must still be running). */
  sessionId?: string | null;
  privateHistory?: boolean;
  order: number;
}

export interface TerminalMeta {
  open: boolean;
  heightPx: number;
  /** Open the terminal panel when an agent starts a shell command. */
  autoOpenOnAgentRun: boolean;
  /** Switch to the Agent tab when an agent starts a shell command (panel must be open). */
  autoFollowAgentTab: boolean;
  tabs?: TerminalTabMeta[];
  activeTabId?: string | null;
  /** Default shell for new PTY tabs and execute_command (Windows: includes WSL distros). */
  defaultShellProfileId?: string;
  /** Per-workspace shell profile overrides (normalized absolute path → profile id). */
  workspaceShellProfiles?: Record<string, string>;
}

const DEFAULT_TERMINAL_META: TerminalMeta = {
  open: false,
  heightPx: TERMINAL_PANEL_MIN_HEIGHT_PX,
  autoOpenOnAgentRun: false,
  autoFollowAgentTab: false,
  tabs: [],
  activeTabId: null,
  defaultShellProfileId: undefined,
  workspaceShellProfiles: undefined,
};

let cached: TerminalMeta | null = null;
let terminalWorkspaceKey = '';
/**
 * True once this workspace's terminal row was read from the server. Until
 * then `cached` may hold defaults standing in for a failed read, and writing
 * them back would replace the saved tabs.
 */
let loadedFromServer = false;

/** Settings shared by every workspace (the `terminal` block). */
const GLOBAL_TERMINAL_KEYS = [
  'autoOpenOnAgentRun',
  'autoFollowAgentTab',
  'defaultShellProfileId',
  'workspaceShellProfiles',
] as const;

/**
 * The global fields `patch` changed. The server merges the block field by
 * field, so a window holding a stale copy cannot overwrite what another
 * window saved (`workspaceShellProfiles` is replaced whole, so it is only
 * sent when the user changed it).
 */
function globalTerminalPatch(patch: Partial<TerminalMeta>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of GLOBAL_TERMINAL_KEYS) {
    if (patch[key] !== undefined) out[key] = patch[key];
  }
  return out;
}

function workspaceTerminalSlice(meta: TerminalMeta): Record<string, unknown> {
  return {
    open: meta.open,
    heightPx: meta.heightPx,
    tabs: meta.tabs ?? [],
    activeTabId: meta.activeTabId ?? null,
  };
}

function touchesWorkspaceSlice(patch: Partial<TerminalMeta>): boolean {
  return (
    patch.open !== undefined ||
    patch.heightPx !== undefined ||
    patch.tabs !== undefined ||
    patch.activeTabId !== undefined
  );
}

/**
 * Row key for this workspace, or `''` when no folder is bound yet. The old
 * `'__default__'` fallback was resolved by the server into `<cwd>/__default__`,
 * a junk row nothing reads back.
 */
function workspaceTerminalKey(workspacePath?: string): string {
  return normalizeWorkspacePath(workspacePath ?? getWorkspacePath());
}

/**
 * Meta body for a terminal save. The per-folder slice is omitted when no folder
 * is bound, so a gate window never writes a bogus row.
 */
/** The PUT body, or null when there is nothing to save. */
function terminalMetaBody(
  key: string,
  globalSlice: Record<string, unknown>,
  workspaceSlice: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const body: Record<string, unknown> = {};
  if (Object.keys(globalSlice).length > 0) body.terminal = globalSlice;
  if (key && workspaceSlice) body.workspace = { terminalByPath: { [key]: workspaceSlice } };
  return Object.keys(body).length > 0 ? body : null;
}

function normalizeTerminalWorkspaceSlice(raw: unknown): Partial<TerminalMeta> {
  if (!raw || typeof raw !== 'object') return {};
  const row = raw as Record<string, unknown>;
  const tabsRaw = Array.isArray(row.tabs) ? row.tabs : [];
  const tabs = tabsRaw
    .map((t, i) => normalizeTab(t, i))
    .filter((t): t is TerminalTabMeta => t != null)
    .sort((a, b) => a.order - b.order);
  return {
    open: row.open === true,
    heightPx:
      typeof row.heightPx === 'number' && Number.isFinite(row.heightPx)
        ? Math.min(800, Math.max(TERMINAL_PANEL_MIN_HEIGHT_PX, Math.round(row.heightPx)))
        : undefined,
    tabs: tabs.length > 0 ? tabs : undefined,
    activeTabId:
      typeof row.activeTabId === 'string' || row.activeTabId === null
        ? (row.activeTabId as string | null)
        : undefined,
  };
}

async function fetchConfigMeta(): Promise<Record<string, unknown>> {
  const res = await fetch('/api/config/meta', { cache: 'no-store' });
  if (!res.ok) throw new Error(`Config API ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

function mergeTerminalFromMeta(
  meta: Record<string, unknown>,
  workspaceKey: string,
): TerminalMeta {
  const global = normalizeTerminalMeta(meta.terminal);
  const workspace = meta.workspace;
  let slice: Partial<TerminalMeta> = {};
  if (workspace && typeof workspace === 'object') {
    const byPath = (workspace as Record<string, unknown>).terminalByPath;
    if (byPath && typeof byPath === 'object') {
      // Loose match: the server rewrites the key with its own path normalizer,
      // so an exact lookup never finds the row this client wrote.
      const row = readWorkspaceMapRow(byPath as Record<string, unknown>, workspaceKey);
      slice = normalizeTerminalWorkspaceSlice(row);
    }
  }
  return {
    ...global,
    ...slice,
    tabs: slice.tabs ?? global.tabs ?? [],
    activeTabId:
      slice.activeTabId !== undefined ? slice.activeTabId : global.activeTabId,
  };
}

function normalizeTab(raw: unknown, index: number): TerminalTabMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === 'string' ? row.id : '';
  const shellProfileId =
    typeof row.shellProfileId === 'string' ? row.shellProfileId : '';
  if (!id || !shellProfileId) return null;
  return {
    id,
    shellProfileId,
    title: typeof row.title === 'string' ? row.title : undefined,
    boundCwd: typeof row.boundCwd === 'string' ? row.boundCwd : undefined,
    ...(row.privateHistory === true ? { privateHistory: true } : {}),
    chatId:
      row.chatId === null || typeof row.chatId === 'string'
        ? (row.chatId as string | null)
        : null,
    sessionId:
      row.sessionId === null || typeof row.sessionId === 'string'
        ? (row.sessionId as string | null)
        : undefined,
    order: typeof row.order === 'number' ? row.order : index,
  };
}

function normalizeTerminalMeta(raw: unknown): TerminalMeta {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_TERMINAL_META, tabs: [] };
  const row = raw as Record<string, unknown>;
  const tabsRaw = Array.isArray(row.tabs) ? row.tabs : [];
  const tabs = tabsRaw
    .map((t, i) => normalizeTab(t, i))
    .filter((t): t is TerminalTabMeta => t != null)
    .sort((a, b) => a.order - b.order);

  return {
    open: row.open === true,
    heightPx:
      typeof row.heightPx === 'number' && Number.isFinite(row.heightPx)
        ? Math.min(800, Math.max(TERMINAL_PANEL_MIN_HEIGHT_PX, Math.round(row.heightPx)))
        : DEFAULT_TERMINAL_META.heightPx,
    autoOpenOnAgentRun: row.autoOpenOnAgentRun === true,
    autoFollowAgentTab: row.autoFollowAgentTab === true,
    tabs,
    activeTabId:
      typeof row.activeTabId === 'string' || row.activeTabId === null
        ? (row.activeTabId as string | null)
        : null,
    defaultShellProfileId:
      typeof row.defaultShellProfileId === 'string'
        ? row.defaultShellProfileId
        : undefined,
    workspaceShellProfiles:
      row.workspaceShellProfiles &&
      typeof row.workspaceShellProfiles === 'object' &&
      !Array.isArray(row.workspaceShellProfiles)
        ? Object.fromEntries(
            Object.entries(row.workspaceShellProfiles as Record<string, unknown>).filter(
              (entry): entry is [string, string] =>
                typeof entry[0] === 'string' && typeof entry[1] === 'string',
            ),
          )
        : undefined,
  };
}

/** Read terminal prefs from config API (falls back to defaults). */
export async function loadTerminalMeta(): Promise<TerminalMeta> {
  if (cached) return cached;
  try {
    const meta = await fetchConfigMeta();
    const key = workspaceTerminalKey();
    terminalWorkspaceKey = key;
    cached = mergeTerminalFromMeta(meta, key);
    loadedFromServer = true;
    return cached;
  } catch {
    cached = { ...DEFAULT_TERMINAL_META, tabs: [] };
    loadedFromServer = false;
    return cached;
  }
}

function mergeTerminalMetaPatch(
  current: TerminalMeta,
  patch: Partial<TerminalMeta>,
): TerminalMeta {
  return {
    open: patch.open ?? current.open,
    heightPx: patch.heightPx ?? current.heightPx,
    autoOpenOnAgentRun: patch.autoOpenOnAgentRun ?? current.autoOpenOnAgentRun,
    autoFollowAgentTab: patch.autoFollowAgentTab ?? current.autoFollowAgentTab,
    tabs: patch.tabs ?? current.tabs ?? [],
    activeTabId:
      patch.activeTabId !== undefined ? patch.activeTabId : current.activeTabId,
    defaultShellProfileId:
      patch.defaultShellProfileId ?? current.defaultShellProfileId,
    workspaceShellProfiles:
      patch.workspaceShellProfiles ?? current.workspaceShellProfiles,
  };
}

/**
 * Persist terminal prefs via PUT /api/config/meta. Global settings go out only
 * when `patch` changed them; this workspace's panel layout goes out when the
 * patch changed it or the saved row was read, so a failed read is never
 * written back as an empty panel.
 */
export async function saveTerminalMeta(patch: Partial<TerminalMeta>): Promise<void> {
  const current = await loadTerminalMeta();
  const next = mergeTerminalMetaPatch(current, patch);
  cached = next;
  const key = terminalWorkspaceKey || workspaceTerminalKey();
  terminalWorkspaceKey = key;
  const workspaceSlice =
    loadedFromServer || touchesWorkspaceSlice(patch) ? workspaceTerminalSlice(next) : null;
  const body = terminalMetaBody(key, globalTerminalPatch(patch), workspaceSlice);
  if (!body) return;
  await fetch('/api/config/meta', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Best-effort terminal persist for pagehide/unload (keepalive fetch).
 * Uses the in-memory cache; call after merging live tab state into the patch.
 */
export function saveTerminalMetaKeepalive(patch: Partial<TerminalMeta>): void {
  const current = getTerminalMetaCached();
  const next = mergeTerminalMetaPatch(current, patch);
  cached = next;
  const key = terminalWorkspaceKey || workspaceTerminalKey();
  // Unload carries the live layout whether or not the user changed it, so it
  // is only written over a row that was actually read.
  const workspaceSlice = loadedFromServer ? workspaceTerminalSlice(next) : null;
  const body = terminalMetaBody(key, globalTerminalPatch(patch), workspaceSlice);
  if (!body) return;
  try {
    void fetch('/api/config/meta', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true,
    });
  } catch {}
}

/** Save terminal layout for the workspace being switched away from. */
export async function persistTerminalForWorkspace(workspacePath: string): Promise<void> {
  const key = workspaceTerminalKey(workspacePath);
  if (!loadedFromServer) return;
  const body = terminalMetaBody(key, {}, workspaceTerminalSlice(getTerminalMetaCached()));
  if (!body) return;
  await fetch('/api/config/meta', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Reload terminal prefs after the active workspace changes. */
export async function reloadTerminalForWorkspace(workspacePath: string): Promise<TerminalMeta> {
  const key = workspaceTerminalKey(workspacePath);
  terminalWorkspaceKey = key;
  try {
    cached = mergeTerminalFromMeta(await fetchConfigMeta(), key);
    loadedFromServer = true;
  } catch {
    cached = { ...DEFAULT_TERMINAL_META, tabs: [] };
    loadedFromServer = false;
  }
  return cached;
}

export function getTerminalMetaCached(): TerminalMeta {
  return cached ?? { ...DEFAULT_TERMINAL_META, tabs: [] };
}

/** Reset cache (tests). */
export function resetTerminalMetaCache(): void {
  cached = null;
  terminalWorkspaceKey = '';
  loadedFromServer = false;
}
