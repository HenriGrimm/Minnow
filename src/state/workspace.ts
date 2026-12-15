/**
 * Client-side workspace root — synced from /api/workspace when npm start is running.
 */

import { fetchWorkspace, type WorkspaceFolder, type WorkspaceInfo, type WorkspaceRecentItem } from '../config/workspace-api';
import { workspacePathsEqual } from '../lib/normalize-workspace-path';
import { getViewWorkspacePath } from './view-workspace';
import { notifyPluginContextChanged } from '../plugins/events';

let workspacePath = '';
let workspaceLabel = '';
let workspaceIsDefault = true;
let workspaceRecent: WorkspaceRecentItem[] = [];
let workspaceFolders: WorkspaceFolder[] = [];
const listeners = new Set<() => void>();

export function subscribeWorkspace(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Absolute path of the AI workspace folder. */
export function getWorkspacePath(): string {
  return workspacePath;
}

/**
 * True when `targetPath` is already the folder this renderer is on.
 *
 * Bound Electron windows compare against `viewContext` (the window's real
 * folder). An unbound gate window is never a match, so the first pick still
 * retargets. Browser / tests fall back to the live `/api/workspace` path.
 */
export function isCurrentWindowWorkspace(targetPath: string): boolean {
  const trimmed = targetPath.trim();
  if (!trimmed) return true;
  const viewPath = getViewWorkspacePath();
  if (viewPath) return workspacePathsEqual(viewPath, trimmed);
  if (typeof window !== 'undefined' && window.minnow?.viewContext) return false;
  return workspacePathsEqual(getWorkspacePath(), trimmed);
}

/** Snapshot for callers that no-op a switch because this window is already on the folder. */
export function getCurrentWorkspaceInfo(): WorkspaceInfo {
  return {
    path: getWorkspacePath() || getViewWorkspacePath(),
    label: getWorkspaceLabel(),
    isDefault: isDefaultWorkspace(),
    folders: workspaceFolders,
  };
}

/** Folder basename for compact UI. */
export function getWorkspaceLabel(): string {
  return workspaceLabel;
}

/**
 * What names the main folder's own things, such as its issue numbers. With added
 * folders each folder goes by its own name, so the main one is not the workspace's.
 */
export function getMainFolderLabel(): string {
  return workspaceFolders.length > 1 ? workspaceFolders[0]?.name || workspaceLabel : workspaceLabel;
}

/** True when workspace equals the Minnow app directory. */
/** A workspace's name by its main folder's path: its own name when it has one, else the folder's. */
export function workspaceNameForPath(path: string | null | undefined): string {
  const target = path?.trim();
  if (!target) return '';
  if (workspacePathsEqual(target, workspacePath) && workspaceLabel) return workspaceLabel;
  return workspaceRecent.find((item) => workspacePathsEqual(item.path, target))?.label
    || target.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean).at(-1) || '';
}

/** How many folders the workspace with this main folder covers. */
export function workspaceFolderCount(path: string | null | undefined): number {
  const target = path?.trim() ?? '';
  if (workspacePathsEqual(target, workspacePath)) return Math.max(1, workspaceFolders.length);
  return workspaceRecent.find((item) => workspacePathsEqual(item.path, target))?.folderCount ?? 1;
}

export function isDefaultWorkspace(): boolean {
  return workspaceIsDefault;
}

function applyWorkspaceInfo(info: WorkspaceInfo): void {
  const previousPath = workspacePath;
  workspacePath = info.path ?? '';
  workspaceLabel = info.label ?? '';
  workspaceIsDefault = info.isDefault === true;
  // A reply without folders (a switch) keeps none until the next full read.
  if (info.folders) workspaceFolders = info.folders;
  else if (previousPath !== workspacePath) workspaceFolders = [];
  for (const listener of listeners) listener();
  notifyPluginContextChanged();
  if (Array.isArray(info.recent)) {
    workspaceRecent = info.recent;
  }
  if (info.scratchPath?.trim()) {
    void import('../state/sessions').then((m) =>
      m.migrateScratchWorkspacePathsForLoadedSession(info.scratchPath!.trim()),
    );
  }
}

/** Folders as last read from the server, the main one first. Use `state/workspace-folders` to work with them. */
export function getLoadedWorkspaceFolders(): readonly WorkspaceFolder[] {
  return workspaceFolders;
}

/** MRU rows last seen from GET/PUT workspace (instant workspace menu paint). */
export function getWorkspaceRecentItems(): readonly WorkspaceRecentItem[] {
  return workspaceRecent;
}

/** Load workspace from server; leaves prior values if unavailable. */
export async function loadWorkspaceFromServer(): Promise<WorkspaceInfo | null> {
  const info = await fetchWorkspace();
  if (!info?.path) return null;
  applyWorkspaceInfo(info);
  return info;
}

/** Update in-memory workspace after a successful pick or PUT. */
export function setWorkspaceFromServer(info: WorkspaceInfo): void {
  applyWorkspaceInfo(info);
}

/** Take the name and folders from a folder change, keeping everything else. */
export function applyWorkspaceFolders(result: { path: string; name: string; customName: boolean; folders: WorkspaceFolder[] }): void {
  if (!workspacePathsEqual(result.path, workspacePath)) return;
  applyWorkspaceInfo({ path: workspacePath, label: result.name, customName: result.customName, isDefault: workspaceIsDefault, folders: result.folders });
}

/** Test helper — reset module state. */
export function resetWorkspaceStateForTests(): void {
  workspacePath = '';
  workspaceLabel = '';
  workspaceIsDefault = true;
  workspaceRecent = [];
  workspaceFolders = [];
}
