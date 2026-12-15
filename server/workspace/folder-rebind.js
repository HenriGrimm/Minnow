/**
 * Everything outside sessions.db and config.json that is stored under a folder's
 * path, and how to carry it along when the folder gets a new one.
 *
 * Used by project move (the folder was renamed) and by locating a missing main
 * folder (it was renamed without Minnow). Every step can be repeated, because a
 * crash half-way is finished by running them all again at the next start.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { activityWorkspaceKey, moveActivityLedger } from '../activity/store.js';
import { rebindMcpWorkspaces } from '../auth/mcp-store.js';
import { brainWorkspaceKeyFromPath } from '../brain/paths.js';
import { clearMemoryProjectCache, projectKey, projectMemoryFolder, resolveMemoryProject } from '../brain/memory/scope.js';
import { checkoutKey } from '../chats/checkout-identity.js';
import { getMinnowHome } from '../config/home.js';
import { isInsideFolder, listWorkspaceRecords } from './folders.js';
import { discoverWorkspaceRepos } from './repos.js';
import { normalizeWorkspacePathKey, realpathForBoundaryCheck } from './safe-path.js';

/**
 * @typedef {{ source: string, destination: string }} PathMove
 * @typedef {{ path: string, brain: string, memory: { key: string, label: string } | null, secrets: string | null, activity: string }} FolderKeys
 */

/** True when `value` is `root` or below it, by spelling: neither needs to exist. */
export function inside(root, value) {
  const rel = path.relative(checkoutKey(root), checkoutKey(value));
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

export function overlaps(a, b) {
  return inside(a, b) || inside(b, a);
}

/** `value` at its new path, or unchanged when the move does not touch it. */
export function rebasePath({ source, destination }, value) {
  return typeof value === 'string' && path.isAbsolute(value) && inside(source, value)
    ? path.join(destination, path.relative(source, value)) : value;
}

// ── Names ────────────────────────────────────────────────────────────────────

const secretsName = common => createHash('sha256').update(common).digest('hex');
const secretsFile = name => path.join(getMinnowHome(), 'action-secrets', `${name}.json`);

/** The `.git` directory of a standalone repository; null for a linked checkout or no repository. */
async function ownGitDir(folder) {
  const marker = path.join(folder, '.git');
  return (await fsp.lstat(marker).catch(() => null))?.isDirectory() ? fsp.realpath(marker) : null;
}

/** @returns {Promise<FolderKeys>} the names a folder's data is stored under */
async function readFolderKeys(folder) {
  clearMemoryProjectCache(folder);
  const common = await ownGitDir(folder);
  return {
    path: folder,
    brain: brainWorkspaceKeyFromPath(folder),
    memory: await resolveMemoryProject(folder).then(({ key, label }) => ({ key, label }), () => null),
    secrets: common && secretsName(common),
    activity: activityWorkspaceKey(folder),
  };
}

/**
 * The same names worked out from the old path alone, reading how the repository
 * is laid out from where the folder is now. `memory` is null when the memories
 * belong to a repository outside the folder, so the old name can't be known.
 * @returns {Promise<FolderKeys>}
 */
async function goneFolderKeys(folder, nowAt, memoryNow) {
  let canonical = path.resolve(folder);
  try { canonical = realpathForBoundaryCheck(canonical); } catch { /* The drive is gone too. */ }
  const common = await ownGitDir(nowAt) && path.join(canonical, '.git');
  const label = path.basename(canonical) || 'project';
  // Without a repository of its own, the key now tells whether one encloses it.
  const alone = memoryNow?.key === projectKey(path.basename(nowAt), realpathForBoundaryCheck(nowAt));
  return {
    path: folder,
    brain: projectKey(canonical, canonical),
    memory: common || alone ? { key: projectKey(label, common || canonical), label } : null,
    secrets: common && secretsName(common),
    activity: normalizeWorkspacePathKey(folder),
  };
}

/** The moved folder, plus every folder inside it that has data under its own path. */
async function foldersInside(root, at) {
  const repos = await discoverWorkspaceRepos(at, { refresh: true });
  const known = listWorkspaceRecords().flatMap(record => [record.main, ...record.folders.map(row => row.path)]);
  const found = new Map();
  for (const folder of [root, ...repos.map(repo => path.join(root, path.relative(at, repo.absPath))), ...known]) {
    if (inside(root, folder)) found.set(checkoutKey(folder), path.resolve(folder));
  }
  return [...found.values()];
}

/** Read before a move: afterwards nothing is left at the old path to ask. */
export async function readMovingFolders(source) {
  return Promise.all((await foldersInside(source, source)).map(async folder => ({ from: await readFolderKeys(folder) })));
}

/** For a folder that moved without Minnow. Both sides are known, so the result can be finished from anywhere. */
export async function readMovedFolders(move) {
  return Promise.all((await foldersInside(move.source, move.destination)).map(async folder => {
    const to = await readFolderKeys(rebasePath(move, folder));
    return { from: await goneFolderKeys(folder, to.path, to.memory), to };
  }));
}

// ── Checks ───────────────────────────────────────────────────────────────────

/**
 * Refuse a move that would put two folders' data in one place, while nothing has
 * changed yet. The steps below never refuse: by then the folder has moved.
 */
export async function assertFoldersCanRebind(folders) {
  const { listPages } = await import('../brain/store.js');
  const pages = new Set((await listPages()).map(page => page.path));
  for (const { from, to } of folders) {
    if (from.memory && to?.memory && from.memory.key !== to.memory.key) {
      const old = `${projectMemoryFolder(from.memory.key)}/`, next = `${projectMemoryFolder(to.memory.key)}/`;
      if ([...pages].some(page => page.startsWith(old) && pages.has(next + page.slice(old.length)))) {
        throw new Error('Both locations have project memories with the same names. Rename or delete the ones at the new location, then try again.');
      }
    }
    if (from.secrets && to?.secrets && from.secrets !== to.secrets &&
        fs.existsSync(secretsFile(from.secrets)) && fs.existsSync(secretsFile(to.secrets))) {
      throw new Error('Both locations have saved action secrets. Remove the ones at the new location, then try again.');
    }
  }
}

// ── Steps ────────────────────────────────────────────────────────────────────

async function moveBrainPages(pairs) {
  const { assignBrainPage, listPages, readPage, updatePage } = await import('../brain/store.js');
  const renamed = new Map(pairs.map(({ from, to }) => [from.brain, to.brain]));
  const anchor = id => {
    const at = String(id).indexOf(':');
    const key = at > 0 && renamed.get(String(id).slice(0, at));
    return key ? key + String(id).slice(at) : id;
  };
  for (const page of await listPages()) {
    const owner = page.assignedWorkspace ?? page.path.split('/')[1];
    if (page.path.startsWith('workspaces/') && renamed.has(owner)) {
      const { revision, meta } = await readPage(page.path);
      const to = renamed.get(meta.assignedWorkspace ?? owner);
      if (to) await assignBrainPage(page.path, to, revision);
    }
    if (page.anchors?.some(id => anchor(id) !== id)) {
      const { meta } = await readPage(page.path);
      await updatePage(page.path, { anchors: meta.anchors.map(anchor), status: meta.status, skipAnchorSync: true });
    }
  }
}

/** Project memory is keyed by the Git common directory, which moves with the folder. */
async function moveMemories(pairs) {
  const { rebindProjectMemories } = await import('../brain/memory/store.js');
  const done = new Set();
  for (const { from, to } of pairs) {
    clearMemoryProjectCache(from.path);
    if (!from.memory || !to.memory || done.has(from.memory.key)) continue;
    done.add(from.memory.key);
    await rebindProjectMemories(from.memory.key, to.memory);
  }
}

function moveSecrets(pairs) {
  for (const { from, to } of pairs) {
    if (from.secrets && to.secrets && from.secrets !== to.secrets && fs.existsSync(secretsFile(from.secrets))) {
      fs.renameSync(secretsFile(from.secrets), secretsFile(to.secrets));
    }
  }
}

async function moveCodeIndexes(pairs, move) {
  const { rebindCodeIndex } = await import('../brain/code/schema.js');
  // A page in another workspace can anchor into this folder. Its index is kept under that main folder.
  const users = listWorkspaceRecords().filter(record => [record.main, ...record.folders.map(row => row.path)]
    .some(folder => inside(move.source, folder) || inside(move.destination, folder)));
  const indexes = [...pairs.map(({ to }) => to.brain), ...users.flatMap(record => {
    try { return [brainWorkspaceKeyFromPath(record.main)]; } catch { return []; }
  })];
  for (const { from, to } of pairs) rebindCodeIndex(from.brain, to.brain, indexes);
}

/** Finished runs of local actions are listed by the checkout they ran in. */
async function moveActionRuns(move) {
  const dir = path.join(getMinnowHome(), 'runs', 'actions');
  const names = await fsp.readdir(dir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const name of names) {
    if (!/^local-[a-f0-9-]{36}\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    const run = await fsp.readFile(file, 'utf8').then(JSON.parse).catch(() => null);
    const cwd = rebasePath(move, run?.cwd);
    if (!run || cwd === run.cwd) continue;
    await fsp.writeFile(`${file}.tmp`, `${JSON.stringify({ ...run, cwd }, null, 2)}\n`);
    await fsp.rename(`${file}.tmp`, file);
  }
}

/**
 * Carry a moved folder's data to its new path.
 * @param {PathMove & { folders?: Array<{ from: FolderKeys, to?: FolderKeys }>, brainKey?: string, memoryKey?: string | null }} move
 */
export async function rebindFolders(move) {
  const folders = move.folders ?? [{
    // Recorded by a version that only knew the project folder itself.
    from: await readFolderKeys(move.destination).then(async now => {
      const gone = await goneFolderKeys(move.source, move.destination, now.memory);
      return { ...gone, brain: move.brainKey ?? gone.brain, memory: move.memoryKey ? { key: move.memoryKey, label: '' } : gone.memory };
    }),
  }];
  const pairs = await Promise.all(folders.map(async ({ from, to }) => ({ from, to: to ?? await readFolderKeys(rebasePath(move, from.path)) })));
  await moveBrainPages(pairs);
  await moveMemories(pairs);
  moveSecrets(pairs);
  // Histories and derived data. One that can't be read must not keep the project locked.
  const { copyRouterAliases } = await import('../model-routers/store.js');
  const extras = {
    'code index': () => moveCodeIndexes(pairs, move),
    'code activity': () => pairs.forEach(({ from, to }) => moveActivityLedger(from.activity, to.activity, root => rebasePath(move, root))),
    'action history': () => moveActionRuns(move),
    'MCP connections': () => rebindMcpWorkspaces(root => rebasePath(move, root)),
    'model pools': async () => { for (const { from, to } of pairs) await copyRouterAliases(from.path, to.path); },
  };
  for (const [what, step] of Object.entries(extras)) {
    try { await step(); }
    catch (error) { console.warn(`[workspace] The ${what} of ${move.destination} could not be moved: ${error.message}`); }
  }
}

/**
 * Archive pages from before pages recorded their folder belong to wherever their
 * chat is. Write the owner down before chats move to a folder with another name.
 */
export async function claimChatPages(from, ownerKey) {
  const { assignBrainPage, listPages, readPage } = await import('../brain/store.js');
  const { resolveLegacyOwners } = await import('../brain/workspace-ownership.js');
  let fromKey;
  try { fromKey = brainWorkspaceKeyFromPath(from); } catch { return; }
  const unowned = (await listPages()).filter(page => !page.assignedWorkspace);
  for (const page of await resolveLegacyOwners(unowned)) {
    if (page.assignedWorkspace !== fromKey) continue;
    await assignBrainPage(page.path, ownerKey ?? fromKey, (await readPage(page.path)).revision)
      .catch(error => console.warn(`[workspace] The owner of ${page.path} could not be saved: ${error.message}`));
  }
}

// ── Workspace records ────────────────────────────────────────────────────────

export function recordsNaming(source, records) {
  return [...records].filter(record => [record.main, ...record.folders.map(row => row.path), ...record.removed.map(row => row.path)]
    .some(folder => inside(source, folder)));
}

/** Rename the moved folder in every record: as a main folder, an added one, or one that was removed. */
export function rebaseRecords(workspaces, move) {
  for (const [key, record] of [...workspaces]) {
    for (const row of [...record.folders, ...record.removed]) row.path = rebasePath(move, row.path);
    const main = rebasePath(move, record.main);
    if (main === record.main) continue;
    workspaces.delete(key);
    workspaces.set(normalizeWorkspacePathKey(main), { ...record, main });
  }
}

/** Run before the move, on a copy of the records. */
export function assertRecordsCanRebase(workspaces, move) {
  const touched = recordsNaming(move.source, workspaces.values());
  if ([...workspaces.values()].some(record => (record.name || record.folders.length) && inside(move.destination, record.main))) {
    throw new Error('A workspace with its own folders is already registered at the new location. Choose another folder.');
  }
  rebaseRecords(workspaces, move);
  for (const { main } of touched) {
    const record = workspaces.get(normalizeWorkspacePathKey(rebasePath(move, main)));
    const folders = [record.main, ...record.folders.map(row => row.path)];
    for (const [index, folder] of folders.entries()) {
      if (folders.some((other, at) => at !== index && (overlaps(folder, other) || isInsideFolder(folder, other)))) {
        throw new Error(
          `The new location overlaps another folder of the ${record.name ?? path.basename(record.main)} workspace. Choose another location, or remove that folder from the workspace first.`);
      }
    }
  }
}
