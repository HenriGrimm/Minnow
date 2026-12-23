/**
 * A worktree chat's own copies of the workspace's folders: making them, checking
 * them, reporting on them and taking them away.
 *
 * Nothing here ever falls back to a live folder. A copy that is gone is an error
 * until the user chooses the shared folder instead.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../process-runner.js';
import { assertActionWorktreeIdle, withWorktreeMutation } from '../git/action-run-lock.js';
import { getAddedFolders } from '../workspace/folders.js';
import { normalizeWorkspacePathKey, workspaceLabel } from '../workspace/root.js';
import { slugifyGitRefName } from '../../src/lib/git-branch-slug.mjs';
import { invalidateRegisteredWorktreeCache } from './allowlist.js';
import { describeFolders, freeMount, relativeMount } from './folder-plan.js';
import {
  addWorktrees, branchExistsInAny, currentBranch, mirrorManifest, prepareRepos, readMirrorManifest, removeEmptyTree, writeManifest,
} from './multi-repo.js';
import { isPathUnderWorktreesRoot } from './paths.js';
import { prepareWorktreeDependencies, queueChatInstall } from './prepare-dependencies.js';
import { removeCheckoutTree, unlinkTreeLinks } from './remove-tree.js';
import {
  FOLDER_SET_VERSION, MIRROR_MANIFEST, chatSlotOf, companionMarker, copyPath, locateFolderCopies, mountContains, mountPath, readManifestSync,
} from './worktree-manifest.js';

const longPaths = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
const git = (cwd, args) => runProcess('git', [...longPaths, ...args], { cwd, timeout: 120_000 });
const out = (result) => `${result.stderr || ''}\n${result.stdout || ''}`.trim();
const same = (a, b) => normalizeWorkspacePathKey(a) === normalizeWorkspacePathKey(b);
const exists = (target) => fs.lstat(target).then(() => true, (error) => { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; });

/**
 * @typedef {import('./worktree-manifest.js').MirrorManifest} MirrorManifest
 * @typedef {{ id: string, folderId?: string, name: string, source: string, worktreePath: string, baseSha: string, baseBranch: string, branch?: string }} CheckoutRow
 */

// ── Creating ─────────────────────────────────────────────────────────────────

/**
 * Create the container for a new chat: the main folder's checkout and one per
 * chosen folder, all on `branch`. All or nothing.
 *
 * `mainRepos` is null when the main folder is one repository.
 * @param {{ container: string, plan: import('./folder-plan.js').FolderSetPlan, workspaceRoot: string, mainRepos: (import('../workspace/repos.js').WorkspaceRepo & { baseRef?: string })[] | null,
 *   branch: string, baseRef?: string, checkoutExisting?: boolean, requireNewBranch?: boolean, signal?: AbortSignal, prepare?: (source: string, worktree: string) => Promise<any> }} input
 */
export async function createFolderSet({ container, plan, workspaceRoot, mainRepos, branch, baseRef, checkoutExisting = false, requireNewBranch = false, signal, prepare }) {
  signal?.throwIfAborted();
  const top = mainRepos ? null : (await git(workspaceRoot, ['rev-parse', '--show-toplevel']));
  if (top && top.code !== 0) return { ok: false, error: out(top) || 'The main folder is not a Git repository.' };
  const rows = mainRepos
    ? mainRepos.map((repo) => ({ id: repo.id, absPath: repo.absPath, mount: `${plan.main}/${repo.relPath}`, baseRef: repo.baseRef }))
    : [{ id: '.', absPath: await fs.realpath(top.stdout.trim()), mount: plan.main, baseRef }];
  for (const repo of plan.repos) {
    rows.push({ id: repo.id, folderId: repo.folderId, absPath: repo.source, mount: repo.mount, baseRef: repo.head, baseBranch: repo.branch,
      ...(checkoutExisting ? { branch: await usableBranch(repo.source, branch) } : {}) });
  }
  if (requireNewBranch && await branchExistsInAny(rows, branch)) {
    return { ok: false, error: `The branch ${branch} already exists in one of these folders. Choose another name.` };
  }
  await fs.mkdir(path.dirname(container), { recursive: true });
  // Always a new directory: an existing one is someone's work.
  try { await fs.mkdir(container); }
  catch (error) {
    if (error.code === 'EEXIST') return { ok: false, error: 'The worktree folder already exists. Inspect it in Source Control before retrying.' };
    throw error;
  }
  const checkout = mountPath(container, plan.main);
  let result;
  try {
    result = await addWorktrees({ container, repos: rows, branch, signal, requireNewBranch });
    if (!result.ok) {
      await removeEmptyTree(container);
      return result;
    }
    if (mainRepos) {
      const own = result.added.filter((row) => !row.folderId).map((row) => ({ ...row, relPath: row.id }));
      await writeManifest(checkout, mirrorManifest(workspaceRoot, branch, own));
    }
    await writeManifest(container, { version: FOLDER_SET_VERSION, kind: 'multi-repo', workspaceRoot, workspace: plan.workspace, branch,
      base: plan.base, main: plan.main, folders: plan.folders, repos: result.added, createdAt: Date.now() });
  } catch (error) {
    if (result?.ok) {
      await result.rollback();
      if (mainRepos) await fs.rm(path.join(checkout, MIRROR_MANIFEST), { force: true }).catch(() => {});
    }
    await removeEmptyTree(container);
    throw error;
  } finally {
    invalidateRegisteredWorktreeCache();
  }
  return prepareRepos({ ok: true, path: checkout, branch, created: true,
    repos: result.added.map(({ id, worktreePath }) => ({ id, path: worktreePath })) }, result.added, prepare);
}

/** `branch`, or a name near it when the live folder already has that branch checked out. */
async function usableBranch(source, branch) {
  const listed = await git(source, ['worktree', 'list', '--porcelain', '-z']);
  if (!listed.stdout.split('\0').includes(`branch refs/heads/${branch}`)) return branch;
  const stem = `minnow/${slugifyGitRefName(branch.replace(/^minnow\//, ''), 'worktree')}`;
  for (let n = 2; ; n++) if (!(await branchExistsInAny([{ absPath: source }], `${stem}-${n}`))) return `${stem}-${n}`;
}

const changing = new Map();
/** One change at a time per chat checkout, from any window. */
async function exclusively(checkout, work) {
  const id = normalizeWorkspacePathKey(checkout);
  if (changing.has(id)) throw new Error('Another change to this chat’s folders is still running.');
  const pending = withWorktreeMutation(checkout, work);
  changing.set(id, pending);
  try { return await pending; }
  finally { changing.delete(id); }
}

/**
 * "Give this chat its own copy" of a folder it shares.
 * @param {{ main: string, checkout: string, folderId: string, signal?: AbortSignal }} input
 */
export function copyFolder({ main, checkout, folderId, signal }) {
  return exclusively(checkout, async () => {
    // Also refuses the workspace's own checkout and other projects' worktrees.
    const { container, companion, manifest } = await chatCheckouts(main, checkout);
    const folder = getAddedFolders(main).find((row) => row.id === folderId);
    if (!folder) return { ok: false, error: 'This folder is no longer part of the workspace.' };
    if (manifest?.folders.some((row) => row.id === folderId)) return { ok: false, error: `This chat already has its own copy of ${folder.name}.` };
    const facts = (await describeFolders(main, [folder])).folders[0];
    if (!facts.canCopy) return { ok: false, error: `${folder.name} can't be copied. ${facts.reason}.` };
    const isNew = !manifest;
    const record = manifest ?? { version: FOLDER_SET_VERSION, kind: 'multi-repo', workspaceRoot: main, workspace: path.resolve(main), base: null, main: null,
      branch: (await readMirrorManifest(checkout))?.branch || await currentBranch(checkout) || `minnow/${slugifyGitRefName(folder.name, 'folder')}`, folders: [], repos: [], createdAt: Date.now() };
    const row = { id: folder.id, name: folder.name, path: folder.path };
    let repos = [];
    if (facts.inMain) {
      Object.assign(row, { mount: facts.prefix || '.', inMain: true });
      if (!(await exists(copyPath(container, row, checkout)))) return { ok: false, error: `${folder.name} is not on this chat's branch.` };
    } else {
      const used = record.repos.map((repo) => repo.mount).concat(record.main ?? []);
      const unit = facts.repos[0].childId ? folder.path : facts.repos[0].top;
      const twin = record.repos.find((repo) => repo.folderId && same(repo.source, unit));
      const kept = record.base && relativeMount(record.base, unit);
      const clear = async (mount) => !used.some((other) => mountContains(other, mount) || mountContains(mount, other)) && !(await exists(mountPath(container, mount)));
      let mount = twin?.mount ?? (kept && await clear(kept) ? kept : null);
      while (!mount) {
        const next = freeMount(folder.id, used);
        if (await clear(next)) mount = next;
        else used.push(next);
      }
      row.mount = facts.prefix ? `${mount}/${facts.prefix}` : mount;
      if (!twin) {
        repos = await Promise.all(facts.repos.map(async (repo) => ({
          id: repo.childId ? `@${folder.id}/${repo.childId}` : `@${folder.id}`, folderId: folder.id, absPath: repo.top,
          mount: repo.childId ? `${mount}/${repo.childId}` : mount, baseRef: repo.head, baseBranch: repo.branch,
          branch: await usableBranch(repo.top, record.branch),
        })));
      } else if (!(await exists(copyPath(container, row, checkout)))) return { ok: false, error: `${folder.name} is not on this chat's branch.` };
    }
    signal?.throwIfAborted();
    if (isNew) {
      await fs.mkdir(path.dirname(container), { recursive: true });
      await fs.mkdir(container);
    }
    let result = { ok: true, added: [], rollback: async () => {} };
    try {
      if (repos.length) result = await addWorktrees({ container, repos, branch: record.branch, signal });
      if (!result.ok) return result;
      try {
        await writeManifest(container, { ...record, folders: [...record.folders, row], repos: [...record.repos, ...result.added] });
        if (companion) await fs.writeFile(companionMarker(container), '', 'utf8');
      } catch (error) {
        await result.rollback();
        if (isNew) await fs.rm(path.join(container, MIRROR_MANIFEST), { force: true });
        else await writeManifest(container, record);
        throw error;
      }
    } finally {
      invalidateRegisteredWorktreeCache();
      if (isNew && !readManifestSync(container).exists) await removeEmptyTree(container);
    }
    const prepared = result.added.length ? await queueChatInstall(() => prepareRepos({ ok: true }, result.added,
      (source, worktree) => prepareWorktreeDependencies(source, worktree, { signal })), signal).catch((error) => ({ ok: false, error: error.message })) : { ok: true };
    return { ok: true, path: copyPath(container, row, checkout), ...(prepared.ok ? {} : { warning: `The copy was made, but its setup did not finish. ${prepared.error}` }) };
  });
}

// ── Checking ─────────────────────────────────────────────────────────────────

/** Remove the directories that held these mounts, as far as they are empty. */
async function pruneMounts(container, mounts) {
  for (const mount of mounts) {
    for (let dir = mountPath(container, mount); dir !== container; dir = path.dirname(dir)) await fs.rmdir(dir).catch(() => {});
  }
  await fs.rmdir(container).catch(() => {});
}

const DAMAGED = 'The record of this chat’s folder copies is missing or damaged, so Minnow can’t tell its copies from the shared folders. Restore its worktree folder, or return to Local.';

/** The common Git directory a checkout belongs to, from the files Git itself reads. */
async function linkOf(checkout) {
  const marker = path.join(checkout, '.git');
  if ((await fs.lstat(marker)).isDirectory()) return { gitDir: await fs.realpath(marker), common: await fs.realpath(marker), linked: false };
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.readFile(marker, 'utf8'));
  if (!match) throw new Error('Not a checkout');
  const gitDir = await fs.realpath(path.resolve(checkout, match[1]));
  const commonDir = await fs.readFile(path.join(gitDir, 'commondir'), 'utf8').catch((error) => { if (error.code === 'ENOENT') return '.'; throw error; });
  return { gitDir, common: await fs.realpath(path.resolve(gitDir, commonDir.trim())), linked: true };
}

/** Throws unless `target` is a live worktree of the repository at `source`. No Git process: this runs before every turn. */
async function assertLinked(source, target) {
  const stat = await fs.lstat(target);
  if (!stat.isDirectory() || !same(await fs.realpath(target), target)) throw new Error('Moved');
  const [own, live] = await Promise.all([linkOf(target), linkOf(source)]);
  if (!own.linked || !same(own.common, live.common) || same(own.gitDir, live.gitDir)) throw new Error('Another repository');
  const back = (await fs.readFile(path.join(own.gitDir, 'gitdir'), 'utf8')).trim();
  if (!same(path.resolve(own.gitDir, back), path.join(target, '.git'))) throw new Error('Not registered');
}

/**
 * Every copy a checkout should have is still there. Throws a sentence for the
 * user, naming the folder, rather than letting the chat use the live one.
 * @param {string} main
 * @param {string} [checkout]
 */
export async function verifyFolderCopies(main, checkout) {
  const folders = getAddedFolders(main);
  if (!folders.length || !checkout || same(main, checkout)) return;
  const { container, manifest, damaged } = locateFolderCopies(main, checkout);
  if (damaged) throw new Error(DAMAGED);
  const live = new Map(folders.map((folder) => [folder.id, folder.name]));
  await Promise.all((manifest?.folders ?? []).filter((row) => live.has(row.id)).map(async (row) => {
    try {
      if (!(await fs.stat(copyPath(container, row, checkout))).isDirectory()) throw new Error('Not a folder');
      await Promise.all(reposOf(manifest, row).map((repo) => assertLinked(repo.source, mountPath(container, repo.mount))));
    } catch {
      throw new Error(`This chat’s own copy of ${live.get(row.id)} is missing or was changed outside Minnow. Restore it, or open Folders on the chat’s card and use the shared folder.`);
    }
  }));
}

/** The repositories behind one folder's copy. None for a directory of the main folder's repository. */
function reposOf(manifest, row) {
  if (row.inMain) return [];
  return manifest.repos.filter((repo) => repo.folderId && (mountContains(repo.mount, row.mount) || mountContains(row.mount, repo.mount)));
}

// ── Reporting ────────────────────────────────────────────────────────────────

/**
 * Every checkout a chat works in, the main folder's first.
 * @param {string} main @param {string} checkout
 * @returns {Promise<{ rows: CheckoutRow[], container: string, companion: boolean, manifest: MirrorManifest | null, mirror: MirrorManifest | null }>}
 */
export async function chatCheckouts(main, checkout) {
  const located = locateFolderCopies(main, checkout);
  if (located.damaged) throw new Error(DAMAGED);
  const { container, companion, manifest } = located;
  const mirror = await readMirrorManifest(checkout);
  // A sub-agent's mirror was made from its parent's checkout, not from the workspace itself.
  if (mirror && !manifest && !same(mirror.workspaceRoot, main) && !isPathUnderWorktreesRoot(mirror.workspaceRoot)) throw new Error('This checkout belongs to another project.');
  const label = workspaceLabel(main);
  const names = new Map([...(manifest?.folders ?? []), ...getAddedFolders(main)].map((folder) => [folder.id, folder.name]));
  const child = (repo) => repo.id.slice(repo.id.indexOf('/') + 1);
  const row = (repo, name) => ({ id: repo.id, ...(repo.folderId ? { folderId: repo.folderId } : {}), name, source: repo.source, worktreePath: repo.worktreePath,
    baseSha: repo.baseSha, baseBranch: repo.baseBranch, ...(repo.branch ? { branch: repo.branch } : {}) });
  const copies = (manifest?.repos ?? []).filter((repo) => repo.folderId)
    .map((repo) => row(repo, repo.id.includes('/') ? `${names.get(repo.folderId) ?? repo.folderId}/${child(repo)}` : names.get(repo.folderId) ?? repo.folderId));
  const own = (manifest?.repos ?? []).filter((repo) => !repo.folderId);
  let mainRows;
  if (own.length) mainRows = own.map((repo) => row(repo, repo.id === '.' ? label : `${label}/${repo.id}`));
  else if (mirror) mainRows = mirror.repos.map((repo) => row(repo, `${label}/${repo.id}`));
  else {
    if (same(main, checkout)) throw new Error('This chat works in the shared folders. It has no checkouts of its own.');
    const top = await git(main, ['rev-parse', '--show-toplevel']);
    const source = top.code === 0 ? await fs.realpath(top.stdout.trim()) : main;
    if (await exists(checkout)) await assertLinked(source, checkout).catch(() => { throw new Error('This checkout is damaged, or belongs to another project. Inspect it in Source Control.'); });
    mainRows = [{ id: '.', name: label, source, worktreePath: checkout, baseSha: '', baseBranch: await currentBranch(source) }];
  }
  return { rows: [...mainRows, ...copies], container, companion, manifest, mirror };
}

/** One checkout's state. `merged` means its target already has every commit. */
export async function checkoutStatus(row, target = row.baseBranch) {
  if (!(await exists(row.worktreePath))) return { state: 'missing', branch: row.branch ?? '', head: '', changes: 0, ahead: 0, merged: false };
  const [status, head] = await Promise.all([git(row.worktreePath, ['status', '--porcelain']), git(row.worktreePath, ['rev-parse', 'HEAD'])]);
  const own = await git(row.worktreePath, ['rev-parse', '--show-toplevel']);
  // Without its `.git` file, Git would answer for whatever repository is above it.
  if (status.code !== 0 || head.code !== 0 || own.code !== 0 || !same(own.stdout.trim(), row.worktreePath)) {
    return { state: 'damaged', branch: row.branch ?? '', head: '', changes: 0, ahead: 0, merged: false };
  }
  const ahead = target ? await git(row.worktreePath, ['rev-list', '--count', `refs/heads/${target}..HEAD`]) : null;
  const count = ahead?.code === 0 ? Number(ahead.stdout.trim()) : 0;
  return { state: 'ready', branch: await currentBranch(row.worktreePath), head: head.stdout.trim(),
    changes: status.stdout.split('\n').filter(Boolean).length, ahead: count, merged: ahead?.code === 0 && count === 0 };
}

/**
 * The thread card's view of a chat's folders.
 * @param {string} main @param {string} checkout
 */
export async function folderCopiesStatus(main, checkout) {
  const folders = getAddedFolders(main);
  if (same(main, checkout)) return { ok: true, repos: [], folders: folders.map(({ id, name, path: at }) => ({ id, name, path: at, shared: true, canCopy: false })) };
  let set;
  try { set = await chatCheckouts(main, checkout); }
  catch (error) {
    const { companion, container } = locateFolderCopies(main, checkout);
    return { ok: false, damaged: true, canReset: companion && !(await exists(container)), error: error.message };
  }
  const { rows, container, manifest } = set;
  const copies = new Map((manifest?.folders ?? []).map((row) => [row.id, copyPath(container, row, checkout)]));
  const left = folders.filter((folder) => !copies.has(folder.id));
  const [repos, facts] = await Promise.all([
    Promise.all(rows.map(async (row) => ({ id: row.id, folderId: row.folderId ?? null, name: row.name, path: row.worktreePath, target: row.baseBranch, ...await checkoutStatus(row) }))),
    describeFolders(main, left),
  ]);
  return { ok: true, repos, folders: folders.map(({ id, name, path: at }) => {
    if (copies.has(id)) return { id, name, path: copies.get(id), shared: false, canCopy: false };
    const fact = facts.folders.find((row) => row.id === id);
    return { id, name, path: at, shared: true, canCopy: fact.canCopy, ...(fact.reason ? { reason: fact.reason } : {}) };
  }) };
}

// ── Removing ─────────────────────────────────────────────────────────────────

/**
 * Remove a chat's checkouts: the given folders' copies, or everything when
 * `folders` is omitted. Uncommitted work stops it unless `discard` is true.
 * Branches always stay, so commits are never lost; ones that are not merged are
 * named in `kept`.
 * @param {{ main: string, checkout: string, folders?: string[], discard?: boolean }} input
 */
export async function removeCheckouts({ main, checkout, folders, discard = false }) {
  // Nothing left to lock when the main checkout itself is gone.
  const run = () => removeUnlocked({ main, checkout, folders, discard });
  return (await exists(checkout)) ? exclusively(checkout, run) : run();
}

async function removeUnlocked({ main, checkout, folders, discard }) {
  const located = locateFolderCopies(main, checkout);
  if (located.damaged && located.companion && !(await exists(located.container))) {
    // The copies were deleted outside Minnow. There is nothing left but the note that they existed.
    await fs.rm(companionMarker(located.container), { force: true });
    for (const folder of (await describeFolders(main)).folders) for (const repo of folder.repos) await git(repo.top, ['worktree', 'prune']);
    if (folders) return { ok: true, removed: false, path: checkout, repos: [], kept: [] };
  }
  const { rows, container, companion, manifest, mirror } = await chatCheckouts(main, checkout);
  const managed = chatSlotOf(checkout);
  const whole = !folders;
  const dropped = (manifest?.folders ?? []).filter((row) => whole || folders.includes(row.id));
  const left = (manifest?.folders ?? []).filter((row) => !dropped.includes(row));
  const needed = new Set(left.flatMap((row) => reposOf(manifest, row)).map((repo) => repo.id));
  // A checkout the user made and attached is theirs; only its copies go.
  const targets = rows.filter((row) => (row.folderId ? dropped.some((folder) => reposOf(manifest, folder).some((repo) => repo.id === row.id)) && !needed.has(row.id) : whole && managed));
  if (!targets.length && !dropped.length) return { ok: false, error: 'There is nothing to remove.' };

  const states = await Promise.all(targets.map((row) => checkoutStatus(row)));
  const named = (test) => targets.filter((_, index) => test(states[index])).map((row) => row.name);
  const dirty = named((state) => state.changes > 0);
  const damaged = named((state) => state.state === 'damaged');
  if (!discard && (dirty.length || damaged.length)) {
    return { ok: false, code: dirty.length ? 'dirty' : 'damaged', names: dirty.length ? dirty : damaged, error: dirty.length
      ? `${dirty.join(', ')} ${dirty.length === 1 ? 'has' : 'have'} uncommitted changes. Commit them, or choose to discard them.`
      : `Minnow can't check ${damaged.join(', ')} for uncommitted work. Inspect it before removing it.` };
  }
  for (const row of targets) if (!same(row.worktreePath, checkout)) assertActionWorktreeIdle(row.worktreePath);
  const repos = [];
  for (const [index, row] of targets.entries()) {
    const state = states[index];
    const result = { id: row.id, name: row.name, ok: true, branch: state.branch, unmerged: state.merged ? 0 : state.ahead };
    repos.push(result);
    if (state.state === 'ready' && !discard && (await checkoutStatus(row)).changes > 0) {
      Object.assign(result, { ok: false, error: `${row.name} changed while it was being removed. It has been kept.` });
      continue;
    }
    try {
      if (state.state !== 'missing') {
        // A locked checkout is kept whole: its registration, record and files stay (#1473).
        if (await isLockedWorktree(row.source, row.worktreePath)) {
          Object.assign(result, { ok: false, error: `${row.name} is locked in Git, so it was kept. Unlock it with git worktree unlock, then remove it again.` });
          continue;
        }
        await unlinkTreeLinks(row.worktreePath);
        const removed = await git(row.source, ['worktree', 'remove', '--force', row.worktreePath]);
        if (removed.code !== 0 && /locked working tree/i.test(`${removed.stderr ?? ''}${removed.stdout ?? ''}`)) {
          Object.assign(result, { ok: false, error: `${row.name} is locked in Git, so it was kept. Unlock it with git worktree unlock, then remove it again.` });
          continue;
        }
        await removeCheckoutTree(row.worktreePath);
      }
      await git(row.source, ['worktree', 'prune']);
    } catch (error) {
      Object.assign(result, { ok: false, error: `${row.name} could not be removed completely. Close the programs using ${row.worktreePath}, then try again. ${error.message}` });
    }
  }
  invalidateRegisteredWorktreeCache();
  const stuck = new Set(repos.filter((row) => !row.ok).map((row) => row.id));
  const cleanup = await settleRecords({ checkout, container, companion, manifest, mirror, left, dropped, targets, stuck, whole: whole && Boolean(managed) });
  const kept = repos.filter((row) => row.ok && row.unmerged).map(({ name, branch, unmerged }) => ({ name, branch, commits: unmerged }));
  return { ok: !stuck.size, removed: !stuck.size && whole, path: checkout, repos, kept, ...cleanup,
    ...(stuck.size ? { error: repos.filter((row) => !row.ok).map((row) => row.error).join('\n') } : {}) };
}

/** True when Git has the worktree at `at` locked (`git worktree lock`). */
async function isLockedWorktree(source, at) {
  const listed = await git(source, ['worktree', 'list', '--porcelain']);
  if (listed.code !== 0) return false;
  let inTarget = false;
  for (const raw of String(listed.stdout ?? '').split('\n')) {
    const line = raw.trimEnd();
    if (line.startsWith('worktree ')) inTarget = same(line.slice('worktree '.length), at);
    else if (inTarget && (line === 'locked' || line.startsWith('locked '))) return true;
  }
  return false;
}

/** Make the manifests say what is still there, and drop containers that are empty. */
async function settleRecords({ checkout, container, companion, manifest, mirror, left, dropped, targets, stuck, whole }) {
  const gone = new Set(targets.filter((row) => !stuck.has(row.id)).map((row) => row.id));
  if (manifest) {
    const repos = manifest.repos.filter((repo) => !gone.has(repo.id));
    const folders = [...left, ...dropped.filter((row) => reposOf(manifest, row).some((repo) => stuck.has(repo.id)))];
    if (repos.some((repo) => repo.folderId) || folders.length || (manifest.main !== null && !whole) || stuck.size) {
      await writeManifest(container, { ...manifest, folders, repos });
    } else {
      await fs.rm(path.join(container, MIRROR_MANIFEST), { force: true });
      if (companion) await fs.rm(companionMarker(container), { force: true });
    }
  }
  if (!whole || stuck.size) {
    if (manifest) await pruneMounts(container, targets.length ? manifest.repos.filter((repo) => gone.has(repo.id)).map((repo) => repo.mount) : []);
    return {};
  }
  if (mirror) await fs.rm(path.join(checkout, MIRROR_MANIFEST), { force: true });
  if (mirror) await pruneMounts(checkout, mirror.repos.map((repo) => repo.mount));
  if (manifest) await pruneMounts(container, manifest.repos.map((repo) => repo.mount));
  // Files someone put beside the checkouts are not ours to delete.
  const extra = [];
  for (const dir of new Set([checkout, container])) if (await exists(dir)) extra.push(dir);
  return extra.length ? { leftover: extra } : {};
}
