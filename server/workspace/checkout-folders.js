/**
 * The added folders to use beside a given checkout of the main folder.
 *
 * On the workspace's own checkout they are the folders themselves. In a worktree
 * some may have their own copy; the rest are the live folders every other chat
 * also uses, marked `shared` so changes there ask first.
 */

import { getEffectiveAddedFolders, getEffectiveWorkspaceRoot, getRequestWorkspaceRoot } from '../runtime/path-access.js';
import { copyPath, locateFolderCopies } from '../worktree/worktree-manifest.js';
import { getAddedFolders } from './folders.js';
import { normalizeWorkspacePathKey } from './safe-path.js';

const same = (a, b) => normalizeWorkspacePathKey(a) === normalizeWorkspacePathKey(b);

/**
 * Asked on every tool call, so the manifest read behind it is cached by file
 * stamp. When a checkout's copies can't be read it has no added folders at all:
 * handing back the live ones would let edits meant for a copy land in them.
 * @param {string} main the workspace's main folder
 * @param {string} [checkout] a worktree of it
 * @returns {import('./folders.js').WorkspaceFolder[]}
 */
export function foldersBeside(main, checkout) {
  const folders = getAddedFolders(main);
  if (!folders.length || !checkout || same(checkout, main)) return folders;
  const { container, manifest, damaged } = locateFolderCopies(main, checkout);
  if (damaged) return [];
  const copies = new Map((manifest?.folders ?? []).map((row) => [row.id, copyPath(container, row, checkout)]));
  return folders.map((folder) => copies.has(folder.id)
    ? { ...folder, path: copies.get(folder.id), shared: false }
    : { ...folder, shared: true });
}

/**
 * The same, for a root named on its own: the current call's, a workspace's main
 * folder, or a worktree the requesting view is looking at.
 * @param {string} root
 */
export function foldersForRoot(root) {
  if (same(root, getEffectiveWorkspaceRoot())) {
    const current = getEffectiveAddedFolders();
    if (current.length) return current;
  }
  const own = getAddedFolders(root);
  return own.length ? own : foldersBeside(getRequestWorkspaceRoot(), root);
}
