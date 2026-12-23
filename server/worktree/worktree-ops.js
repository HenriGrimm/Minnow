import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../process-runner.js';
import { runWorktreeSetupProcess } from './setup-process.js';
import { invalidateRegisteredWorktreeCache } from './allowlist.js';
import { slugifyGitRefName } from '../../src/lib/git-branch-slug.mjs';
import { refreshDependencies } from './dep-install.js';
import { ECOSYSTEM_ENTRIES } from './dep-symlinks.js';
import { prepareWorktreeDependencies, queueChatInstall } from './prepare-dependencies.js';
import { prepareWorktreeEnvironment } from './local-environment.js';
import {
  getChatWorktreePath,
  isPathUnderWorktreesRoot,
} from './paths.js';
import { getEffectiveWorkspaceRoot } from '../runtime/path-access.js';
import { normalizeWorkspacePathKey } from '../workspace/root.js';
import { worktreeAdd } from '../git/git-ops.js';
import {
  branchExistsInAny,
  createMirroredWorktree,
  multiRepoSources,
  readMirrorManifest,
} from './multi-repo.js';
import { createFolderSet, removeCheckouts } from './folder-copies.js';
import { planChatFolders } from './folder-plan.js';
import { checkoutInSlot, locateFolderCopies } from './worktree-manifest.js';

const GIT_TIMEOUT_MS = 120_000;

async function git(args, cwd = getEffectiveWorkspaceRoot(), options = {}) {
  // Managed checkouts add several directories to otherwise valid project paths.
  // Scope Windows long-path support to our commands, leaving user config alone.
  const gitArgs = process.platform === 'win32' ? ['-c', 'core.longpaths=true', ...args] : args;
  return (options.signal ? runWorktreeSetupProcess : runProcess)('git', gitArgs, { cwd, timeout: GIT_TIMEOUT_MS, ...options });
}

const ok = (r) => r.code === 0;
const out = (r) => `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim();

const depFailureOutput = (deps) => deps.failed.map((f) => f.reason).join('; ');
async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** Check that Git recognizes this directory as a checkout in its own right. */
async function isWorktreeCheckout(wtPath, options = {}) {
  if (!(await pathExists(path.join(wtPath, '.git')))) return false;
  const r = await git(['rev-parse', '--is-inside-work-tree'], wtPath, options);
  return ok(r) && (r.stdout ?? '').trim() === 'true';
}
async function branchExists(branch, options = {}) {
  const r = await git(['rev-parse', '--verify', '--quiet', branch], undefined, options);
  return r.code === 0;
}
async function resolveRef(ref, cwd = getEffectiveWorkspaceRoot(), options = {}) {
  const r = await git(['rev-parse', '--verify', ref], cwd, options);
  if (!ok(r)) return null;
  const sha = `${r.stdout ?? ''}`.trim().split(/\s/)[0];
  return sha || null;
}
/**
 * `missing` lists registered worktrees whose folder is gone. Git reports those
 * as `prunable` only when unlocked; a locked one (Codex leaves `initializing`)
 * otherwise looks like a live checkout forever.
 */
export async function listWorktrees(cwd) {
  const r = await git(['worktree', 'list', '--porcelain'], cwd);
  if (!ok(r)) return { ok: false, output: out(r) };
  const paths = String(r.stdout ?? '').split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());
  const exists = await Promise.all(paths.map((p) => pathExists(p)));
  return { ok: true, output: out(r), missing: paths.filter((_, i) => !exists[i]) };
}

const automaticChatSetups = new Map();

/**
 * Install dependencies in a chat worktree — once per repo for a mirrored
 * (multi-repo) worktree, where the folder root holds no manifests of its own.
 * @param {string} wtPath
 * @param {{ signal?: AbortSignal, preferCachedNpm?: boolean }} [options]
 */
export async function refreshChatWorktreeDependencies(wtPath, options = {}) {
  const files = ECOSYSTEM_ENTRIES.flatMap(e => [...e.manifests, ...(e.lockfiles ?? [])]);
  const mirror = await readMirrorManifest(wtPath);
  if (!mirror) return refreshDependencies(wtPath, files, options);
  const ran = [];
  const failed = [];
  for (const repo of mirror.repos) {
    const result = await refreshDependencies(repo.worktreePath, files, options);
    ran.push(...result.ran.map((entry) => `${repo.id}: ${entry}`));
    failed.push(...result.failed.map((entry) => `${repo.id}: ${entry}`));
  }
  return { ran, failed };
}

/**
 * Copy local dotenv files into a chat worktree. A mirrored (multi-repo)
 * worktree copies from each repo into that repo's worktree: the workspace
 * folder holding them is not a repository, so git cannot list its files.
 * @param {string} wtPath
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function prepareChatWorktreeEnvironment(wtPath, options = {}) {
  const mirror = await readMirrorManifest(wtPath);
  if (!mirror) return prepareWorktreeEnvironment(getEffectiveWorkspaceRoot(), wtPath, options);
  const copied = [], skipped = [], failed = [];
  for (const repo of mirror.repos) {
    const result = await prepareWorktreeEnvironment(repo.source, repo.worktreePath, options);
    const inRepo = (file) => (file ? `${repo.relPath}/${file}` : file);
    copied.push(...result.copied.map(inRepo));
    skipped.push(...result.skipped.map(inRepo));
    failed.push(...result.failed.map((item) => ({ file: inRepo(item.file), reason: `${repo.id}: ${item.reason}` })));
  }
  return { ok: failed.length === 0, copied, skipped, failed };
}

/**
 * One-click setup. Coalesce repeated clicks and retain failed slots for retry.
 *
 * `folderSet` is where the workspace's other folders go (folder-plan.js), or null
 * for the main folder alone. `path` in the result is always the main folder's
 * checkout, which is the slot itself unless the chat has copies beside it.
 */
export function enableChatWorktree({ chatId, title, signal, onCheckout, manual, folderSet, pinnedSource }) {
  signal?.throwIfAborted();
  if (typeof chatId !== 'string' || !chatId.trim()) {
    return Promise.resolve({ ok: false, error: 'chatId is required' });
  }
  const wtPath = getChatWorktreePath(chatId.trim());
  if (automaticChatSetups.has(wtPath)) return automaticChatSetups.get(wtPath);
  const pending = (async () => {
    let branch;
    const sources = await multiRepoSources(getEffectiveWorkspaceRoot());
    const mirror = await readMirrorManifest(wtPath);
    const occupied = Boolean(mirror) || await pathExists(wtPath);
    let plan = folderSet;
    // A fresh durable intent cannot adopt a slot that appeared after admission.
    if (pinnedSource && occupied) {
      return { ok: false, error: 'The owned worktree slot already exists; verify its allocation before reuse' };
    }
    if (manual) {
      const created = await createChatWorktree({ chatId, ...manual, folderSet,
        requireNewBranch: !manual.checkoutExisting, requireVacantSlot: true, signal, prepareDependencies: false }, pinnedSource);
      if (!created.ok) return { ...created, error: created.error || created.output || 'Could not create worktree' };
      branch = created.branch;
    } else if (mirror) {
      branch = mirror.branch;
    } else if (!occupied && (sources || (plan = folderSet === undefined ? await planChatFolders(getEffectiveWorkspaceRoot(), chatId.trim()) : folderSet))) {
      const slug = slugifyGitRefName(typeof title === 'string' ? title : '', 'worktree').slice(0, 48).replace(/[./-]+$/, '') || 'worktree';
      const suffix = createHash('sha256').update(chatId).digest('hex').slice(0, 10);
      const stem = `minnow/${slug}-${suffix}`;
      branch = stem;
      const all = [...(sources ?? [{ absPath: getEffectiveWorkspaceRoot() }]), ...(plan?.repos ?? []).map(repo => ({ absPath: repo.source }))];
      for (let i = 2; await branchExistsInAny(all, branch); i++) branch = `${stem}-${i}`;
      const created = await createChatWorktree({ chatId, branch, folderSet: plan, requireNewBranch: true, signal, prepareDependencies: false }, pinnedSource);
      if (!created.ok) return { ...created, error: created.error || created.output || 'Could not create worktree' };
    } else if (occupied) {
      const registered = await git(['worktree', 'list', '--porcelain'], undefined, { signal });
      const paths = (registered.stdout ?? '').split('\n').filter(line => line.startsWith('worktree '))
        .map(line => normalizeWorkspacePathKey(line.slice(9).trim()));
      if (!ok(registered) || !paths.includes(normalizeWorkspacePathKey(wtPath)) || !(await isWorktreeCheckout(wtPath))) {
        return { ok: false, error: 'The worktree folder exists but is not a registered checkout. Inspect it in Source Control before retrying.' };
      }
      const head = await git(['symbolic-ref', '--short', 'HEAD'], wtPath, { signal });
      if (!ok(head)) return { ok: false, error: 'The existing worktree has a detached HEAD. Select a branch in Source Control first.' };
      branch = head.stdout.trim();
    } else {
      if (!(await resolveRef('HEAD'))) {
        return { ok: false, error: 'Worktrees need a Git repository with at least one commit. Create the first commit in Source Control, then retry.' };
      }
      const slug = slugifyGitRefName(typeof title === 'string' ? title : '', 'worktree').slice(0, 48).replace(/[./-]+$/, '') || 'worktree';
      // Short stable numeric suffix keeps same-titled chats apart; UI titles
      // recognise and hide it (src/lib/worktree-title.ts, MIN-14).
      const digest = parseInt(createHash('sha256').update(chatId).digest('hex').slice(0, 8), 16);
      const suffix = String(digest % 1_000_000).padStart(6, '0');
      const stem = `minnow/${slug}-${suffix}`;
      branch = stem;
      for (let i = 2; await branchExists(branch); i++) branch = `${stem}-${i}`;
      const created = await createChatWorktree({ chatId, branch, folderSet: plan, requireNewBranch: Boolean(pinnedSource), signal, prepareDependencies: false }, pinnedSource);
      if (!created.ok) return { ...created, error: created.error || created.output || 'Could not create worktree' };
    }
    signal?.throwIfAborted();
    const checkout = checkoutInSlot(wtPath);
    // Canonical chats durably bind the allocated checkout before installers run.
    await onCheckout?.({ path: checkout, branch });
    signal?.throwIfAborted();
    const environment = await prepareChatWorktreeEnvironment(wtPath, { signal });
    if (!environment.ok) return { ok: false, path: checkout, branch, environment,
      error: `Worktree kept. Local environment setup failed: ${environment.failed.map(item => item.reason).join(' ')} Retry setup after repair.` };
    const preparation = await queueChatInstall(
      () => refreshChatWorktreeDependencies(wtPath, { signal, preferCachedNpm: true }), signal);
    signal?.throwIfAborted();
    if (preparation.failed.length) {
      return { ok: false, path: checkout, branch, ...preparation, error: `Worktree kept. Setup failed: ${preparation.failed.join(', ')}. Retry Enable worktree after fixing the dependency error.` };
    }
    return { ok: true, path: checkout, branch, ...preparation };
  })().finally(() => automaticChatSetups.delete(wtPath));
  automaticChatSetups.set(wtPath, pending);
  return pending;
}

/**
 * @param {{ chatId: string, branch: string, baseRef?: string, checkoutExisting?: boolean, requireNewBranch?: boolean, requireVacantSlot?: boolean, signal?: AbortSignal, prepareDependencies?: boolean, folderSet?: import('./folder-plan.js').FolderSetPlan | null }} input
 * @param {{ head?: string, repos?: { id: string, path: string, head: string }[] }} [pinnedSource]
 */
export async function createChatWorktree({ chatId, branch, baseRef, checkoutExisting, folderSet, requireNewBranch = false, requireVacantSlot = false, signal, prepareDependencies = true }, pinnedSource) {
  signal?.throwIfAborted();
  if (!chatId || typeof chatId !== 'string' || !chatId.trim()) {
    return { ok: false, error: 'chatId is required' };
  }
  if (!branch || typeof branch !== 'string' || !branch.trim()) {
    return { ok: false, error: 'branch is required' };
  }

  const wtPath = getChatWorktreePath(chatId.trim());
  const checkout = Boolean(checkoutExisting);
  const branchName = checkout ? branch.trim() : slugifyGitRefName(branch, 'worktree');
  const base = pinnedSource?.head ?? (baseRef?.trim() || 'HEAD');
  const depSource = getEffectiveWorkspaceRoot();
  if (requireNewBranch && checkout) return { ok: false, error: 'A new owned checkout cannot attach an existing branch' };

  let exists = false;
  try {
    await fs.access(wtPath);
    exists = true;
  } catch {
  }

  if (exists) {
    if (requireNewBranch || requireVacantSlot) return { ok: false, error: 'The owned worktree slot already exists; verify its allocation before reuse', path: wtPath, branch: branchName };
    const mirror = await readMirrorManifest(wtPath);
    if (mirror) {
      const repos = mirror.repos.map(({ id, worktreePath }) => ({ id, path: worktreePath }));
      if (prepareDependencies) {
        const environment = await prepareChatWorktreeEnvironment(wtPath, { signal });
        if (!environment.ok) return { ok: false, path: checkoutInSlot(wtPath), branch: mirror.branch, repos, environment,
          error: `Worktree kept. ${environment.failed.map(item => item.reason).join(' ')}` };
      }
      return { ok: true, path: checkoutInSlot(wtPath), branch: mirror.branch, created: false, repos };
    }
    if (!(await isWorktreeCheckout(wtPath))) return { ok: false, error: 'The managed worktree folder is not a valid checkout. Inspect it in Source Control.' };
    const head = await git(['symbolic-ref', '--short', 'HEAD'], wtPath);
    if (!ok(head)) return { ok: false, error: 'The existing worktree has a detached HEAD.' };
    if (prepareDependencies) {
      const environment = await prepareWorktreeEnvironment(depSource, wtPath, { signal });
      if (!environment.ok) return { ok: false, path: wtPath, branch: head.stdout.trim(), environment,
        error: `Worktree kept. ${environment.failed.map(item => item.reason).join(' ')}` };
    }
    return { ok: true, path: wtPath, branch: head.stdout.trim(), created: false };
  }

  await fs.mkdir(path.dirname(wtPath), { recursive: true });

  // A folder of repos gets one worktree per repo, laid out like the workspace.
  // Pin revisions only on freshly discovered paths, never on supplied paths.
  let sources = await multiRepoSources(depSource, { refresh: requireNewBranch });
  if (pinnedSource) {
    const pins = pinnedSource.repos;
    const matches = sources ? sources.length === pins?.length && sources.every((repo, index) => {
      const pin = pins[index];
      return pin.head && repo.id === pin.id && normalizeWorkspacePathKey(repo.absPath) === normalizeWorkspacePathKey(pin.path);
    }) : !pins && pinnedSource.head;
    if (!matches) {
      return { ok: false, error: 'The source workspace repositories changed before setup.' };
    }
    if (sources) sources = sources.map((repo, index) => ({ ...repo, baseRef: pins[index].head }));
  }
  const plan = folderSet === undefined ? await planChatFolders(depSource, chatId.trim()) : folderSet;
  if (plan) {
    return createFolderSet({ container: wtPath, plan, workspaceRoot: depSource, mainRepos: sources, branch: branchName, baseRef: base,
      checkoutExisting: checkout, requireNewBranch, signal,
      prepare: prepareDependencies ? (source, worktree) => prepareWorktreeDependencies(source, worktree, { signal }) : undefined });
  }
  if (sources) {
    return createMirroredWorktree({
      wtPath,
      workspaceRoot: depSource,
      repos: sources,
      branch: branchName,
      signal,
      requireNewBranch,
      prepare: prepareDependencies ? (source, worktree) => prepareWorktreeDependencies(source, worktree, { signal }) : undefined,
    }).finally(() => invalidateRegisteredWorktreeCache());
  }

  if (checkout) {
    const added = await worktreeAdd({
      cwd: depSource,
      branch: branchName,
      path: wtPath,
      checkoutExisting: true,
      prepareEnvironment: prepareDependencies,
      signal,
    });
    if (!added.ok) {
      return {
        ok: false,
        path: wtPath,
        branch: branchName,
        error: added.error,
        output: added.error,
      };
    }
    const deps = prepareDependencies ? await prepareWorktreeDependencies(depSource, wtPath, { signal }) : undefined;
    invalidateRegisteredWorktreeCache();
    return {
      ok: deps?.ok !== false,
      path: wtPath,
      branch: added.branch ?? branchName,
      created: true,
      deps,
      ...(deps?.ok === false ? { error: `Worktree kept. Setup failed: ${depFailureOutput(deps)}` } : {}),
    };
  }

  const resolvedBase = signal ? await git(['rev-parse', '--verify', '--end-of-options', base], depSource, { signal }) : null;
  const baseSha = signal ? ok(resolvedBase) ? resolvedBase.stdout.trim().split(/\s/)[0] : null : await resolveRef(base);
  if (!baseSha) {
    return { ok: false, error: `invalid baseRef: ${base}`, path: wtPath, branch: branchName };
  }

  signal?.throwIfAborted();
  if (!requireNewBranch && await branchExists(branchName)) {
    const w = await git(['worktree', 'add', wtPath, branchName], depSource, { signal });
    if (!ok(w)) return { ok: false, path: wtPath, branch: branchName, output: out(w) };
    const deps = prepareDependencies ? await prepareWorktreeDependencies(depSource, wtPath, { signal }) : undefined;
    invalidateRegisteredWorktreeCache();
    return { ok: deps?.ok !== false, path: wtPath, branch: branchName, created: true, deps,
      ...(deps?.ok === false ? { error: `Worktree kept. Setup failed: ${depFailureOutput(deps)}` } : {}) };
  }

  const r = await git(['worktree', 'add', '-b', branchName, wtPath, baseSha], depSource, { signal });
  if (!ok(r)) return { ok: false, path: wtPath, branch: branchName, output: out(r) };
  signal?.throwIfAborted();
  const deps = prepareDependencies ? await prepareWorktreeDependencies(depSource, wtPath, { signal }) : undefined;
  signal?.throwIfAborted();
  invalidateRegisteredWorktreeCache();
  return { ok: deps?.ok !== false, path: wtPath, branch: branchName, created: true, deps,
    ...(deps?.ok === false ? { error: `Worktree kept. Setup failed: ${depFailureOutput(deps)}` } : {}) };
}

/**
 * A checkout of several repositories is refused while it has uncommitted work,
 * unless `discard` is true.
 * @param {{ chatId: string, discard?: boolean }} input
 */
export async function removeChatWorktree({ chatId, discard = false }) {
  if (!chatId || typeof chatId !== 'string' || !chatId.trim()) {
    return { ok: false, error: 'chatId is required' };
  }
  const wtPath = getChatWorktreePath(chatId.trim());
  if (!isPathUnderWorktreesRoot(wtPath)) {
    return { ok: false, error: 'refusing to remove path outside the worktrees root' };
  }
  const main = getEffectiveWorkspaceRoot(), checkout = checkoutInSlot(wtPath);
  const copies = locateFolderCopies(main, checkout);
  if (copies.manifest || copies.damaged || await readMirrorManifest(wtPath)) return removeCheckouts({ main, checkout, discard: discard === true });
  try {
    await fs.access(wtPath);
  } catch {
    return { ok: true, path: wtPath, removed: false };
  }
  const r = await git(['worktree', 'remove', '--force', wtPath]);
  await git(['worktree', 'prune']);
  try {
    await fs.rm(wtPath, { recursive: true, force: true });
  } catch {
  }
  invalidateRegisteredWorktreeCache();
  return { ok: true, path: wtPath, removed: true, output: out(r) };
}
