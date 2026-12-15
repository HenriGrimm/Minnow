/**
 * Which workspace folders a worktree chat can have its own copy of, and where
 * each copy goes.
 *
 * Copies keep the folders' relative layout when they share a nearby parent, so
 * `file:../api` still finds the copy. Otherwise each is named after its folder.
 * See worktree-manifest.js for the layout on disk.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../process-runner.js';
import { mayHaveGitRepository } from '../git/repository-probe.js';
import { folderIdFromName, getAddedFolders } from '../workspace/folders.js';
import { multiRepoSources } from './multi-repo.js';
import { getRepoWorktreesDir } from './paths.js';
import { isSafeMount, mountContains } from './worktree-manifest.js';

const git = (cwd, args) => runProcess('git', args, { cwd, timeout: 30_000 });
const key = (value) => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
const slashes = (value) => value.split(path.sep).join('/');

/**
 * @typedef {{ childId: string | null, top: string, common: string, head: string, branch: string }} RepoFacts
 * @typedef {{ id: string, name: string, path: string, livePath?: string }} FolderInput
 * @typedef {{ id: string, name: string, path: string, branch: string, canCopy: boolean, reason?: string, repos: RepoFacts[], prefix: string, inMain: boolean }} FolderFacts
 * @typedef {{ workspace: string, base: string | null, main: string, folders: import('./worktree-manifest.js').FolderCopy[],
 *   repos: Array<{ id: string, folderId: string, source: string, mount: string, head: string, branch: string }> }} FolderSetPlan
 */

/** @returns {Promise<(RepoFacts & { prefix: string }) | null>} */
async function readRepo(dir, childId = null) {
  if (!(await mayHaveGitRepository(dir))) return null;
  const [where, head, branch] = await Promise.all([
    git(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--show-prefix']),
    git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']),
    git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
  ]);
  if (where.code !== 0) return null;
  const [top, common, prefix = ''] = where.stdout.split(/\r?\n/);
  return { childId, top: await fs.realpath(top), common: await fs.realpath(common), prefix: prefix.replace(/\/$/, ''),
    head: head.code === 0 ? head.stdout.trim() : '', branch: branch.code === 0 ? branch.stdout.trim() : '' };
}

/** A folder's own repository, or the ones inside it. */
async function readRepos(dir) {
  const own = await readRepo(dir);
  if (own) return { repos: [own], prefix: own.prefix };
  const children = await multiRepoSources(dir);
  const repos = await Promise.all((children ?? []).map((child) => readRepo(child.absPath, child.id)));
  return { repos: repos.filter(Boolean), prefix: '' };
}

/**
 * What each added folder is, and why one can't be copied.
 * @param {string} main the main folder, or the checkout a sub-agent starts from
 * @param {FolderInput[]} [folders]
 * @returns {Promise<{ main: { path: string, repos: RepoFacts[] }, folders: FolderFacts[] }>}
 */
export async function describeFolders(main, folders = getAddedFolders(main)) {
  const [mainRepos, ...rest] = await Promise.all([readRepos(main), ...folders.map(async (folder) => {
    try { if ((await fs.stat(folder.path)).isDirectory()) return await readRepos(folder.path); }
    catch { /* Unplugged or deleted. */ }
    return null;
  })]);
  /** Repository → the checkout of it that is already listed. */
  const seen = new Map(mainRepos.repos.map((repo) => [key(repo.common), { top: repo.top, name: path.basename(main) }]));
  const rows = [];
  for (const [index, folder] of folders.entries()) {
    const found = rest[index];
    const row = { id: folder.id, name: folder.name, path: folder.path, branch: '', canCopy: false, repos: found?.repos ?? [], prefix: found?.prefix ?? '', inMain: false };
    rows.push(row);
    if (!found) { row.reason = 'Folder not found'; continue; }
    if (!row.repos.length) { row.reason = 'Shared, no Git'; continue; }
    const [first] = row.repos;
    if (row.repos.length === 1) row.branch = first.branch;
    const unborn = row.repos.find((repo) => !repo.head);
    if (unborn) { row.reason = unborn.childId ? `Shared, ${unborn.childId} has no commits yet` : 'Shared, no commits yet'; continue; }
    // One repository can't have two checkouts here on one branch.
    const twin = row.repos.map((repo) => seen.get(key(repo.common))).find((other, i) => other && key(other.top) !== key(row.repos[i].top));
    if (twin) { row.reason = `Shared, same repository as ${twin.name}`; continue; }
    if (row.prefix && (await git(first.top, ['rev-parse', '--verify', '--quiet', `HEAD:${row.prefix}`])).code !== 0) {
      row.reason = 'Shared, not committed yet';
      continue;
    }
    for (const repo of row.repos) if (!seen.has(key(repo.common))) seen.set(key(repo.common), { top: repo.top, name: folder.name });
    row.canCopy = true;
    row.inMain = !first.childId && mainRepos.repos.some((repo) => !repo.childId && key(repo.top) === key(first.top));
  }
  return { main: { path: path.resolve(main), repos: mainRepos.repos }, folders: rows };
}

const MAX_UP = 2;
const MAX_DEPTH = 3;

/** A live path relative to `base`, when it is close enough to keep. */
export function relativeMount(base, live) {
  const rel = path.relative(base, live);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const mount = slashes(rel);
  return mount.split('/').length <= MAX_DEPTH && isSafeMount(mount) ? mount : null;
}

/** A directory name for a folder that is clear of every mount in use. */
export function freeMount(name, taken) {
  const stem = isSafeMount(name) && !name.includes('/') ? name : folderIdFromName(name);
  for (let n = 1; ; n++) {
    const mount = n === 1 ? stem : `${stem}-${n}`;
    if (!taken.some((other) => mountContains(other, mount) || mountContains(mount, other))) return mount;
  }
}

/**
 * Side-by-side mounts for the main folder (first) and the rest.
 * @param {Array<{ path: string, name: string }>} units
 */
function layOut(units) {
  let best = null;
  let base = path.dirname(units[0].path);
  for (let up = 0; up <= MAX_UP; up++) {
    const mounts = units.map((unit) => relativeMount(base, unit.path));
    const kept = mounts.filter(Boolean);
    const apart = kept.every((mount, i) => !kept.some((other, j) => i !== j && mountContains(other, mount)));
    if (mounts[0] && apart && kept.length > (best?.kept ?? 1)) best = { base, mounts, kept: kept.length };
    if (path.dirname(base) === base) break;
    base = path.dirname(base);
  }
  const mounts = best ? [...best.mounts] : units.map(() => null);
  // Nested names such as `web` and `web/api` can't sit side by side.
  for (const [index, unit] of units.entries()) mounts[index] ??= freeMount(index ? unit.name : folderIdFromName(unit.name), mounts.filter(Boolean));
  return { base: best?.base ?? null, mounts: /** @type {string[]} */ (mounts) };
}

/**
 * Lay out a chat's checkouts. Null when no chosen folder can be copied, so the
 * chat gets the ordinary single checkout.
 * @param {string} workspace the workspace's main folder
 * @param {Awaited<ReturnType<typeof describeFolders>>} facts
 * @param {{ shared?: Iterable<string>, livePaths?: Map<string, string> }} [options]
 * @returns {FolderSetPlan | null}
 */
export function planFolderSet(workspace, facts, { shared = [], livePaths } = {}) {
  const skip = new Set(shared);
  const chosen = facts.folders.filter((folder) => folder.canCopy && !skip.has(folder.id));
  if (!chosen.length) return null;
  const ownRepo = facts.main.repos.find((repo) => !repo.childId);
  const units = [{ path: ownRepo?.top ?? facts.main.path, name: path.basename(facts.main.path), folder: null }];
  const unitOf = (folder) => (folder.repos[0].childId ? folder.path : folder.repos[0].top);
  for (const folder of chosen) {
    if (!folder.inMain && !units.some((unit) => key(unit.path) === key(unitOf(folder)))) units.push({ path: unitOf(folder), name: folder.id, folder });
  }
  const { base, mounts } = layOut(units);
  const mountOf = (folder) => mounts[units.findIndex((unit) => key(unit.path) === key(unitOf(folder)))];
  return {
    workspace: path.resolve(workspace), base, main: mounts[0],
    folders: chosen.map((folder) => ({ id: folder.id, name: folder.name, path: livePaths?.get(folder.id) ?? folder.path,
      ...(folder.inMain ? { mount: folder.prefix || '.', inMain: true }
        : { mount: folder.prefix ? `${mountOf(folder)}/${folder.prefix}` : mountOf(folder) }) })),
    repos: units.flatMap((unit, index) => (unit.folder?.repos ?? []).map((repo) => ({
      id: repo.childId ? `@${unit.folder.id}/${repo.childId}` : `@${unit.folder.id}`, folderId: unit.folder.id,
      source: repo.top, mount: repo.childId ? `${mounts[index]}/${repo.childId}` : mounts[index], head: repo.head, branch: repo.branch,
    }))),
  };
}

// ── The user's choice ────────────────────────────────────────────────────────

/** Chats whose own choice is kept. Only one that has not started yet needs it. */
const MAX_CHATS = 100;
const choiceFile = (main) => path.join(getRepoWorktreesDir(main), 'own-copies.json');
let writing = Promise.resolve();

async function readChoices(main) {
  try {
    const raw = JSON.parse(await fs.readFile(choiceFile(main), 'utf8'));
    const ids = (list) => (Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []);
    const chats = Object.entries(raw?.chats ?? {}).filter(([, value]) => Array.isArray(value)).map(([id, value]) => [id, ids(value)]);
    return { shared: ids(raw?.shared), chats: new Map(chats) };
  } catch {
    return { shared: [], chats: new Map() };
  }
}

/** Folders to leave shared: this chat's choice, else the workspace's last one. Everything else is copied. */
export async function readSharedChoice(main, chatId) {
  const choices = await readChoices(main);
  return choices.chats.get(chatId) ?? choices.shared;
}

/** Remember a choice for this chat and as the workspace's default. */
export function saveSharedChoice(main, chatId, shared) {
  const known = new Set(getAddedFolders(main).map((folder) => folder.id));
  const ids = [...new Set(shared)].filter((id) => known.has(id));
  writing = writing.catch(() => {}).then(async () => {
    const choices = await readChoices(main);
    choices.chats.delete(chatId);
    if (chatId) choices.chats.set(chatId, ids);
    const file = choiceFile(main);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const pending = `${file}.${process.pid}.tmp`;
    await fs.writeFile(pending, `${JSON.stringify({ shared: ids, chats: Object.fromEntries([...choices.chats].slice(-MAX_CHATS)) }, null, 2)}\n`, 'utf8');
    await fs.rename(pending, file);
  });
  return writing;
}

/** The plan for a new worktree chat, or null for the ordinary single checkout. */
export async function planChatFolders(main, chatId) {
  const folders = getAddedFolders(main);
  if (!folders.length) return null;
  const [facts, shared] = await Promise.all([describeFolders(main, folders), readSharedChoice(main, chatId)]);
  return planFolderSet(main, facts, { shared });
}
