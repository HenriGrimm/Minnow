import fs from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../process-runner.js';
import { getEffectiveWorkspaceRoot } from '../runtime/path-access.js';
import { getChatWorktreePath, getRepoWorktreesDir } from './paths.js';
import { chatCheckouts, checkoutStatus, removeCheckouts } from './folder-copies.js';
import { checkoutInSlot, locateFolderCopies } from './worktree-manifest.js';
import { invalidateRegisteredWorktreeCache } from './allowlist.js';
import { mergeMirroredWorktree, readMirrorManifest, verifyCheckout, verifyMirrorRepo } from './multi-repo.js';
import { normalizeWorkspacePathKey } from '../workspace/root.js';
import { withWorktreeMutation } from '../git/action-run-lock.js';

const queues = new Map();
const output = result => `${result.stderr || ''}\n${result.stdout || ''}`.trim();
const git = (cwd, args) => runProcess('git', args, { cwd, timeout: 120_000 });

/** Serialize work per repository, including approvals from other windows. */
async function withRepoQueue(repoRoot, work) {
  const common = await git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common.code !== 0) return { ok: false, error: output(common) };
  const key = common.stdout.trim();
  const previous = queues.get(key) || Promise.resolve();
  const pending = previous.catch(() => {}).then(work);
  queues.set(key, pending);
  try { return await pending; }
  finally { if (queues.get(key) === pending) queues.delete(key); }
}

/** Serialize approvals per repository, including approvals from other windows. */
export async function mergeChatWorktree(input) {
  const root = getEffectiveWorkspaceRoot();
  const invalid = validateInput(input);
  if (invalid) return invalid;
  // A folder of repos has a mirrored worktree: merge each repo on its own queue.
  const mirrorPath = typeof input?.chatId === 'string' ? getChatWorktreePath(input.chatId, root) : '';
  const checkout = checkoutInSlot(mirrorPath), copies = locateFolderCopies(root, checkout);
  if (copies.manifest || copies.damaged) return mergeCheckouts({ ...input, main: root, checkout });
  const manifest = mirrorPath ? await readMirrorManifest(mirrorPath) : null;
  if (manifest) {
    const same = (a, b) => normalizeWorkspacePathKey(a) === normalizeWorkspacePathKey(b);
    if (typeof manifest.workspaceRoot !== 'string' || !same(await fs.realpath(root), manifest.workspaceRoot) ||
        !same(await fs.realpath(mirrorPath), mirrorPath) || manifest.branch !== input.branch) {
      return { ok: false, error: 'The worktree does not match the requested workspace and branch.' };
    }
    const repos = [];
    for (const row of manifest.repos) repos.push(await verifyMirrorRepo(mirrorPath, root, row));
    const result = await mergeMirroredWorktree(mirrorPath, { ...manifest, repos }, input, (repoRoot, worktree, branch, targetBranch) =>
      mergeOne(repoRoot, worktree, branch, targetBranch));
    invalidateRegisteredWorktreeCache();
    return result;
  }
  return withRepoQueue(root, () => merge(root, input));
}

const mergeOne = (repoRoot, worktree, branch, targetBranch) => withRepoQueue(repoRoot, async () => {
  try { return await withWorktreeMutation(worktree, () => mergeWorktreeIntoTarget(repoRoot, worktree, { branch, targetBranch, removeWorktree: false })); }
  catch (error) { return { ok: false, error: error.message }; }
});

/**
 * Merge a chat's checkouts back, one repository at a time. A conflict in one
 * leaves the others merged and itself untouched, so calling again merges only
 * what is left: a repository whose target has its commits is reported as done.
 *
 * `targetBranch` is for the main folder's repositories. Every other repository
 * goes back to the branch its copy was made from, unless `targets` names one.
 * @param {{ main: string, checkout: string, branch?: string, targetBranch?: string, targets?: Record<string, string>, repos?: string[], keepWorktree?: boolean }} input
 */
export async function mergeCheckouts({ main, checkout, branch, targetBranch, targets = {}, repos: only, keepWorktree = false }) {
  const { rows } = await chatCheckouts(main, checkout);
  const chosen = only ? rows.filter((row) => only.includes(row.id)) : rows;
  if (!chosen.length) return { ok: false, error: 'Choose a repository to merge.' };
  if (branch && rows.some((row) => !row.folderId && row.branch && row.branch !== branch)) {
    return { ok: false, error: 'The worktree does not match the requested workspace and branch.' };
  }
  const plans = [];
  for (const row of chosen) {
    try { await verifyCheckout(row.source, row.worktreePath, row.name); }
    catch { return { ok: false, error: `Could not verify ${row.name}. Every worktree has been kept.` }; }
    const wanted = targets[row.id] ?? (row.folderId ? '' : targetBranch?.trim());
    const hasWanted = wanted && (await git(row.source, ['rev-parse', '--verify', '--quiet', `refs/heads/${wanted}`])).code === 0;
    const target = hasWanted ? wanted : row.baseBranch;
    plans.push({ row, target, status: await checkoutStatus(row, target) });
  }
  const dirty = plans.filter(({ status }) => status.state !== 'ready' || status.changes).map(({ row }) => row.name);
  if (dirty.length) return { ok: false, code: 'dirty', error: `Commit the changes in ${dirty.join(', ')} before merging. Every worktree has been kept.` };
  const repos = [];
  for (const { row, target, status } of plans) {
    const base = { repo: row.id, name: row.name, target };
    const moved = row.branch && status.branch !== row.branch;
    // Nothing of its own to merge, whatever branch the live folder was on.
    if (status.merged || row.baseSha && status.head === row.baseSha) repos.push({ ...base, ok: true, unchanged: true });
    else if (moved) repos.push({ ...base, ok: false, error: `This copy is no longer on ${row.branch}. Switch it back, then merge again.` });
    else if (!target) repos.push({ ...base, ok: false, error: 'The shared folder was not on a branch when this copy was made. Merge it in Source Control.' });
    else if (!status.branch) repos.push({ ...base, ok: false, error: 'This copy is not on a branch. Finish its rebase or check out a branch, then merge again.' });
    else repos.push({ ...base, ...await mergeOne(row.source, row.worktreePath, status.branch, target) });
  }
  invalidateRegisteredWorktreeCache();
  const failed = repos.filter((row) => !row.ok);
  if (failed.length) {
    return { ok: false, conflict: failed.some((row) => row.conflict), error: failed.map((row) => `${row.name}: ${row.error}`).join('\n'), path: checkout, repos };
  }
  if (keepWorktree || chosen.length < rows.length) return { ok: true, removed: false, path: checkout, repos };
  const removed = await removeCheckouts({ main, checkout });
  return { ok: true, removed: removed.removed === true, path: checkout, repos, ...(removed.ok ? {} : { cleanupError: removed.error }) };
}

function validateInput({ chatId, branch, targetBranch = 'main' } = {}) {
  if (typeof chatId !== 'string' || !chatId.trim() || typeof branch !== 'string' || !branch.trim() || typeof targetBranch !== 'string') return { ok: false, error: 'A chat, branch, and target branch are required.' };
  if (branch === targetBranch) return { ok: false, error: 'The worktree branch must differ from its target.' };
  return null;
}

async function merge(root, { chatId, branch, targetBranch = 'main' }) {
  return mergeWorktreeIntoTarget(root, getChatWorktreePath(chatId, root), { branch, targetBranch, removeWorktree: true });
}

/**
 * Merge one repo's worktree branch into `targetBranch` without touching the
 * user's checkout beyond a fast-forward. Checked in a scratch worktree first.
 * @param {string} root the repository (main checkout)
 * @param {string} worktree the agent's worktree for that repository
 * @param {{ branch: string, targetBranch: string, removeWorktree: boolean, expectedTargetHead?: string, expectedSourceHead?: string, targetLocked?: boolean }} options
 */
export async function mergeWorktreeIntoTarget(root, worktree, { branch, targetBranch, removeWorktree, expectedTargetHead, expectedSourceHead, targetLocked }) {
  for (const ref of [branch, targetBranch]) {
    if ((await git(root, ['check-ref-format', '--branch', ref])).code !== 0 || ref.startsWith('-')) return { ok: false, error: 'Invalid branch name.' };
  }
  const head = await git(worktree, ['symbolic-ref', '--short', 'HEAD']);
  if (head.code !== 0 || head.stdout.trim() !== branch) return { ok: false, error: 'The managed worktree no longer belongs to this branch. It has been kept.' };
  const dirty = await git(worktree, ['status', '--porcelain']);
  if (dirty.code !== 0 || dirty.stdout.trim()) return { ok: false, error: 'Commit the agent’s worktree changes before approving. The worktree has been kept.' };
  const target = await git(root, ['rev-parse', '--verify', `refs/heads/${targetBranch}`]);
  const source = await git(worktree, ['rev-parse', 'HEAD']);
  if (target.code !== 0 || source.code !== 0) return { ok: false, error: 'The source or target branch is unavailable.' };
  const baseSha = target.stdout.trim(), sourceSha = source.stdout.trim();
  if (expectedTargetHead && expectedTargetHead !== baseSha || expectedSourceHead && expectedSourceHead !== sourceSha) {
    return { ok: false, error: 'The work or destination changed. Refresh and review it again.' };
  }
  const dir = getRepoWorktreesDir(root);
  await fs.mkdir(dir, { recursive: true });
  const scratch = await fs.mkdtemp(path.join(dir, 'merge-check-'));
  try {
    const added = await git(root, ['worktree', 'add', '--detach', scratch, baseSha]);
    if (added.code !== 0) return { ok: false, error: output(added) };
    const checked = await git(scratch, ['merge', '--no-ff', '--no-edit', sourceSha]);
    if (checked.code !== 0) {
      await git(scratch, ['merge', '--abort']);
      return { ok: false, conflict: true, error: `Merge stopped before updating ${targetBranch}. Ask the agent to rebase and resolve the conflict. ${output(checked)}` };
    }
    const merged = await git(scratch, ['rev-parse', 'HEAD']);
    const sha = merged.stdout.trim();
    const current = await git(root, ['rev-parse', `refs/heads/${targetBranch}`]);
    if (current.stdout.trim() !== baseSha) return { ok: false, error: `${targetBranch} changed during the merge check. Review and approve again.` };
    const trees = await git(root, ['worktree', 'list', '--porcelain', '-z']);
    if (trees.code !== 0 || trees.accumulationTruncated) return { ok: false, error: 'Cannot verify the destination checkout.' };
    const checkout = trees.stdout.split('\0\0').map(block => block.split('\0')).find(block => block.includes(`branch refs/heads/${targetBranch}`));
    const checkoutPath = checkout?.find(line => line.startsWith('worktree '))?.slice(9);
    // Git refuses overlapping dirty changes. No checkout, reset, stash, or conflict
    // resolution is performed on the user's checkout.
    const fastForward = async () => {
      const [head, checkedOut] = await Promise.all([git(checkoutPath, ['rev-parse', 'HEAD']), git(checkoutPath, ['symbolic-ref', '--short', 'HEAD'])]);
      if (head.code !== 0 || checkedOut.code !== 0 || head.stdout.trim() !== baseSha || checkedOut.stdout.trim() !== targetBranch) {
        return { code: 1, stderr: `${targetBranch} changed during the merge check.` };
      }
      return git(checkoutPath, ['merge', '--ff-only', '--no-edit', sha]);
    };
    const landed = checkoutPath
      ? targetLocked && normalizeWorkspacePathKey(checkoutPath) === normalizeWorkspacePathKey(root)
        ? await fastForward() : await withWorktreeMutation(checkoutPath, fastForward)
      : await git(root, ['update-ref', `refs/heads/${targetBranch}`, sha, baseSha]);
    if (landed.code !== 0) return { ok: false, error: `Could not update ${targetBranch}. Your checkout and agent worktree have been kept. ${output(landed)}` };
    let removed = false;
    if (removeWorktree) {
      const after = await git(worktree, ['status', '--porcelain']);
      const tip = await git(worktree, ['rev-parse', 'HEAD']);
      if (after.code === 0 && !after.stdout.trim() && tip.stdout.trim() === sourceSha) {
        removed = (await git(root, ['worktree', 'remove', worktree])).code === 0;
      }
    }
    invalidateRegisteredWorktreeCache();
    return { ok: true, sha, removed, path: worktree };
  } finally {
    // Only the scratch checkout created above is disposable.
    await git(root, ['worktree', 'remove', '--force', scratch]);
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
