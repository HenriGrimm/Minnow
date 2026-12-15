import fs from 'node:fs';
import { foldersBeside } from '../workspace/checkout-folders.js';
import { verifyFolderCopies } from '../worktree/folder-copies.js';
import { locateFolderCopies } from '../worktree/worktree-manifest.js';
import { ChatContractError } from './contracts.js';

/** @typedef {{ workspacePath?: string, worktreeRoot?: string }} ChatCheckout */

/**
 * The added folders one chat works in: its own copies, and the live folders it
 * shares with every other chat.
 * @param {ChatCheckout} chat
 */
export function resolveChatFolders(chat) {
  const main = chat?.workspacePath?.trim();
  return main ? foldersBeside(main, chat.worktreeRoot?.trim()) : [];
}

/**
 * Refuse a turn when one of the chat's own copies is gone or damaged.
 * @param {ChatCheckout} chat
 */
export async function verifyChatFolders(chat) {
  const main = chat?.workspacePath?.trim(), checkout = chat?.worktreeRoot?.trim();
  if (!main || !checkout) return;
  try { await verifyFolderCopies(main, checkout); }
  catch (error) { throw new ChatContractError('workspace_denied', error.message, { retryable: true }); }
}

/** True while any copy made for this chat's checkout is still on disk. */
export function hasFolderCopies(chat) {
  const { container, manifest, damaged } = locateFolderCopies(chat.workspacePath, chat.worktreeRoot);
  return Boolean(manifest || damaged) && fs.existsSync(container);
}
