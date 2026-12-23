/**
 * Isolated chat worktrees for a workspace folder that holds several repos.
 *
 * A single-repo workspace gets one `git worktree` per chat (worktree-ops.js).
 * A folder such as `frontend/` + `backend/` is not itself a repository, so a
 * chat worktree there is a *mirrored* folder: one worktree per repo, each at
 * the repo's relative path, so `../backend` imports and relative paths still
 * resolve inside the copy. A small manifest at the folder root records which
 * repos it holds and where each came from.
 *
 * Git never runs in the parent folder — every command runs in a repo or one
 * of its worktrees.
 *
 * The same create, merge and remove steps serve a workspace of several folders,
 * whose container and manifest are described in worktree-manifest.js.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../process-runner.js';
import { discoverWorkspaceRepos } from '../workspace/repos.js';
import { isGitRepository } from '../tools/git-change-stats.js';
import { normalizeWorkspacePathKey } from '../workspace/root.js';
import { getChatWorktreesDir, isPathUnderWorktreesRoot } from './paths.js';
import { removeCheckoutTree, unlinkTreeLinks } from './remove-tree.js';
import { FOLDER_SET_VERSION, MIRROR_MANIFEST, chatSlotOf, mountPath, parseManifest } from './worktree-manifest.js';

export { MIRROR_MANIFEST };
const MANIFEST_VERSION = 1;

const out = (result) => `${result?.stderr || ''}\n${result?.stdout || ''}`.trim();
// Managed checkouts add several directories to otherwise valid project paths.
const longPaths = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
const git = (cwd, args, options = {}) => runProcess('git', [...longPaths, ...args], { cwd, timeout: 120_000, ...options });

/**
 * @typedef {import('./worktree-manifest.js').MirrorRepo} MirrorRepo
 * @typedef {import('./worktree-manifest.js').MirrorManifest} MirrorManifest
 * @typedef {{ id: string, absPath: string, mount: string, folderId?: string, baseRef?: string, baseBranch?: string, branch?: string }} CheckoutInput
 */

/**
 * The child repos when `workspaceRoot` is a folder of repos (and not itself a
 * repo); null for an ordinary single-repo workspace or a plain folder.
 * @param {string} workspaceRoot
 */
export async function multiRepoSources(workspaceRoot, options) {
  if (!workspaceRoot || await isGitRepository(workspaceRoot)) return null;
  const repos = (await discoverWorkspaceRepos(workspaceRoot, options)).filter((repo) => !repo.isRoot);
  return repos.length ? repos : null;
}

/** @param {string} wtPath @returns {Promise<MirrorManifest | null>} */
export async function readMirrorManifest(wtPath) {
  try {
    return parseManifest(JSON.parse(await fs.readFile(path.join(wtPath, MIRROR_MANIFEST), 'utf8')), wtPath);
  } catch {
    return null;
  }
}

/** A separately listed child is part of an indivisible chat checkout. */
export async function mirrorBranchForCheckout(cwd) {
  if (!isPathUnderWorktreesRoot(cwd)) return null;
  const key = normalizeWorkspacePathKey;
  for (let parent = path.dirname(cwd); isPathUnderWorktreesRoot(parent); parent = path.dirname(parent)) {
    const manifest = await readMirrorManifest(parent);
    if (typeof manifest?.workspaceRoot !== 'string' || typeof manifest.branch !== 'string' ||
        (manifest.version === FOLDER_SET_VERSION ? !chatSlotOf(parent)?.isSlot
          : key(path.dirname(parent)) !== key(getChatWorktreesDir(manifest.workspaceRoot)))) continue;
    const row = manifest.repos.find(repo => typeof repo?.worktreePath === 'string' && key(repo.worktreePath) === key(cwd));
    if (row) return row.branch ?? manifest.branch;
  }
  return null;
}

/** Resolve a manifest row through source discovery and Git's live registration. */
export async function verifyMirrorRepo(wtPath, workspaceRoot, row) {
  if (row && (await readMirrorManifest(wtPath))?.version === FOLDER_SET_VERSION) {
    return { ...row, ...await verifyCheckout(row.source, mountPath(wtPath, row.mount), row.id) };
  }
  const repos = await multiRepoSources(workspaceRoot);
  const original = repos?.find(repo => repo.id === row?.id);
  if (!original || row.relPath !== original.relPath || typeof row.source !== 'string' ||
      typeof row.worktreePath !== 'string' || typeof row.baseBranch !== 'string' ||
      !/^[a-f0-9]{40,64}$/i.test(row.baseSha ?? '')) throw new Error('The worktree repository no longer matches the workspace.');
  const source = await fs.realpath(original.absPath);
  const target = path.join(wtPath, original.relPath);
  if (!samePath(source, original.absPath) || !samePath(source, row.source) || !samePath(target, row.worktreePath)) {
    throw new Error(`The worktree path for ${row.id} changed.`);
  }
  return { ...row, ...await verifyCheckout(source, target, row.id) };
}

const samePath = (a, b) => {
  const key = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return typeof a === 'string' && typeof b === 'string' && key(a) === key(b);
};

/** Ask Git whether `target` is still a worktree of the repository at `source`. */
export async function verifyCheckout(source, target, id) {
  const same = samePath;
  if (!same(target, await fs.realpath(target)) || !same(source, await fs.realpath(source))) {
    throw new Error(`The worktree path for ${id} changed.`);
  }
  const [listed, targetGit, sourceGit] = await Promise.all([
    git(source, ['worktree', 'list', '--porcelain', '-z']),
    git(target, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']),
    git(source, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']),
  ]);
  const [targetTop, targetCommon] = targetGit.stdout.trim().split(/\r?\n/);
  const [sourceTop, sourceCommon] = sourceGit.stdout.trim().split(/\r?\n/);
  if ([listed, targetGit, sourceGit].some(result => result.code !== 0 || result.accumulationTruncated) ||
      !same(targetTop, target) || !same(sourceTop, source) || !same(targetCommon, sourceCommon) ||
      !listed.stdout.split('\0').some(entry => entry.startsWith('worktree ') && same(entry.slice(9), target))) {
    throw new Error(`The worktree for ${id} is no longer registered in its original repository.`);
  }
  return { source, worktreePath: target };
}

/** Replace the manifest in one step: a half-written one would strand the copies it names. */
export async function writeManifest(wtPath, manifest) {
  // `mount` is a version 2 field; a version 1 row already has it as `relPath`.
  const repos = manifest.version === FOLDER_SET_VERSION
    ? manifest.repos.map(({ relPath: _relPath, ...row }) => row) : manifest.repos.map(({ mount: _mount, ...row }) => row);
  const file = path.join(wtPath, MIRROR_MANIFEST);
  const pending = `${file}.${process.pid}.tmp`;
  await fs.writeFile(pending, `${JSON.stringify({ ...manifest, repos }, null, 2)}\n`, 'utf8');
  try { await fs.rename(pending, file); }
  catch (error) { await fs.rm(pending, { force: true }).catch(() => {}); throw error; }
}

export async function currentBranch(cwd) {
  const head = await git(cwd, ['symbolic-ref', '--short', 'HEAD']);
  return head.code === 0 ? head.stdout.trim() : '';
}

/** True when `branch` exists in any of the repos. */
export async function branchExistsInAny(repos, branch) {
  for (const repo of repos) {
    if ((await git(repo.absPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0) return true;
  }
  return false;
}

/**
 * Add one worktree per repo inside `container`, all or nothing. A failure takes
 * back every worktree and branch this call made, and nothing else.
 * @param {{ container: string, repos: CheckoutInput[], branch: string, signal?: AbortSignal, requireNewBranch?: boolean }} input
 */
export async function addWorktrees({ container, repos, branch, signal, requireNewBranch = false }) {
  /** @type {MirrorRepo[]} */
  const added = [];
  const rollback = async () => {
    const left = [];
    for (const repo of [...added].reverse()) {
      await unlinkTreeLinks(repo.worktreePath).catch(() => {});
      await git(repo.source, ['worktree', 'remove', '--force', repo.worktreePath]);
      await removeCheckoutTree(repo.worktreePath).catch(() => left.push(repo.worktreePath));
      await git(repo.source, ['worktree', 'prune']);
      // Only while it still points at the commit it was created from.
      if (repo.createdBranch) await git(repo.source, ['update-ref', '-d', `refs/heads/${repo.branch}`, repo.baseSha]);
    }
    return left.length ? ` Minnow could not remove ${left.join(', ')}. Close the programs using it, then delete it.` : '';
  };
  const stop = async (message) => ({ ok: false, error: `${message}${await rollback()}` });
  try {
    for (const repo of repos) {
      signal?.throwIfAborted();
      const own = repo.branch ?? branch;
      const head = await git(repo.absPath, ['rev-parse', '--verify', '--end-of-options', `${repo.baseRef ?? 'HEAD'}^{commit}`]);
      if (head.code !== 0) {
        return await stop(repo.baseRef && repo.baseRef !== 'HEAD' ? `${repo.baseRef} was not found in ${repo.id}.`
          : `Repository ${repo.id} has no commits yet. Create its first commit, then retry.`);
      }
      const baseSha = head.stdout.trim();
      const baseBranch = repo.baseBranch ?? await currentBranch(repo.absPath);
      const worktreePath = mountPath(container, repo.mount);
      // Not ours, so the rollback must never see it.
      if (await fs.lstat(worktreePath).catch(() => null)) return await stop(`Could not create a worktree for ${repo.id}: ${worktreePath} already exists.`);
      await fs.mkdir(path.dirname(worktreePath), { recursive: true });
      const exists = (await git(repo.absPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${own}`])).code === 0;
      if (exists && requireNewBranch) return await stop(`Could not create a worktree for ${repo.id}: the branch ${own} already exists there.`);
      // Recorded first: a failed `worktree add` can leave a registration and files behind.
      const row = { id: repo.id, mount: repo.mount, relPath: repo.mount, source: repo.absPath, worktreePath, baseSha, baseBranch,
        ...(repo.folderId ? { folderId: repo.folderId } : {}), branch: own, createdBranch: !exists };
      added.push(row);
      const result = exists
        ? await git(repo.absPath, ['worktree', 'add', worktreePath, own])
        : await git(repo.absPath, ['worktree', 'add', '-b', own, worktreePath, baseSha]);
      if (result.code !== 0) return await stop(`Could not create a worktree for ${repo.id}: ${out(result)}`);
    }
    return { ok: true, added, rollback };
  } catch (error) {
    await rollback();
    throw error;
  }
}

/** Install dependencies per repo. A failure keeps the worktree, so setup can be retried. */
export async function prepareRepos(base, added, prepare) {
  if (!prepare) return base;
  const deps = [];
  for (const repo of added) deps.push({ repo: repo.id, ...(await prepare(repo.source, repo.worktreePath)) });
  const failed = deps.filter((row) => row.ok === false);
  if (!failed.length) return { ...base, deps };
  const reasons = failed.flatMap((row) => (row.failed ?? []).map((item) => `${row.repo}: ${item.reason ?? item.dir ?? item}`));
  return { ...base, ok: false, deps, error: `Worktree kept. Setup failed: ${reasons.join(' ') || failed.map((row) => row.repo).join(', ')}` };
}

/**
 * Create one worktree per repo inside `wtPath`, all on `branch`. All or
 * nothing: a failure removes the worktrees already added.
 * Setup failures (`prepare` returning `ok: false`) keep the worktree for retry.
 * @param {{ wtPath: string, workspaceRoot: string, repos: (import('../workspace/repos.js').WorkspaceRepo & { baseRef?: string })[], branch: string, signal?: AbortSignal, requireNewBranch?: boolean, prepare?: (source: string, worktree: string) => Promise<any> }} input
 */
export async function createMirroredWorktree({ wtPath, workspaceRoot, repos, branch, signal, requireNewBranch = false, prepare }) {
  signal?.throwIfAborted();
  if (requireNewBranch && await branchExistsInAny(repos, branch)) {
    return { ok: false, error: 'The owned worktree branch already exists in a workspace repository.' };
  }
  await fs.mkdir(wtPath, { recursive: !requireNewBranch });
  try {
    const result = await addWorktrees({ container: wtPath, branch, signal, requireNewBranch,
      repos: repos.map((repo) => ({ id: repo.id, absPath: repo.absPath, mount: repo.relPath, baseRef: repo.baseRef })) });
    if (!result.ok) {
      await removeEmptyTree(wtPath);
      return result;
    }
    try {
      await writeManifest(wtPath, mirrorManifest(workspaceRoot, branch, result.added));
    } catch (error) {
      await result.rollback();
      throw error;
    }
    const base = { ok: true, path: wtPath, branch, created: true, repos: result.added.map(({ id, worktreePath }) => ({ id, path: worktreePath })) };
    return await prepareRepos(base, result.added, prepare);
  } catch (error) {
    if (!(await readMirrorManifest(wtPath))) await removeEmptyTree(wtPath);
    throw error;
  }
}

/** The version 1 record of a folder of repositories. */
export function mirrorManifest(workspaceRoot, branch, repos) {
  return { version: MANIFEST_VERSION, kind: 'multi-repo', workspaceRoot, branch, createdAt: Date.now(),
    repos: repos.map(({ id, relPath, source, worktreePath, baseSha, baseBranch }) => ({ id, relPath, source, worktreePath, baseSha, baseBranch })) };
}

/** Remove a directory we made only as far as it is empty. Anything else in it stays. */
export async function removeEmptyTree(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) if (entry.isDirectory()) await removeEmptyTree(path.join(dir, entry.name));
  await fs.rmdir(dir).catch(() => {});
}

/**
 * Status of each child worktree, for "is everything committed?" checks.
 * @param {MirrorManifest} manifest
 */
export async function mirroredWorktreeStatus(manifest) {
  const rows = [];
  for (const repo of manifest.repos) {
    const status = await git(repo.worktreePath, ['status', '--porcelain']);
    const head = await git(repo.worktreePath, ['rev-parse', 'HEAD']);
    const branch = await currentBranch(repo.worktreePath);
    rows.push({
      id: repo.id,
      ok: status.code === 0 && head.code === 0,
      dirty: Boolean(status.stdout?.trim()),
      head: head.stdout?.trim() ?? '',
      branch,
      changed: head.code === 0 && head.stdout.trim() !== repo.baseSha,
    });
  }
  return rows;
}

/**
 * Merge each repo's worktree branch into its target. `mergeOne` is the
 * single-repo merge (merge-chat.js), run per repo; repos the chat never
 * committed to are left alone. One repo's conflict does not undo another's
 * merge — the result reports each repo separately.
 * @param {MirrorManifest} manifest
 * @param {{ branch: string, targetBranch?: string, keepWorktree?: boolean }} input
 * @param {(repoRoot: string, worktree: string, branch: string, targetBranch: string) => Promise<any>} mergeOne
 */
export async function mergeMirroredWorktree(wtPath, manifest, input, mergeOne) {
  const statuses = await mirroredWorktreeStatus(manifest);
  const unavailable = statuses.filter((row) => !row.ok).map((row) => row.id);
  if (unavailable.length) return { ok: false, error: `Could not verify ${unavailable.join(', ')}. The worktree has been kept.` };
  const dirty = statuses.filter((row) => row.dirty).map((row) => row.id);
  if (dirty.length) {
    return { ok: false, error: `Commit the agent’s changes in ${dirty.join(', ')} before approving. The worktree has been kept.` };
  }
  const wrongBranch = statuses.filter((row) => row.branch !== input.branch).map((row) => row.id);
  if (wrongBranch.length) {
    return { ok: false, error: `The worktree for ${wrongBranch.join(', ')} is no longer on ${input.branch}. It has been kept.` };
  }
  const repos = [];
  for (const repo of manifest.repos) {
    const status = statuses.find((row) => row.id === repo.id);
    if (!status?.changed) {
      repos.push({ repo: repo.id, ok: true, unchanged: true });
      continue;
    }
    const wanted = input.targetBranch?.trim();
    const hasWanted = wanted && (await git(repo.source, ['rev-parse', '--verify', '--quiet', `refs/heads/${wanted}`])).code === 0;
    const target = hasWanted ? wanted : repo.baseBranch || 'main';
    const result = await mergeOne(repo.source, repo.worktreePath, input.branch, target);
    repos.push({ repo: repo.id, target, ...result });
  }
  const failed = repos.filter((row) => !row.ok);
  if (!failed.length) {
    if (input.keepWorktree) return { ok: true, removed: false, path: wtPath, repos };
    // Once a newly changed file/tip is visible, leave the whole allocation in
    // place. Git's ordinary remove also rejects edits made after this check.
    const after = await mirroredWorktreeStatus(manifest);
    if (after.some((row, index) => !row.ok || row.dirty || row.head !== statuses[index].head || row.branch !== input.branch)) {
      return { ok: true, removed: false, path: wtPath, repos };
    }
    const directories = new Map([[wtPath, new Set([MIRROR_MANIFEST])]]);
    for (const { worktreePath } of manifest.repos) {
      for (let child = worktreePath; child !== wtPath; child = path.dirname(child)) {
        const parent = path.dirname(child);
        if (!directories.has(parent)) directories.set(parent, new Set());
        directories.get(parent).add(path.basename(child));
      }
    }
    for (const [dir, contents] of directories) {
      if ((await fs.readdir(dir)).some(name => !contents.has(name))) return { ok: true, removed: false, path: wtPath, repos };
    }
    for (const repo of manifest.repos) {
      const removed = await git(repo.source, ['worktree', 'remove', repo.worktreePath]);
      if (removed.code !== 0) return { ok: true, removed: false, path: wtPath, repos, cleanupError: out(removed) };
    }
    try {
      await fs.unlink(path.join(wtPath, MIRROR_MANIFEST));
      for (const dir of [...directories.keys()].sort((a, b) => b.length - a.length)) await fs.rmdir(dir);
      return { ok: true, removed: true, path: wtPath, repos };
    } catch (error) {
      return { ok: true, removed: false, path: wtPath, repos, cleanupError: error.message };
    }
  }
  return {
    ok: false,
    conflict: failed.some((row) => row.conflict),
    error: failed.map((row) => `${row.repo}: ${row.error}`).join('\n'),
    path: wtPath,
    repos,
  };
}
