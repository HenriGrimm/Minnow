/**
 * Workspace folder API — directory where AI tools operate.
 */

/** One folder of a workspace. The main folder's id is `.` and its path is the workspace's identity. */
export interface WorkspaceFolder {
  id: string;
  name: string;
  path: string;
  isMain: boolean;
  /** False while the folder is missing or its drive is unplugged. */
  exists?: boolean;
}

export interface WorkspaceRecentItem {
  path: string;
  label: string;
  exists: boolean;
  isCurrent: boolean;
  iconDataUrl?: string;
  /** How many folders the workspace covers, its main one included. */
  folderCount?: number;
  /** Every folder's path, so a filter can match any of them. */
  folderPaths?: string[];
}

export interface WorkspaceInfo {
  ok?: boolean;
  path: string;
  label: string;
  isDefault: boolean;
  /** True when the workspace has a name of its own rather than its main folder's. */
  customName?: boolean;
  folders?: WorkspaceFolder[];
  recent?: WorkspaceRecentItem[];
  /** Pinned Sandbox home; not stored in the recents MRU. */
  sandbox?: WorkspaceRecentItem;
  /** Configured parent directory for new projects (defaults to ~/Projects). */
  newProjectParent?: string;
  /** Absolute path to the Minnow Scratch sandbox (~/.minnow/workspace). */
  scratchPath?: string;
}

export interface WorkspacePickResult {
  ok: boolean;
  cancelled: boolean;
  path: string | null;
  label?: string;
  isDefault?: boolean;
  error?: string;
}

export interface WorkspaceBrowseEntry {
  name: string;
  path: string;
  /** A dot-folder; the server lists these after the rest. */
  hidden?: boolean;
}

export interface WorkspaceBrowseResult {
  ok?: boolean;
  path: string;
  parent: string | null;
  entries: WorkspaceBrowseEntry[];
  error?: string;
}

/** Fetch the current workspace from the dev server. */
export async function fetchWorkspace({ includeIcons = false } = {}): Promise<WorkspaceInfo | null> {
  try {
    const url = includeIcons ? '/api/workspace?includeIcons=1' : '/api/workspace';
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()) as WorkspaceInfo;
  } catch {
    return null;
  }
}

export interface WorkspaceMkdirResult {
  ok?: boolean;
  path: string;
  name: string;
  error?: string;
}

/** Change the new-project default without switching workspaces. Empty restores ~/Projects. */
export async function saveProjectLocation(path: string): Promise<string> {
  const res = await fetch('/api/workspace/project-location', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  const json = await res.json() as { newProjectParent: string; error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json.newProjectParent;
}

// ── Folders ──────────────────────────────────────────────────────────────────

export interface WorkspaceFoldersResult {
  path: string;
  name: string;
  customName: boolean;
  folders: WorkspaceFolder[];
  /** The folder this change was about. */
  folder?: WorkspaceFolder;
}

/** What a folder brings with it when it joins. */
export interface WorkspaceFolderSummary {
  repositories: Array<{ name: string; branch: string }>;
  issues: { open: number; total: number; prefix?: string };
  memories: number;
  chats: number;
  instructions: string[];
}

/** A folder change the server refused, with a message written for the person. */
export class WorkspaceFolderApiError extends Error {
  constructor(message: string, readonly code: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'WorkspaceFolderApiError';
  }
}

async function sendFolderChange<T = WorkspaceFoldersResult>(method: string, route: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`/api/workspace/${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json() as T & { error?: string; code?: string; details?: Record<string, unknown> };
  if (!res.ok) throw new WorkspaceFolderApiError(json.error ?? `HTTP ${res.status}`, json.code ?? 'failed', json.details);
  return json;
}

/** `workspace` is the main folder to change; this window's workspace when left out. */
export const addWorkspaceFolder = (path: string, options: { replace?: boolean; workspace?: string } = {}) =>
  sendFolderChange('POST', 'folders', { path, ...options });
export const removeWorkspaceFolder = (id: string, workspace?: string) =>
  sendFolderChange('DELETE', 'folders', { id, workspace });
export const renameWorkspaceFolder = (id: string, name: string, workspace?: string) =>
  sendFolderChange('PATCH', 'folders', { id, name, workspace });
export const relocateWorkspaceFolder = (id: string, path: string, workspace?: string) =>
  sendFolderChange('PATCH', 'folders', { id, path, workspace });
export const renameWorkspace = (name: string, workspace?: string) =>
  sendFolderChange('PUT', 'name', { name, workspace });
/**
 * Swap the main folder for an added one. `path` in the result is the new main
 * folder: switch this window to it. Other windows hear `movedTo` on the event stream.
 */
export const makeWorkspaceMainFolder = (id: string, workspace?: string) =>
  sendFolderChange('PUT', 'main', { id, workspace });
/** Would this folder be accepted? Saves nothing. `others` are folders picked but not added yet. */
export const checkWorkspaceFolder = (
  path: string, options: { workspace?: string; others?: string[]; summary?: boolean; replace?: boolean; enclosing?: boolean } = {},
) => sendFolderChange<{ path: string; summary?: WorkspaceFolderSummary }>('POST', 'folders/check', { path, ...options });

/** List directories for the in-app workspace folder picker. */
export async function browseWorkspaceFolders(
  browsePath = '',
): Promise<WorkspaceBrowseResult> {
  const query = browsePath.trim()
    ? `?path=${encodeURIComponent(browsePath.trim())}`
    : '';
  const res = await fetch(`/api/workspace/browse${query}`, { cache: 'no-store' });
  const json = (await res.json()) as WorkspaceBrowseResult & { error?: string };
  if (!res.ok) {
    throw new Error(json.error ?? `HTTP ${res.status}`);
  }
  return json;
}

/** Create a subfolder under parentPath for the in-app workspace folder picker. */
export async function createWorkspaceSubfolder(
  parentPath: string,
  name: string,
): Promise<WorkspaceMkdirResult> {
  const res = await fetch('/api/workspace/mkdir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentPath, name }),
  });
  const json = (await res.json()) as WorkspaceMkdirResult & { error?: string };
  if (!res.ok) {
    throw new Error(json.error ?? `HTTP ${res.status}`);
  }
  return json;
}

/** Clone a repository without changing the active workspace. */
export async function cloneWorkspaceRepository(
  parentPath: string,
  name: string,
  remoteUrl: string,
): Promise<WorkspaceMkdirResult> {
  const res = await fetch('/api/workspace/clone', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentPath, name, remoteUrl }),
  });
  const json = await res.json() as WorkspaceMkdirResult;
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

/** Open the native folder picker and set workspace when a folder is chosen. */
export async function pickWorkspaceFolder(): Promise<WorkspacePickResult> {
  const res = await fetch('/api/workspace/pick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const json = (await res.json()) as WorkspacePickResult & { error?: string };
  if (!res.ok) {
    return {
      ok: false,
      cancelled: false,
      path: null,
      error: json.error ?? `HTTP ${res.status}`,
    };
  }
  return json;
}

/** Set workspace by absolute path (validated on server). */
export async function setWorkspacePath(absPath: string): Promise<WorkspaceInfo> {
  const res = await fetch('/api/workspace', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: absPath }),
  });
  const json = (await res.json()) as WorkspaceInfo & { error?: string };
  if (!res.ok) {
    throw new Error(json.error ?? `HTTP ${res.status}`);
  }
  return json;
}

/** Remove one path from the MRU list without changing the active workspace. */
export async function removeRecentWorkspace(
  absPath: string,
): Promise<WorkspaceRecentItem[]> {
  const res = await fetch('/api/workspace/recent', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: absPath }),
  });
  const json = (await res.json()) as { recent?: WorkspaceRecentItem[]; error?: string };
  if (!res.ok) {
    throw new Error(json.error ?? `HTTP ${res.status}`);
  }
  return json.recent ?? [];
}

/** Move a closed recent project into an existing parent folder. */
export async function moveRecentWorkspace(path: string, parentPath: string): Promise<string> {
  const res = await fetch('/api/workspace/move', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, parentPath }),
  });
  const json = await res.json() as { path?: string; error?: string };
  if (!res.ok || !json.path) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json.path;
}

/** What could not be carried over to the new location, as sentences to show. */
export interface RelocatedWorkspace {
  path: string;
  warnings: string[];
}

/** Point a project whose main folder is gone at where it is now. Nothing on disk moves. */
export async function relocateWorkspace(path: string, newPath: string): Promise<RelocatedWorkspace> {
  const res = await fetch('/api/workspace/locate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, newPath }),
  });
  const json = await res.json() as { path?: string; warnings?: string[]; error?: string };
  if (!res.ok || !json.path) throw new Error(json.error ?? `HTTP ${res.status}`);
  return { path: json.path, warnings: json.warnings ?? [] };
}
