/** /api/worktree — list Git worktrees and manage chat checkouts. */

import {
  createChatWorktree,
  enableChatWorktree,
  listWorktrees,
  removeChatWorktree,
  refreshChatWorktreeDependencies,
  prepareChatWorktreeEnvironment,
} from './worktree-ops.js';
import { copyFolder, folderCopiesStatus, removeCheckouts } from './folder-copies.js';
import { describeFolders, readSharedChoice, saveSharedChoice } from './folder-plan.js';
import { MIRROR_MANIFEST } from './worktree-manifest.js';
import { validateAllowedWorkspaceRoot } from '../chats-workspace/paths.js';
import { getEffectiveWorkspaceRoot, runWithToolContext } from '../runtime/path-access.js';
import { mergeChatWorktree, mergeCheckouts } from './merge-chat.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getChatWorktreePath, isPathUnderWorktreesRoot } from './paths.js';

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const ids = (value) => {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || !id)) throw new Error('Choose folders from this workspace');
  return value;
};

/** The main folder (`cwd`) and one of its checkouts, both allowed on their own. */
async function checkoutOf(a) {
  if (typeof a.checkout !== 'string' || !path.isAbsolute(a.checkout)) throw new Error('checkout is required');
  const main = getEffectiveWorkspaceRoot();
  // A checkout deleted outside Minnow can still have copies to clean up.
  const exists = await fs.stat(a.checkout).then(() => true, () => false);
  const checkout = exists || !isPathUnderWorktreesRoot(a.checkout) ? await validateAllowedWorkspaceRoot(a.checkout) : path.resolve(a.checkout);
  return { main, checkout };
}

const OPS = {
  // Which folders a new worktree chat copies, and the choice it starts with.
  own_copies: async (a) => {
    const main = getEffectiveWorkspaceRoot();
    const facts = await describeFolders(main);
    if (!facts.folders.length) return { ok: true, main: { branch: '' }, folders: [] };
    const shared = new Set(await readSharedChoice(main, typeof a.chatId === 'string' ? a.chatId : ''));
    return { ok: true, main: { branch: facts.main.repos.length === 1 ? facts.main.repos[0].branch : '', git: facts.main.repos.length > 0 },
      folders: facts.folders.map(({ id, name, branch, canCopy, reason }) => ({ id, name, branch, canCopy, copy: canCopy && !shared.has(id), ...(reason ? { reason } : {}) })) };
  },
  set_own_copies: async (a) => {
    await saveSharedChoice(getEffectiveWorkspaceRoot(), typeof a.chatId === 'string' ? a.chatId : '', ids(a.shared));
    return { ok: true };
  },
  // A worktree chat's checkouts: one per repository, plus the folders it shares.
  folder_copies: async (a) => { const { main, checkout } = await checkoutOf(a); return folderCopiesStatus(main, checkout); },
  copy_folder: async (a) => copyFolder({ ...await checkoutOf(a), folderId: String(a.folderId ?? '') }),
  merge_copies: async (a) => mergeCheckouts({ ...await checkoutOf(a), keepWorktree: true, ...(a.repos === undefined ? {} : { repos: ids(a.repos) }) }),
  remove_copies: async (a) => removeCheckouts({ ...await checkoutOf(a), discard: a.discard === true, ...(a.folders === undefined ? {} : { folders: ids(a.folders) }) }),
  enable_chat: (a) => enableChatWorktree(a),
  prepare_chat: async (a) => {
    if (typeof a.chatId !== 'string' || !a.chatId.trim()) throw new Error('chatId is required');
    const root = getChatWorktreePath(a.chatId);
    // A mirrored multi-repo worktree has a manifest instead of a `.git`.
    await fs.access(path.join(root, '.git')).catch(() => fs.access(path.join(root, MIRROR_MANIFEST)));
    const environment = await prepareChatWorktreeEnvironment(root);
    if (!environment.ok) throw new Error(`Worktree kept. ${environment.failed.map(item => item.reason).join(' ')} Retry setup after repairing the local environment.`);
    const result = await refreshChatWorktreeDependencies(root);
    return { ok: result.failed.length === 0, ...result, error: result.failed.length ? `Dependency install failed: ${result.failed.join(', ')}. The worktree has been kept.` : undefined };
  },
  merge_chat: (a) => mergeChatWorktree(a),
  list: () => listWorktrees(),
  create_chat: (a) => createChatWorktree(a),
  remove_chat: (a) => removeChatWorktree(a),
};

export async function handleWorktreeRequest(req, res, pathname) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return true;
  }
  if (pathname !== '/api/worktree' || req.method !== 'POST') {
    if (pathname.startsWith('/api/worktree')) {
      sendJson(res, 404, { error: 'Not found' });
      return true;
    }
    return false;
  }
  try {
    const body = await readJsonBody(req);
    const op = typeof body?.op === 'string' ? body.op : '';
    const handler = OPS[op];
    if (!handler) {
      sendJson(res, 400, { error: `Unknown worktree op: ${op || '(none)'}` });
      return true;
    }
    let result;
    if (body.cwd !== undefined) {
      const cwd = await validateAllowedWorkspaceRoot(body.cwd);
      result = await runWithToolContext(() => handler(body ?? {}), { workspaceRoot: cwd });
    } else result = await handler(body ?? {});
    sendJson(res, result?.ok === false ? 200 : 200, result);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 400, { ok: false, error: message });
    return true;
  }
}

/** Vite connect middleware factory. */
export function createWorktreeMiddleware() {
  return async (req, res, next) => {
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    if (!parsed.pathname.startsWith('/api/worktree')) {
      next();
      return;
    }
    const handled = await handleWorktreeRequest(req, res, parsed.pathname);
    if (!handled) next();
  };
}
