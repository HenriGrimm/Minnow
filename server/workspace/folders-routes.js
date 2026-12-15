/**
 * /api/workspace/folders, /main, /name and /events — which folders a workspace covers.
 *
 * Adding a folder widens what agents may touch without asking, so every change
 * needs a person at the desktop: the loopback listener and the host session. A
 * paired phone, a chat and a plugin can only read the list.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateAllowedWorkspaceRoot } from '../chats-workspace/paths.js';
import { getRequestIngress } from '../network/ingress.js';
import { getRequestWorkspaceRoot } from '../runtime/path-access.js';
import {
  addWorkspaceFolder,
  describeWorkspace,
  getAddedFolders,
  getWorkspaceName,
  getWorkspaceRecord,
  isInsideFolder,
  onWorkspaceFoldersChanged,
  relocateWorkspaceFolder,
  removeWorkspaceFolder,
  renameWorkspace,
  renameWorkspaceFolder,
  validateWorkspaceFolder,
  WorkspaceFolderError,
} from './folders.js';
import { foldersForRoot } from './checkout-folders.js';
import { summarizeFolder } from './folder-summary.js';
import { makeMainFolder, projectMoveBlocks } from './project-move.js';
import { invalidateWorkspaceRepos } from './repos.js';
import { validateWorkspacePath } from './root.js';

/** @type {Set<(change: { workspace: string, movedTo?: string }) => void>} */
const viewers = new Set();

onWorkspaceFoldersChanged(({ main, movedTo }) => {
  invalidateWorkspaceRepos(main);
  for (const send of [...viewers]) send({ workspace: main, ...(movedTo ? { movedTo } : {}) });
});

/** Names and folder counts for a list of `{ path, label }` rows. */
export function withWorkspaceNames(rows) {
  return rows.map((row) => ({ ...row, label: getWorkspaceName(row.path), folderCount: getAddedFolders(row.path).length + 1,
    folderPaths: [row.path, ...getAddedFolders(row.path).map((folder) => folder.path)] }));
}

/** Tell every open window which workspace changed. They read the new list themselves. */
export function streamWorkspaceChanges(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const write = (text) => {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > 64 * 1024) { res.destroy(); return; }
    res.write(text);
  };
  const send = (change) => write(`data: ${JSON.stringify(change)}\n\n`);
  viewers.add(send);
  write(': open\n\n');
  const heartbeat = setInterval(() => write(': ping\n\n'), 15_000);
  heartbeat.unref?.();
  res.once('close', () => { clearInterval(heartbeat); viewers.delete(send); });
}

/** The repository around a path that may not exist yet, else the folder it would be in. */
async function enclosingProject(target) {
  if (!path.isAbsolute(target)) return '';
  let dir = path.resolve(target);
  while (!(await fs.stat(dir).then((stat) => stat.isDirectory(), () => false))) {
    if (path.dirname(dir) === dir) return '';
    dir = path.dirname(dir);
  }
  const home = os.homedir();
  for (let at = dir; path.dirname(at) !== at && !isInsideFolder(home, at); at = path.dirname(at)) {
    if (await fs.stat(path.join(at, '.git')).then(() => true, () => false)) return at;
  }
  // Without a repository, a personal folder such as Documents is too broad to suggest.
  return isInsideFolder(home, dir) || path.dirname(dir) === home ? '' : dir;
}

const CHANGES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {string} pathname
 * @param {URLSearchParams} searchParams
 * @param {{ readJsonBody: Function, sendJson: Function }} http
 */
export async function handleWorkspaceFoldersRequest(req, res, pathname, searchParams, { readJsonBody, sendJson }) {
  if (pathname === '/api/workspace/folders' && req.method === 'GET') {
    const workspace = getRequestWorkspaceRoot();
    const described = await describeWorkspace(workspace);
    const requested = searchParams.get('checkout');
    if (requested) {
      // A worktree view: the main folder is the worktree, and some added folders may have a copy in it.
      const checkout = await validateAllowedWorkspaceRoot(requested);
      const beside = foldersForRoot(checkout);
      described.folders = [{ ...described.folders[0], path: checkout, exists: true },
        ...await Promise.all(beside.map(async (folder) => ({ ...folder, exists: await fs.stat(folder.path).then((stat) => stat.isDirectory(), () => false) })))];
    }
    sendJson(res, 200, { ok: true, path: workspace, ...described });
    return true;
  }
  if (!CHANGES.has(req.method ?? '')) return false;
  if (getRequestIngress(req) !== 'loopback' || req.minnowAuth?.kind !== 'host') {
    sendJson(res, 403, { error: 'Workspace folders can only be changed on the computer running Minnow.', code: 'host-only' });
    return true;
  }
  try {
    const body = await readJsonBody(req);
    const main = typeof body?.workspace === 'string' && body.workspace.trim()
      ? await validateWorkspacePath(body.workspace) : getRequestWorkspaceRoot();
    for (const candidate of [main, body?.path]) {
      if (typeof candidate === 'string' && candidate.trim() && projectMoveBlocks(candidate)) {
        throw new WorkspaceFolderError('moving', 'This folder is being moved. Try again when the move finishes.');
      }
    }
    const reply = async (extra) => sendJson(res, 200, { ok: true, path: main, ...await describeWorkspace(main), ...extra });

    if (pathname === '/api/workspace/folders/check' && req.method === 'POST') {
      // The setup form checks each pick against the ones above it before anything is saved.
      const picked = Array.isArray(body?.others) ? body.others.filter((value) => typeof value === 'string' && value.trim()) : [];
      const current = getWorkspaceRecord(main)?.folders ?? [];
      const folders = [
        ...(body?.replace === true ? current.filter((row) => !isInsideFolder(row.path, path.resolve(String(body.path)))) : current),
        ...picked.map((value, index) => ({ id: `picked-${index}`, path: value })),
      ];
      // An approval names a file; what is worth adding is the project around it.
      const wanted = body?.enclosing === true ? await enclosingProject(String(body?.path ?? '')) : body?.path;
      const folder = await validateWorkspaceFolder(main, wanted, { record: { folders, removed: [] } });
      sendJson(res, 200, { ok: true, path: folder, ...(body?.summary === true ? { summary: await summarizeFolder(folder) } : {}) });
      return true;
    }
    if (pathname === '/api/workspace/name' && req.method === 'PUT') {
      await renameWorkspace(main, body?.name);
      await reply({});
      return true;
    }
    if (pathname === '/api/workspace/main' && req.method === 'PUT') {
      const { path: next } = await makeMainFolder(main, body?.id);
      sendJson(res, 200, { ok: true, path: next, ...await describeWorkspace(next) });
      return true;
    }
    if (pathname !== '/api/workspace/folders') return false;
    if (req.method === 'POST') {
      await reply({ folder: await addWorkspaceFolder(main, body?.path, { replace: body?.replace === true }) });
      return true;
    }
    if (req.method === 'DELETE') {
      await reply({ folder: await removeWorkspaceFolder(main, body?.id) });
      return true;
    }
    if (req.method === 'PATCH') {
      const folder = typeof body?.path === 'string'
        ? await relocateWorkspaceFolder(main, body?.id, body.path)
        : await renameWorkspaceFolder(main, body?.id, body?.name);
      await reply({ folder });
      return true;
    }
    return false;
  } catch (error) {
    if (!(error instanceof WorkspaceFolderError)) throw error;
    sendJson(res, error.code === 'unknown-folder' ? 404 : 409, { error: error.message, code: error.code, details: error.details ?? {} });
    return true;
  }
}
