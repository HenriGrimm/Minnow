/**
 * Let an added folder become a workspace's main folder: the checks, and what the
 * swap means for chats and settings. `makeMainFolder` in project-move.js runs it.
 *
 * Chats, groups, recents, panels, terminals and the workspace's profile follow
 * the workspace. Issues, memories, dev servers, the code index, saved commands
 * and secrets are stored under their folder's path and stay there.
 */

import path from 'node:path';
import { checkoutKey } from '../chats/checkout-identity.js';
import { readConfigJson, updateConfigJson } from '../config/store.js';
import { normalizeWorkspacePath } from '../config/validators.js';
import { swapMainFolder, updateRecords, WorkspaceFolderError } from './folders.js';
import { swapPanel } from './panel-paths.js';
import { chatBusy, hasLiveCopy, isBoardRow, keepsNothing, readWorkspaceChats, rebindChats } from './project-chats.js';
import { dedupeRecentPaths, normalizeWorkspacePathKey, readRecentPathsFromMeta, repointDefaultAfterMove } from './root.js';

/** @typedef {{ source: string, destination: string, sourceKey: string, projectId: string }} FolderSwap */

const at = folder => root => checkoutKey(root) === checkoutKey(folder);

/**
 * Refuse while a chat runs or depends on the old main folder.
 * @param {string} from @param {string} to the two folders' names
 */
export function assertChatsCanSwap(db, swap, from, to) {
  const refuse = (code, message) => { throw new WorkspaceFolderError(code, message, { path: swap.destination }); };
  const there = readWorkspaceChats(db, at(swap.destination));
  if (there.groups.length || there.chats.some(row => !keepsNothing(db, row))) {
    refuse('folder-has-chats', `${to} already has chats of its own, and they can't be mixed with this workspace's. Delete those chats first, or open ${to} as its own workspace.`);
  }
  const { chats, groups } = readWorkspaceChats(db, at(swap.source));
  if ([...chats, ...groups].some(isBoardRow)) {
    refuse('board', `This workspace has a saved board that belongs to ${from}. Delete the board first, then try again.`);
  }
  if (chats.some(hasLiveCopy)) {
    refuse('chat-worktree', `A chat works in its own copy of ${from}. Merge or discard that copy first, then try again.`);
  }
  if (chats.some(chatBusy(db))) {
    refuse('chats-busy', 'Chats in this workspace are still working. Stop them, answer what they are waiting for and pause their loops, then try again.');
  }
}

/** Only the workspace's own chats: a workspace inside the old main folder stays where it is. */
export function swapChats(db, swap) {
  rebindChats(db, root => at(swap.source)(root) ? swap.destination : root, () => swap.projectId);
}

/** Repeating it finds nothing left under the old main folder's key. */
export function configAfterSwap(meta, swap) {
  const { destination, sourceKey } = swap;
  const isOld = value => typeof value === 'string' && path.isAbsolute(value) && normalizeWorkspacePathKey(value) === sourceKey;
  const follow = (map, keyOf = normalizeWorkspacePathKey, change = row => row) => {
    const keys = Object.keys(map ?? {}).filter(isOld);
    if (!keys.length) return map;
    const next = { ...map, [keyOf(destination)]: change(map[keys[0]]) };
    for (const key of keys) delete next[key];
    return next;
  };
  const ws = { ...meta?.workspace };
  ws.recentPaths = dedupeRecentPaths(readRecentPathsFromMeta(meta).map(folder => isOld(folder) ? destination : folder));
  if (isOld(ws.path)) ws.path = destination;
  if (ws.filePanelByPath) ws.filePanelByPath = follow(ws.filePanelByPath, undefined, row => swapPanel(row, swap));
  if (ws.terminalByPath) ws.terminalByPath = follow(ws.terminalByPath);
  const next = { ...meta, workspace: ws };
  if (isOld(meta?.desktopWorkspace?.path)) next.desktopWorkspace = { ...meta.desktopWorkspace, path: destination };
  // Profiles keep the path's case and use forward slashes, unlike the maps above.
  if (meta?.workspaceProfiles) next.workspaceProfiles = follow(meta.workspaceProfiles, normalizeWorkspacePath);
  if (meta?.terminal?.workspaceShellProfiles) {
    next.terminal = { ...meta.terminal, workspaceShellProfiles: follow(meta.terminal.workspaceShellProfiles) };
  }
  return next;
}

/** Everything after the marker is written. Safe to repeat. */
export async function finishSwap(db, swap) {
  swapChats(db, swap);
  if (await readConfigJson('config.json')) await updateConfigJson('config.json', meta => configAfterSwap(meta, swap));
  await updateRecords(workspaces => swapMainFolder(workspaces, swap.source, swap.destination),
    [{ main: swap.source, movedTo: swap.destination }, { main: swap.destination }]);
  const { copyRouterAliases } = await import('../model-routers/store.js');
  await copyRouterAliases(swap.source, swap.destination)
    .catch(error => console.warn(`[workspace] The model pools of ${swap.source} could not be carried over: ${error.message}`));
  repointDefaultAfterMove(swap.source, swap.destination);
}
