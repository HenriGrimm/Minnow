/**
 * Workspace folders — the set of directories one workspace covers.
 *
 * A workspace is one **main folder** plus any number of **added folders**. The
 * main folder's path stays the workspace's identity everywhere (chats, config
 * maps, windows, issue keys), so a workspace with no record here behaves exactly
 * as it did before folders could be added. `~/.minnow/workspaces.json` holds a
 * row only once a workspace has a custom name or an added folder.
 *
 * Rules the rest of the server relies on:
 * - A bare relative path always means the main folder. It never falls through to
 *   another folder: the same `src/index.ts` in two folders must not turn an edit
 *   into a write to the wrong file.
 * - Added folders are addressed by absolute path, or by the `@id/…` alias.
 * - Folder ids are permanent. A removed folder's id is remembered, so adding the
 *   same path again restores everything that referred to it.
 * - Requests never carry the folder list. They name the main folder and the
 *   server looks the rest up here, so a request cannot widen its own access.
 *
 * Reads are synchronous because `resolveSafePath` is. The file is cached and
 * re-read only when its stamp changes.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getMinnowHome, onMinnowHomeReset } from '../config/home.js';
import { readConfigJson, updateConfigJson } from '../config/store.js';
import { isPlaceholderWorkspacePath, workspaceLabel } from './root.js';
import { isResolvedPathUnderRoot, normalizeWorkspacePathKey, realpathForBoundaryCheck } from './safe-path.js';

export const WORKSPACES_FILE = 'workspaces.json';
export const MAIN_FOLDER_ID = '.';
const RECORD_VERSION = 1;
/** Another process (a second host on the same home) may write the file. */
const RESTAT_MS = 400;
const MAX_NAME_LENGTH = 80;
const MAX_ID_LENGTH = 40;
const MAX_REMOVED = 200;
/** Folder ids become directory names in worktree containers. */
const RESERVED_IDS = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/**
 * @typedef {{ id: string, path: string, name?: string, addedAt?: number }} FolderRow
 * @typedef {{ main: string, name?: string, folders: FolderRow[], removed: FolderRow[] }} WorkspaceRecord
 * @typedef {{ id: string, name: string, path: string, isMain: boolean, shared?: boolean }} WorkspaceFolder
 */

/** A refusal the UI turns into a sentence and a next step. */
export class WorkspaceFolderError extends Error {
  /** @param {string} code @param {string} message @param {Record<string, unknown>} [details] */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'WorkspaceFolderError';
    this.code = code;
    this.details = details;
  }
}

// ── Reading ──────────────────────────────────────────────────────────────────

let cache = { file: '', stamp: '', checkedAt: 0, workspaces: /** @type {Map<string, WorkspaceRecord>} */ (new Map()) };
onMinnowHomeReset?.(() => { cache = { file: '', stamp: '', checkedAt: 0, workspaces: new Map() }; });

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** @param {unknown} value @returns {FolderRow | null} */
function readRow(value) {
  if (!value || typeof value !== 'object') return null;
  const id = text(value.id), folderPath = text(value.path);
  if (!id || id === MAIN_FOLDER_ID || /[\\/]/.test(id) || !folderPath || !path.isAbsolute(folderPath)) return null;
  const name = text(value.name);
  return {
    id, path: path.resolve(folderPath), ...(name ? { name } : {}),
    ...(Number.isFinite(value.addedAt) ? { addedAt: value.addedAt } : {}),
  };
}

/** @param {unknown} list */
function readRows(list) {
  const ids = new Set(), rows = [];
  for (const value of Array.isArray(list) ? list : []) {
    const row = readRow(value);
    if (!row || ids.has(row.id.toLowerCase())) continue;
    ids.add(row.id.toLowerCase());
    rows.push(row);
  }
  return rows;
}

/** Tolerant: one bad row must not hide the others, or the rest of the workspaces. */
export function normalizeWorkspacesFile(raw) {
  const workspaces = new Map();
  const source = raw && typeof raw === 'object' && raw.workspaces && typeof raw.workspaces === 'object' ? raw.workspaces : {};
  for (const value of Object.values(source)) {
    const main = text(value?.main);
    if (!main || !path.isAbsolute(main)) continue;
    const folders = readRows(value.folders);
    const live = new Set(folders.map((row) => row.id.toLowerCase()));
    const name = text(value.name);
    workspaces.set(normalizeWorkspacePathKey(main), {
      main: path.resolve(main), ...(name ? { name } : {}), folders,
      removed: readRows(value.removed).filter((row) => !live.has(row.id.toLowerCase())),
    });
  }
  return workspaces;
}

function load() {
  const file = path.join(getMinnowHome(), WORKSPACES_FILE);
  const now = Date.now();
  if (cache.file === file && now - cache.checkedAt < RESTAT_MS) return cache.workspaces;
  let stamp = 'missing';
  try {
    const stat = fs.statSync(file);
    stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  } catch { /* No record: every workspace is a single folder. */ }
  if (cache.file === file && cache.stamp === stamp) {
    cache.checkedAt = now;
    return cache.workspaces;
  }
  let workspaces = new Map();
  if (stamp !== 'missing') {
    try {
      workspaces = normalizeWorkspacesFile(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (error) {
      console.warn(`[workspace] ${WORKSPACES_FILE} could not be read: ${error instanceof Error ? error.message : error}`);
    }
  }
  cache = { file, stamp, checkedAt: now, workspaces };
  return workspaces;
}

/** @param {string} main @returns {WorkspaceRecord | null} */
export function getWorkspaceRecord(main) {
  const workspaces = load();
  if (!workspaces.size || !text(main)) return null;
  return workspaces.get(normalizeWorkspacePathKey(main)) ?? null;
}

/** Every workspace that has a record (a name or added folders). */
export function listWorkspaceRecords() {
  return [...load().values()];
}

/** The workspace's own name, or its main folder's. */
export function getWorkspaceName(main) {
  return getWorkspaceRecord(main)?.name ?? workspaceLabel(path.resolve(main));
}

/** Folders added beside the main one. Empty for an ordinary workspace. */
export function getAddedFolders(main) {
  return (getWorkspaceRecord(main)?.folders ?? []).map((row) => ({
    id: row.id, name: row.name ?? path.basename(row.path), path: row.path, isMain: false,
  }));
}

/**
 * The main folder first, then the added ones in the order they were added.
 * @param {string} main
 * @returns {WorkspaceFolder[]}
 */
export function getWorkspaceFolders(main) {
  const resolved = path.resolve(main);
  return [{ id: MAIN_FOLDER_ID, name: workspaceLabel(resolved), path: resolved, isMain: true }, ...getAddedFolders(main)];
}

/** Main folders of every workspace that includes `folderPath` as an added folder. */
export function workspacesUsingFolder(folderPath) {
  const key = normalizeWorkspacePathKey(folderPath);
  return listWorkspaceRecords()
    .filter((record) => record.folders.some((row) => normalizeWorkspacePathKey(row.path) === key))
    .map((record) => record.main);
}

// ── Paths ────────────────────────────────────────────────────────────────────

/**
 * True when `absPath` is inside `root`. An unplugged drive has no real path to
 * compare against, so nothing is inside it.
 */
export function isInsideFolder(absPath, root) {
  try { return isResolvedPathUnderRoot(absPath, root); }
  catch { return false; }
}

/**
 * The deepest folder containing `absPath`, or null.
 * @param {string} absPath
 * @param {WorkspaceFolder[]} folders
 */
export function folderForPath(absPath, folders) {
  let best = null;
  for (const folder of folders) {
    if ((!best || folder.path.length > best.path.length) && isInsideFolder(absPath, folder.path)) best = folder;
  }
  return best;
}

/**
 * Expand an `@id/…` alias to an absolute path, or return null when `input` is
 * not one. A real `@id` entry in the main folder wins, so scoped directories
 * that already exist keep meaning what they did.
 * @param {string} input
 * @param {WorkspaceFolder[]} folders
 */
export function expandFolderAlias(input, folders) {
  if (typeof input !== 'string' || !input.startsWith('@')) return null;
  const match = /^@([^\\/]+)(?:[\\/]+(.*))?$/s.exec(input.trim());
  if (!match) return null;
  const folder = folders.find((row) => !row.isMain && row.id.toLowerCase() === match[1].toLowerCase());
  if (!folder) return null;
  const main = folders.find((row) => row.isMain);
  if (main && fs.existsSync(path.join(main.path, `@${match[1]}`))) return null;
  return path.resolve(folder.path, match[2] ?? '');
}

const slashed = (value) => value.split(path.sep).join('/');

/**
 * Name a path for its audience. Agents get the form they can pass straight back
 * (relative in the main folder, absolute elsewhere); people get the folder name.
 * @param {string} absPath
 * @param {WorkspaceFolder[]} folders
 * @param {'agent' | 'person'} [audience]
 */
export function formatWorkspacePath(absPath, folders, audience = 'agent') {
  const folder = folderForPath(absPath, folders);
  if (!folder) return slashed(absPath);
  const rel = slashed(path.relative(folder.path, absPath)) || '.';
  if (folder.isMain) return rel;
  if (audience === 'agent') return slashed(absPath);
  return rel === '.' ? folder.name : `${folder.name} › ${rel}`;
}

// ── Changing ─────────────────────────────────────────────────────────────────

const listeners = new Set();

/**
 * `movedTo` is set when the workspace now has another main folder, so a window
 * showing it can follow.
 * @param {(event: { main: string, movedTo?: string }) => void} listener
 */
export function onWorkspaceFoldersChanged(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(event) {
  for (const listener of listeners) {
    try { listener(event); } catch (error) { console.warn('[workspace] folder listener failed', error); }
  }
}

const serialize = (workspaces) => ({
  version: RECORD_VERSION,
  workspaces: Object.fromEntries([...workspaces].filter(([, record]) =>
    record.name || record.folders.length || record.removed.length)),
});

/**
 * Change one workspace's record under the config write lock.
 * @template T
 * @param {string} main
 * @param {(record: WorkspaceRecord) => T} change
 * @returns {Promise<T>}
 */
async function updateRecord(main, change) {
  return updateRecords((workspaces) => {
    const key = normalizeWorkspacePathKey(main);
    const record = workspaces.get(key) ?? { main: path.resolve(main), folders: [], removed: [] };
    const result = change(record);
    record.removed = record.removed.slice(-MAX_REMOVED);
    workspaces.set(key, record);
    return result;
  }, main);
}

function parseRecords(current) {
  if (Number(current?.version) > RECORD_VERSION) {
    throw new WorkspaceFolderError('newer-version', 'These workspace folders were saved by a newer version of Minnow. Update Minnow to change them.');
  }
  return normalizeWorkspacesFile(current);
}

/** The records as they are on disk now, refusing what `updateRecords` would. */
export async function readRecordsForChange() {
  return parseRecords(await readConfigJson(WORKSPACES_FILE));
}

/**
 * Change any number of records in one write. Used by project move and by
 * switching the main folder, which touch several workspaces at once.
 * @template T
 * @param {(workspaces: Map<string, WorkspaceRecord>) => T} change
 * @param {string | Array<{ main: string, movedTo?: string }>} [changed] reported to listeners
 * @returns {Promise<T>}
 */
export async function updateRecords(change, changed = '') {
  let result;
  await updateConfigJson(WORKSPACES_FILE, (current) => {
    const workspaces = parseRecords(current);
    result = change(workspaces);
    return serialize(workspaces);
  });
  cache.checkedAt = 0;
  cache.stamp = '';
  for (const event of typeof changed === 'string' ? [{ main: changed }] : changed) notify(event);
  return result;
}

/** Lowercase, safe as a directory name on every platform, and readable in a path. */
export function folderIdFromName(name) {
  const id = String(name ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-').slice(0, MAX_ID_LENGTH).replace(/^[-.]+|[-.]+$/g, '');
  return !id || RESERVED_IDS.test(id) ? `folder${id ? `-${id}` : ''}` : id;
}

function uniqueFolderId(base, record) {
  const taken = new Set([...record.folders, ...record.removed].map((row) => row.id.toLowerCase()));
  // `@id` is also how issues and git tools name repos: an existing `@id`
  // directory in the main folder already owns that name.
  const free = (id) => !taken.has(id) && !fs.existsSync(path.join(record.main, `@${id}`));
  if (free(base)) return base;
  for (let n = 2; ; n++) if (free(`${base}-${n}`)) return `${base}-${n}`;
}

/** @param {unknown} value @param {string} what */
function cleanName(value, what) {
  const name = text(value).replace(/\s+/g, ' ');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new WorkspaceFolderError('invalid-name', `${what} can't contain control characters.`);
  if (name.length > MAX_NAME_LENGTH) throw new WorkspaceFolderError('invalid-name', `${what} can be at most ${MAX_NAME_LENGTH} characters.`);
  return name;
}

/**
 * Check that `userPath` may join the workspace.
 * @param {string} main
 * @param {string} userPath
 * @param {{ ignoreId?: string, record?: WorkspaceRecord | null }} [options]
 * @returns {Promise<string>} absolute path
 */
export async function validateWorkspaceFolder(main, userPath, { ignoreId, record = getWorkspaceRecord(main) } = {}) {
  const raw = text(userPath);
  if (!raw || !path.isAbsolute(raw)) throw new WorkspaceFolderError('invalid-path', 'Choose a folder by its full path.');
  const resolved = path.resolve(raw);
  const label = path.basename(resolved) || resolved;
  let stat;
  try { stat = await fsp.stat(resolved); }
  catch { throw new WorkspaceFolderError('not-found', `${resolved} could not be found.`, { path: resolved }); }
  if (!stat.isDirectory()) throw new WorkspaceFolderError('not-a-folder', `${label} is a file. Choose a folder.`, { path: resolved });

  const real = realpathForBoundaryCheck(resolved);
  if (path.dirname(real) === real) {
    throw new WorkspaceFolderError('drive-root', `${real} is a whole drive. Choose a folder inside it.`, { path: resolved });
  }
  const home = getMinnowHome();
  if (isInsideFolder(real, home)) {
    throw new WorkspaceFolderError('minnow-data', isInsideFolder(real, path.join(home, 'worktrees'))
      ? `${label} is a worktree Minnow manages for a chat. Add the project it came from instead.`
      : "This folder is part of Minnow's own data and can't be added.", { path: resolved });
  }
  if (isInsideFolder(home, real)) {
    throw new WorkspaceFolderError('minnow-data', `${label} contains Minnow's own data. Choose a folder inside it.`, { path: resolved });
  }
  if (real.split(/[\\/]/).includes('.worktrees')) {
    throw new WorkspaceFolderError('managed-worktree', `${label} is a worktree Minnow manages. Add the project it came from instead.`, { path: resolved });
  }
  if (isPlaceholderWorkspacePath(resolved)) {
    throw new WorkspaceFolderError('minnow-data', "This is Minnow's install folder and can't be added.", { path: resolved });
  }

  const others = [{ id: MAIN_FOLDER_ID, name: workspaceLabel(main), path: path.resolve(main) },
    ...(record?.folders ?? []).filter((row) => row.id !== ignoreId).map((row) => ({ ...row, name: row.name ?? path.basename(row.path) }))];
  const key = normalizeWorkspacePathKey(resolved);
  for (const other of others) {
    const details = { path: resolved, folderId: other.id, folderName: other.name };
    if (normalizeWorkspacePathKey(other.path) === key) {
      throw new WorkspaceFolderError('already-added', `${other.name} is already in this workspace.`, details);
    }
    if (isInsideFolder(resolved, other.path)) {
      throw new WorkspaceFolderError('inside-folder', `${label} is already covered: it is inside ${other.name}.`, details);
    }
    if (isInsideFolder(other.path, resolved)) {
      throw new WorkspaceFolderError(other.id === MAIN_FOLDER_ID ? 'contains-main' : 'contains-folder',
        other.id === MAIN_FOLDER_ID
          ? `${label} contains the main folder, ${other.name}. Open ${label} as its own workspace instead.`
          : `${label} contains ${other.name}, which is already in this workspace.`, details);
    }
  }
  return resolved;
}

/**
 * Add one folder. `replace` swaps out added folders that live inside it.
 * @param {string} main
 * @param {string} userPath
 * @param {{ replace?: boolean, now?: number }} [options]
 * @returns {Promise<WorkspaceFolder>}
 */
export async function addWorkspaceFolder(main, userPath, { replace = false, now = Date.now() } = {}) {
  let record = getWorkspaceRecord(main);
  if (replace && record) {
    const target = path.resolve(text(userPath));
    record = { ...record, folders: record.folders.filter((row) => !isInsideFolder(row.path, target) || normalizeWorkspacePathKey(row.path) === normalizeWorkspacePathKey(target)) };
  }
  const resolved = await validateWorkspaceFolder(main, userPath, { record });
  const key = normalizeWorkspacePathKey(resolved);
  return updateRecord(main, (current) => {
    const same = current.folders.find((row) => normalizeWorkspacePathKey(row.path) === key);
    if (same) throw new WorkspaceFolderError('already-added', `${same.name ?? path.basename(same.path)} is already in this workspace.`, { folderId: same.id });
    if (replace) {
      const inner = current.folders.filter((row) => isInsideFolder(row.path, resolved));
      current.folders = current.folders.filter((row) => !inner.includes(row));
      current.removed.push(...inner);
    }
    const prior = current.removed.find((row) => normalizeWorkspacePathKey(row.path) === key);
    if (prior) current.removed = current.removed.filter((row) => row !== prior);
    const row = prior
      ? { ...prior, path: resolved, addedAt: now }
      : { id: uniqueFolderId(folderIdFromName(path.basename(resolved)), current), path: resolved, addedAt: now };
    current.folders.push(row);
    return { id: row.id, name: row.name ?? path.basename(resolved), path: resolved, isMain: false };
  });
}

function requireFolder(record, id) {
  const row = record.folders.find((candidate) => candidate.id.toLowerCase() === text(id).toLowerCase());
  if (!row) throw new WorkspaceFolderError('unknown-folder', 'That folder is no longer in this workspace.', { folderId: id });
  return row;
}

/** Take a folder out of the workspace. Nothing on disk changes. */
export async function removeWorkspaceFolder(main, id) {
  return updateRecord(main, (record) => {
    const row = requireFolder(record, id);
    record.folders = record.folders.filter((candidate) => candidate !== row);
    record.removed.push(row);
    return { id: row.id, name: row.name ?? path.basename(row.path), path: row.path, isMain: false };
  });
}

/** Point a missing folder at where it lives now. Its id, and everything stored under it, stays. */
export async function relocateWorkspaceFolder(main, id, userPath) {
  requireFolder(getWorkspaceRecord(main) ?? { folders: [] }, id);
  const resolved = await validateWorkspaceFolder(main, userPath, { ignoreId: id });
  return updateRecord(main, (record) => {
    const row = requireFolder(record, id);
    row.path = resolved;
    return { id: row.id, name: row.name ?? path.basename(resolved), path: resolved, isMain: false };
  });
}

/** An empty name goes back to the folder's own. */
export async function renameWorkspaceFolder(main, id, name) {
  const clean = cleanName(name, 'Folder names');
  return updateRecord(main, (record) => {
    const row = requireFolder(record, id);
    if (clean && clean !== path.basename(row.path)) row.name = clean;
    else delete row.name;
    return { id: row.id, name: row.name ?? path.basename(row.path), path: row.path, isMain: false };
  });
}

/** An empty name goes back to the main folder's. */
export async function renameWorkspace(main, name) {
  const clean = cleanName(name, 'Workspace names');
  return updateRecord(main, (record) => {
    if (clean && clean !== workspaceLabel(path.resolve(main))) record.name = clean;
    else delete record.name;
    return record.name ?? workspaceLabel(path.resolve(main));
  });
}

/**
 * Swap the main folder for one of the added ones. The old main folder takes its
 * place in the list. `removed` remembers the new main folder's id, so swapping
 * back gives every `@id` its meaning again. Does nothing when already swapped.
 * @param {Map<string, WorkspaceRecord>} workspaces
 * @param {string} from
 * @param {string} to
 */
export function swapMainFolder(workspaces, from, to) {
  const fromKey = normalizeWorkspacePathKey(from), toKey = normalizeWorkspacePathKey(to);
  const samePath = (key) => (row) => normalizeWorkspacePathKey(row.path) === key;
  const old = workspaces.get(fromKey);
  const at = old ? old.folders.findIndex(samePath(toKey)) : -1;
  if (at < 0) return;
  const own = workspaces.get(toKey);
  const prior = old.removed.find(samePath(fromKey));
  const removed = old.removed.filter((row) => row !== prior && !samePath(toKey)(row));
  const record = { main: path.resolve(to), ...(old.name ? { name: old.name } : {}),
    folders: old.folders.filter((row, index) => index !== at), removed: [...removed, old.folders[at]] };
  const row = { ...(prior ?? { id: uniqueFolderId(folderIdFromName(path.basename(old.main)), record) }), path: old.main, addedAt: Date.now() };
  record.folders.splice(at, 0, row);
  // A record left by folders that came and went: keep the ids that are still free.
  const ids = new Set([...record.folders, ...record.removed].map((folder) => folder.id.toLowerCase()));
  record.removed = [...(own?.removed ?? []).filter((folder) => !ids.has(folder.id.toLowerCase())), ...record.removed].slice(-MAX_REMOVED);
  workspaces.delete(fromKey);
  workspaces.set(toKey, record);
}

/**
 * Name and folders with their state on disk, for the UI.
 * @param {string} main
 */
export async function describeWorkspace(main) {
  const folders = await Promise.all(getWorkspaceFolders(main).map(async (folder) => ({
    ...folder,
    exists: await fsp.stat(folder.path).then((stat) => stat.isDirectory(), () => false),
  })));
  const record = getWorkspaceRecord(main);
  return { name: getWorkspaceName(main), customName: Boolean(record?.name), folders };
}
