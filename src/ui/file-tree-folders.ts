/**
 * The folders the file tree shows.
 *
 * With one folder the tree is that folder's contents, as it always was. With
 * several, each is a section: the main folder keeps its relative tree paths
 * (section path `.`), an added one uses its absolute path as the prefix, so the
 * same `src/index.ts` in two folders never shares a key.
 */

import { getWorkspacePath } from '../state/workspace';
import { folderTreeKey, getWorkspaceFolders, toWorkspaceFilePath, type WorkspaceFolder } from '../state/workspace-folders';
import { getFileTreeListingWorkspaceRoot } from './file-tree-listing-root';
import { isAncestorPath, normalizeTreePath } from './file-tree-path';

export interface TreeFolder extends WorkspaceFolder {
  /** Tree path of the section itself. */
  key: string;
  /** In a worktree view: this folder has no copy of its own, so edits reach the live one. */
  shared?: boolean;
}

/** Folders beside a worktree differ from the workspace's: some have their own copy there. */
let checkout: { root: string; folders: TreeFolder[] } | null = null;

const withKey = (folder: WorkspaceFolder & { shared?: boolean }): TreeFolder => ({ ...folder, key: folderTreeKey(folder) });

/** Every section, main first; empty with a single folder. */
export function getTreeFolders(): TreeFolder[] {
  const root = getFileTreeListingWorkspaceRoot();
  const folders = !root ? getWorkspaceFolders().map(withKey) : checkout?.root === root ? checkout.folders : [];
  return folders.length > 1 ? folders : [];
}

/** Read the folders beside the worktree the tree lists. Cheap when there is nothing to read. */
export async function loadTreeFolders(): Promise<void> {
  const root = getFileTreeListingWorkspaceRoot();
  if (!root || getWorkspaceFolders().length < 2) { checkout = null; return; }
  try {
    const response = await fetch(`/api/workspace/folders?checkout=${encodeURIComponent(root)}`, { cache: 'no-store' });
    const body = await response.json() as { folders?: Array<WorkspaceFolder & { shared?: boolean }> };
    if (root !== getFileTreeListingWorkspaceRoot()) return;
    checkout = { root, folders: (response.ok ? body.folders ?? [] : []).map(withKey) };
  } catch {
    if (root === getFileTreeListingWorkspaceRoot()) checkout = { root, folders: [] };
  }
}

/** The section a tree path is in, or undefined with a single folder. */
export function treeFolderOf(path: string): TreeFolder | undefined {
  const folders = getTreeFolders();
  const norm = normalizeTreePath(path);
  return folders.find((folder) => !folder.isMain && isAncestorPath(folder.key, norm))
    ?? (isAbsoluteTreePath(norm) ? undefined : folders.find((folder) => folder.isMain));
}

export function isAbsoluteTreePath(path: string): boolean {
  return /^(?:[a-zA-Z]:\/|\/)/.test(path);
}

/** True for a section itself, which is a workspace folder rather than something in one. */
export function isTreeFolderRoot(path: string): boolean {
  return getTreeFolders().some((folder) => folder.key === path);
}

/** A tree path below its section: `src/a.ts` for `D:/work/api/src/a.ts`. */
export function pathInTreeFolder(path: string): string {
  const folder = treeFolderOf(path);
  if (!folder || folder.isMain) return path;
  return path === folder.key ? '.' : path.slice(folder.key.length + 1);
}

/** Root of the added folder holding this path, or undefined in the main folder and outside the tree. */
export function addedFolderRootFor(path: string): string | undefined {
  const folder = isAbsoluteTreePath(path) ? treeFolderOf(path) : undefined;
  return folder && !folder.isMain ? folder.path : undefined;
}

/** False for a path left over from a folder that is no longer shown. */
export function isInTree(path: string): boolean {
  return !isAbsoluteTreePath(path) || Boolean(treeFolderOf(path));
}

/** Turn a path from a tool call (`@api/src`, absolute or relative) into the tree's own spelling. */
export function treePathFromTool(path: string): string {
  const alias = /^@([^\\/]+)(?:[\\/](.*))?$/.exec(path);
  const folder = alias && getTreeFolders().find((candidate) => !candidate.isMain && candidate.id === alias[1]!.toLowerCase());
  if (folder) return normalizeTreePath(alias[2] ? `${folder.key}/${alias[2]}` : folder.key);
  const root = getFileTreeListingWorkspaceRoot();
  const norm = normalizeTreePath(path);
  if (!root) return getWorkspacePath() ? normalizeTreePath(toWorkspaceFilePath(norm)) : norm;
  const base = normalizeTreePath(root);
  return norm.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? norm.slice(base.length + 1) : norm;
}

export function resetTreeFoldersForTests(): void {
  checkout = null;
}
