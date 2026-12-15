/**
 * Where a chat's checkouts are, when it has more than one.
 *
 * Two layouts use a manifest (`.minnow-worktree.json`):
 * - Version 1: one folder that holds several repositories, mirrored. The slot is
 *   the chat's working directory and each repo sits at its path inside it.
 * - Version 2: several workspace folders. The slot is a container with one
 *   checkout per folder side by side, and the chat works in the main folder's:
 *   `chat/<id>/web`, `chat/<id>/api`.
 *
 * A main folder that itself holds several repositories keeps its version 1
 * manifest, in its own directory inside the container.
 *
 * A chat whose checkout already exists gets later copies in a container of their
 * own next to the slot (`chat/<id>+folders`), so its working directory, and every
 * record that names it, never moves. The marker file beside that container
 * survives if the container is deleted: the chat then reports a missing copy
 * rather than quietly using the live folder.
 *
 * The manifest says where a copy is; it is not proof of one. Paths are checked
 * here so a changed file cannot point outside its container, and
 * `folder-copies.js` checks each checkout against Git before a turn uses it.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeWorkspacePathKey, realpathForBoundaryCheck } from '../workspace/safe-path.js';
import { getChatWorktreesDir, getWorktreesRoot } from './paths.js';

export const MIRROR_MANIFEST = '.minnow-worktree.json';
export const FOLDER_SET_VERSION = 2;
/** A chat id never contains `+`, so no chat's slot can have this name. */
const COMPANION_SUFFIX = '+folders';
const MARKER_SUFFIX = '.own-copies';

/**
 * @typedef {{ id: string, mount: string, relPath: string, source: string, worktreePath: string, baseSha: string, baseBranch: string,
 *   folderId?: string, branch?: string, createdBranch?: boolean, removing?: boolean }} MirrorRepo
 * @typedef {{ id: string, name: string, path: string, mount: string, inMain?: boolean }} FolderCopy
 * @typedef {{ version: number, kind: 'multi-repo', workspaceRoot: string, branch: string, repos: MirrorRepo[], createdAt: number,
 *   workspace?: string, main?: string | null, base?: string | null, folders?: FolderCopy[] }} MirrorManifest
 *
 * `workspaceRoot` is the checkout the worktrees were made from and `workspace` the
 * workspace's main folder; they differ for a sub-agent of a chat in a worktree.
 * `base` is the live directory whose layout the mounts follow, when they do.
 * An `inMain` folder is a directory of the main folder's own repository.
 */

const text = (value) => typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);

/**
 * A relative path that stays inside its container on every platform.
 * @param {unknown} value
 */
export function isSafeMount(value) {
  if (!text(value) || value.length > 1024) return false;
  return value.split('/')[0] !== MIRROR_MANIFEST && value.split('/').every((part) => part && part !== '.' && part !== '..' &&
    !/[<>:"|?*\\\u0000-\u001f]/.test(part) && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part));
}

const at = (dir, mount) => path.join(dir, ...mount.split('/'));
const inside = (child, parent) => fold(child) === fold(parent) || fold(child).startsWith(`${fold(parent)}/`);

/**
 * Parse a manifest found in `dir`. Null for anything that is not one, or that
 * names a path outside `dir`.
 * @param {any} raw
 * @param {string} dir
 * @returns {MirrorManifest | null}
 */
export function parseManifest(raw, dir) {
  if (raw?.kind !== 'multi-repo' || !Array.isArray(raw.repos)) return null;
  if (Number(raw.version ?? 1) > FOLDER_SET_VERSION) return null;
  if (raw.version !== FOLDER_SET_VERSION) {
    const base = path.resolve(dir);
    for (const row of raw.repos) {
      if (!isSafeMount(row?.relPath) || !text(row.worktreePath) ||
          !fold(path.resolve(row.worktreePath)).startsWith(fold(base + path.sep))) return null;
    }
    return { ...raw, repos: raw.repos.map((row) => ({ ...row, mount: row.relPath })) };
  }
  if (![raw.workspaceRoot, raw.workspace, raw.branch].every(text) || !Array.isArray(raw.folders)) return null;
  if (raw.main !== null && !isSafeMount(raw.main)) return null;
  if (raw.base != null && (!text(raw.base) || !path.isAbsolute(raw.base))) return null;
  const ids = new Set();
  const repos = [];
  for (const row of raw.repos) {
    if (!text(row?.id) || ids.has(row.id) || !isSafeMount(row.mount) || !text(row.source) || !path.isAbsolute(row.source) ||
        !/^[a-f0-9]{40,64}$/i.test(row.baseSha ?? '') || typeof row.baseBranch !== 'string' ||
        row.folderId !== undefined && !text(row.folderId) || row.branch !== undefined && !text(row.branch)) return null;
    // Checkouts sit side by side. One inside another would be read as its files.
    if (repos.some((other) => inside(row.mount, other.mount) || inside(other.mount, row.mount))) return null;
    // Only the main folder's own repositories belong in its directory.
    if (raw.main !== null && (inside(row.mount, raw.main) || inside(raw.main, row.mount)) === Boolean(row.folderId)) return null;
    ids.add(row.id);
    repos.push({ ...row, relPath: row.mount, worktreePath: at(dir, row.mount) });
  }
  const folders = [];
  for (const row of raw.folders) {
    if (!text(row?.id) || folders.some((other) => other.id === row.id) || !text(row.path) || !path.isAbsolute(row.path)) return null;
    const inMain = row.inMain === true;
    if (!isSafeMount(row.mount) && !(inMain && row.mount === '.')) return null;
    // A copy is a repository's checkout, a directory in one, or a folder of them.
    if (!inMain && !repos.some((repo) => repo.folderId && (inside(row.mount, repo.mount) || inside(repo.mount, row.mount)))) return null;
    folders.push({ id: row.id, name: text(row.name) ? row.name : row.id, path: row.path, mount: row.mount, ...(inMain ? { inMain } : {}) });
  }
  return { ...raw, repos, folders };
}

/** @type {Map<string, { stamp: string, manifest: MirrorManifest | null }>} */
const cache = new Map();

/**
 * Read a container's manifest. Cached by file stamp, because every tool call asks.
 * @param {string} dir
 * @returns {{ exists: boolean, manifest: MirrorManifest | null }}
 */
export function readManifestSync(dir) {
  const file = path.join(dir, MIRROR_MANIFEST);
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) {
    cache.delete(file);
    return { exists: false, manifest: null };
  }
  const stamp = `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`;
  const hit = cache.get(file);
  if (hit?.stamp === stamp) return { exists: true, manifest: hit.manifest };
  let manifest = null;
  try {
    if (stat.isFile() && stat.size < 1_000_000n) manifest = parseManifest(JSON.parse(fs.readFileSync(file, 'utf8')), dir);
  } catch { /* Damaged: the caller reports it. */ }
  if (cache.size >= 256) cache.clear();
  cache.set(file, { stamp, manifest });
  return { exists: true, manifest };
}

/**
 * The managed chat slot a path is in, from the path alone.
 * @param {string} checkout
 * @returns {{ slot: string, isSlot: boolean } | null}
 */
export function chatSlotOf(checkout) {
  const resolved = path.resolve(checkout);
  const root = path.resolve(getWorktreesRoot());
  let rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    // The Minnow home may itself be reached through a link.
    let real;
    try { real = realpathForBoundaryCheck(root); } catch { return null; }
    rel = path.relative(real, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  }
  const parts = rel.split(path.sep);
  if (parts.length < 3 || parts[1].toLowerCase() !== 'chat') return null;
  let slot = resolved;
  for (let n = parts.length; n > 3; n--) slot = path.dirname(slot);
  return { slot, isSlot: parts.length === 3 };
}

/**
 * Where a checkout's later folder copies live. The same for every chat that
 * works in that checkout.
 * @param {string} main the workspace's main folder
 * @param {string} checkout
 */
export function companionContainer(main, checkout) {
  const managed = chatSlotOf(checkout);
  if (managed) return `${managed.slot}${COMPANION_SUFFIX}`;
  const digest = createHash('sha256').update(normalizeWorkspacePathKey(checkout)).digest('hex').slice(0, 16);
  return path.join(getChatWorktreesDir(main), `attached-${digest}${COMPANION_SUFFIX}`);
}

/** The main folder's checkout in a chat's slot: the slot itself, or a directory of it. */
export function checkoutInSlot(slot) {
  const { manifest } = readManifestSync(slot);
  return manifest?.version === FOLDER_SET_VERSION && manifest.main ? at(slot, manifest.main) : slot;
}

/** @param {string} container a companion container */
export const companionMarker = (container) => `${container}${MARKER_SUFFIX}`;

/**
 * The container with a checkout's folder copies.
 *
 * `damaged` means the checkout is known to have copies whose record is gone or
 * no longer valid. Callers must not read that as "no copies": it would send a
 * chat that has its own copy of a folder to the live one.
 * @param {string} main
 * @param {string} checkout
 * @returns {{ container: string, companion: boolean, manifest: MirrorManifest | null, damaged: boolean }}
 */
export function locateFolderCopies(main, checkout) {
  const managed = chatSlotOf(checkout);
  if (managed && !managed.isSlot) {
    const { manifest } = readManifestSync(managed.slot);
    // A repository inside a version 1 mirror: its copies belong to the mirror.
    if (manifest?.version !== FOLDER_SET_VERSION && manifest) return companionOf(main, managed.slot);
    const valid = manifest?.main && same(manifest.workspace, main) && fold(at(managed.slot, manifest.main)) === fold(path.resolve(checkout));
    return { container: managed.slot, companion: false, manifest: valid ? manifest : null, damaged: !valid };
  }
  return companionOf(main, checkout);
}

const same = (a, b) => normalizeWorkspacePathKey(a) === normalizeWorkspacePathKey(b);

function companionOf(main, checkout) {
  const container = companionContainer(main, checkout);
  const { exists, manifest } = readManifestSync(container);
  const valid = manifest?.version === FOLDER_SET_VERSION && manifest.main === null && same(manifest.workspace, main);
  return { container, companion: true, manifest: valid ? manifest : null,
    damaged: !valid && (exists || fs.existsSync(companionMarker(container))) };
}

/**
 * Where a folder's copy is.
 * @param {string} container @param {FolderCopy} row @param {string} checkout the main folder's checkout
 */
export function copyPath(container, row, checkout) {
  if (!row.inMain) return at(container, row.mount);
  return row.mount === '.' ? checkout : at(checkout, row.mount);
}

/** @param {string} container @param {string} mount */
export const mountPath = at;
/** True when one mount is the other, or is inside it. */
export const mountContains = (parent, child) => inside(child, parent);
