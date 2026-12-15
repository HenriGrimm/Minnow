/**
 * The folders of this window's workspace.
 *
 * Everything that asks "is this in the workspace", "which folder is this in" or
 * "what should this path be called" goes through here, so the answer is the same
 * in the file tree, tabs, Source Control, Issues and Brain.
 *
 * Path forms:
 * - A file in the main folder is named by its relative path, as it always was.
 * - A file in an added folder is named by its absolute path (forward slashes).
 * - People see `folder › path` for added folders.
 */

import { StreamEventSource } from '../api/stream-event-source';
import type { WorkspaceFolder } from '../config/workspace-api';
import { normalizeWorkspacePath, relativeWorkspacePath, workspacePathsEqual } from '../lib/normalize-workspace-path';
import { getLoadedWorkspaceFolders, getWorkspacePath, loadWorkspaceFromServer, subscribeWorkspace } from './workspace';

export type { WorkspaceFolder } from '../config/workspace-api';
export const MAIN_FOLDER_ID = '.';

const isAbsolute = (path: string) => /^(?:[a-zA-Z]:[\\/]|[\\/])/.test(path);
const slashed = (path: string) => path.replace(/\\/g, '/');

/** The main folder first, then the added ones. Never empty once a workspace is open. */
export function getWorkspaceFolders(): readonly WorkspaceFolder[] {
  const loaded = getLoadedWorkspaceFolders();
  if (loaded.length) return loaded;
  const path = getWorkspacePath();
  return path ? [{ id: MAIN_FOLDER_ID, name: slashed(path).split('/').filter(Boolean).pop() ?? path, path, isMain: true }] : [];
}

export function getAddedWorkspaceFolders(): WorkspaceFolder[] {
  return getWorkspaceFolders().filter((folder) => !folder.isMain);
}

/** Folder controls are shown only when this is true, so a one-folder workspace looks as it always did. */
export function hasSeveralFolders(): boolean {
  return getWorkspaceFolders().length > 1;
}

export function getWorkspaceFolder(id: string): WorkspaceFolder | undefined {
  return getWorkspaceFolders().find((folder) => folder.id === id);
}

/** The folder holding `path` (absolute, or relative to the main folder), or null outside the workspace. */
export function folderForPath(path: string): WorkspaceFolder | null {
  const folders = getWorkspaceFolders();
  if (!isAbsolute(path)) return folders[0] ?? null;
  let best: WorkspaceFolder | null = null;
  for (const folder of folders) {
    if (relativeWorkspacePath(folder.path, path) !== null && (!best || folder.path.length > best.path.length)) best = folder;
  }
  return best;
}

/** The name of the added folder holding `path`; undefined in the main folder or outside the workspace. */
export function addedFolderName(path: string): string | undefined {
  const folder = isAbsolute(path) ? folderForPath(path) : null;
  return folder && !folder.isMain ? folder.name : undefined;
}

/** True when `path` is one of the workspace's folders. Records (issues, memories) are stored under these. */
export function isWorkspaceFolderPath(path: string | null | undefined): boolean {
  return Boolean(path) && getWorkspaceFolders().some((folder) => workspacePathsEqual(folder.path, path!));
}

/** The folder whose own path is `path`. */
export function folderAtPath(path: string | null | undefined): WorkspaceFolder | undefined {
  return path ? getWorkspaceFolders().find((folder) => workspacePathsEqual(folder.path, path)) : undefined;
}

/** A path in the form the app stores and sends: relative in the main folder, absolute elsewhere. */
export function toWorkspaceFilePath(path: string): string {
  if (!isAbsolute(path)) return slashed(path);
  const folder = folderForPath(path);
  if (!folder) return slashed(path);
  const relative = relativeWorkspacePath(folder.path, path)!;
  // Rebuilt from the folder's own path, so one file never has two spellings.
  return folder.isMain ? relative : relative === '.' ? folderTreeKey(folder) : `${folderTreeKey(folder)}/${relative}`;
}

/** The path that stands for a folder itself in the file tree: `.` for the main one. */
export function folderTreeKey(folder: Pick<WorkspaceFolder, 'isMain' | 'path'>): string {
  return folder.isMain ? '.' : slashed(folder.path).replace(/\/+$/, '');
}

/** A path as shown to people: `src/a.ts`, or `api › src/a.ts` in an added folder. */
export function describeWorkspacePath(path: string): string {
  const folder = folderForPath(path);
  if (!folder || !isAbsolute(path)) return slashed(path);
  const relative = relativeWorkspacePath(folder.path, path);
  if (folder.isMain) return relative ?? slashed(path);
  return relative === '.' ? folder.name : `${folder.name} › ${relative}`;
}

// ── Changes ──────────────────────────────────────────────────────────────────

const listeners = new Set<() => void>();
let signature = '';

const describe = () => JSON.stringify([normalizeWorkspacePath(getWorkspacePath()),
  getLoadedWorkspaceFolders().map((folder) => [folder.id, folder.name, folder.path, folder.exists])]);

subscribeWorkspace(() => {
  const next = describe();
  if (next === signature) return;
  signature = next;
  for (const listener of [...listeners]) listener();
});

/** Called when a folder is added, removed, renamed, moved or goes missing, or the workspace changes. */
export function subscribeWorkspaceFolders(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Follow changes made in other windows. The event only names a workspace; the
 * list itself is always read from the server. `onMoved` hears that this
 * workspace now has another main folder.
 */
/** Fired on `window` when any workspace's folders, name or main folder changed. */
export const WORKSPACES_CHANGED_EVENT = 'minnow:workspaces-changed';

export function followWorkspaceFolderChanges(onMoved: (path: string) => void): () => void {
  const source = new StreamEventSource('/api/workspace/events');
  let opened = false;
  const reload = () => void loadWorkspaceFromServer();
  // A dropped connection may have missed a change.
  source.onopen = () => { if (opened) reload(); opened = true; };
  source.onmessage = (event) => {
    try {
      const { workspace, movedTo } = JSON.parse(event.data) as { workspace?: string; movedTo?: string };
      // Lists of workspaces show names, folder counts and paths that may have changed.
      window.dispatchEvent(new CustomEvent(WORKSPACES_CHANGED_EVENT));
      if (!workspace || !workspacePathsEqual(workspace, getWorkspacePath())) return;
      if (movedTo) onMoved(movedTo);
      else reload();
    } catch { /* ignore malformed event data */ }
  };
  return () => source.close();
}
