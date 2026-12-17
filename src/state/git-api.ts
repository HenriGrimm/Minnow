/**
 * Client wrappers for /api/git server ops (MIN-198 Git Support).
 */

import { isLocalServerAvailable } from '../tools/config.ts';
import { reportBackgroundError } from '../boot/report-background-error.ts';
import { GIT_CHECKOUT_CHANGED_EVENT } from './git-checkout-events';

export interface GitFileEntry {
  path: string;
  status: string;
  additions?: number;
  deletions?: number;
}

export interface IssueWorkSnapshot {
  ok: boolean;
  error?: string;
  repoId?: string;
  source?: string;
  isolated?: boolean;
  sourceBranch?: string;
  targetBranch?: string;
  sourceHead?: string;
  targetHead?: string;
  fingerprint?: string;
  dirty?: boolean;
  ahead?: number;
  files?: string[];
  patch?: string;
  truncated?: boolean;
  conflict?: boolean;
  conflictedFiles?: string[];
  sha?: string;
  mergeSha?: string;
  merged?: boolean;
  worktreePath?: string;
  worktreeRemoved?: boolean;
  branchRemoved?: boolean;
  cleanupError?: string;
}

export interface IssueWorkRequest {
  cwd: string;
  /** Resolve a child of the managed chat worktree and its original base branch. */
  mirror?: { chatId: string; repoId: string };
  /** Inspect-only comparison against a local branch instead of the workspace HEAD. */
  comparisonBranch?: string;
  worktreePath?: string;
  sourceBranch?: string;
  targetBranch?: string;
  sourceHead?: string;
  targetHead?: string;
  fingerprint?: string;
  message?: string;
  cleanup?: boolean;
  sha?: string;
}

export async function issueWorkOperation(
  action: 'Inspect' | 'Commit' | 'Merge' | 'Cleanup',
  input: IssueWorkRequest,
): Promise<IssueWorkSnapshot> {
  const op = `issueWork${action}`;
  const result = await postGit(op, input as unknown as Record<string, unknown>) as unknown as IssueWorkSnapshot;
  if (!result.ok && result.error === `Unknown git op: ${op}`) {
    return { ok: false, error: 'The running Minnow server does not support issue work operations. Restart Minnow (including the tool server), then refresh this tab.' };
  }
  return result;
}

export interface GitCommitEntry {
  hash: string;
  parents: string[];
  subject: string;
  author: string;
  relativeTime: string;
  refs: string[];
}

export interface GitCommitSnapshot {
  headSha: string | null;
  branch: string | null;
  treeSha: string;
}

export interface GitPullTarget {
  cwd: string;
  branch: string;
  head: string;
  upstream: string;
}

/** Stable checkout outcome codes from `checkoutSwitch` / `checkoutPlan` / `worktreeRemove`. */
export type GitCheckoutCode =
  | 'in_worktree'
  | 'needs_choice'
  | 'busy'
  | 'overwrite'
  | 'missing_ref'
  | 'stale_branch'
  | 'lock_file'
  | 'partial'
  | 'dirty'
  | 'locked';

export interface GitOpResult {
  code?: GitCheckoutCode;
  /** Git needs a one-time pull strategy; use the same checkout and refs on retry. */
  pullTarget?: GitPullTarget;
  /** `worktreeRemove`: Git's lock reason (`''` when locked without one). */
  lockReason?: string;
  /** `worktreeRemove`: the worktree folder was already gone. */
  missing?: boolean;
  /** `in_worktree` / `checkoutPlan`: the checkout that already has the target. */
  worktreePath?: string;
  worktreeBranch?: string;
  /** `checkoutPlan`: where the target lives relative to this checkout. */
  location?: 'current' | 'here' | 'worktree';
  busy?: boolean;
  busyReason?: string;
  /** Cancellable local action holding the checkout lock. */
  busyRunId?: string;
  /** That action's label, for "Waiting for …" notices. */
  busyLabel?: string;
  needsChoice?: boolean;
  fileCount?: number;
  savedChanges?: GitSavedCheckoutChanges[];
  additions?: number;
  deletions?: number;
  ok: boolean;
  error?: string;
  branch?: string;
  /** `status`: the branch has no commits yet (a freshly initialised repository). */
  unborn?: boolean;
  ahead?: number;
  behind?: number;
  /** `status`: the repository root its paths are relative to. */
  root?: string;
  staged?: GitFileEntry[];
  unstaged?: GitFileEntry[];
  untracked?: GitFileEntry[];
  /** Unmerged paths; retained in the legacy staged/unstaged buckets for older consumers. */
  conflicted?: GitFileEntry[];
  operation?: 'merge' | 'rebase' | 'cherry-pick';
  patch?: string;
  sha?: string;
  /** `stage`: pathspecs actually handed to `git add`. */
  stagedPaths?: string[];
  /** `stage`: pathspecs dropped because they are neither tracked nor on disk (MIN-651). */
  skippedPaths?: string[];
  /** HEAD tip when a snapshot was created/restored (MIN-409). */
  headSha?: string;
  treeSha?: string;
  commitSnapshot?: GitCommitSnapshot;
  /** Pre-restore safety snapshot sha from snapshotRestore. */
  safetySha?: string;
  /** Name-status paths from snapshotDiff. */
  files?: GitFileEntry[];
  stdout?: string;
  commits?: GitCommitEntry[];
  hasMore?: boolean;
  nextSkip?: number | null;
  historyKey?: string | null;
  historyChanged?: boolean;
  current?: string;
  local?: string[];
  lockedLocal?: string[];
  remote?: string[];
  stat?: string;
  path?: string;
  conflict?: boolean;
  stashes?: string[];
  url?: string;
}

export interface GitSavedCheckoutChanges {
  sha: string;
  branch: string;
  fileCount: number;
  createdAt: string;
}

export interface GitCheckoutSwitchInput {
  cwd?: string;
  repo?: string;
  branch: string;
  pullRequest?: { number: number; url: string; headRef?: string; headRefOid?: string; crossRepository?: boolean };
  create?: boolean;
  startPoint?: string;
  dirtyHandling?: 'bring' | 'leave';
  expectedBranch?: string;
}

export function gitCheckoutSwitch(input: GitCheckoutSwitchInput): Promise<GitOpResult> {
  return postGit('checkoutSwitch', { ...input });
}

/** Read-only pre-flight: is the target here, current, or checked out in another worktree? */
export function gitCheckoutPlan(input: Pick<GitCheckoutSwitchInput, 'cwd' | 'branch' | 'pullRequest'>): Promise<GitOpResult> {
  return postGit('checkoutPlan', { ...input });
}

export function gitCheckoutSavedChanges(cwd?: string): Promise<GitOpResult> {
  return postGit('checkoutSavedChanges', { cwd });
}

export function gitCheckoutRestoreChanges(input: { cwd?: string; sha: string; expectedBranch: string }): Promise<GitOpResult> {
  return postGit('checkoutRestoreChanges', input);
}

// ── Transport ────────────────────────────────────────────────────────────────

async function postGit(
  op: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<GitOpResult> {
  if (!isLocalServerAvailable()) {
    return { ok: false, error: 'server_off' };
  }
  try {
    const res = await fetch('/api/git', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, ...args }),
      signal,
    });
    if (!res.ok) {
      const payload = await res.json().catch(() => null) as { error?: unknown } | null;
      return {
        ok: false,
        error: typeof payload?.error === 'string' && payload.error.trim()
          ? payload.error
          : `HTTP ${res.status}`,
      };
    }
    const result = (await res.json()) as GitOpResult;
    const checkoutChanged = result.ok || (op === 'checkoutSwitch' && result.branch && !result.needsChoice);
    if (checkoutChanged && ['checkout', 'checkoutSwitch', 'checkoutDetach'].includes(op) && typeof window !== 'undefined') {
      window.dispatchEvent(new window.CustomEvent(GIT_CHECKOUT_CHANGED_EVENT));
    }
    return result;
  } catch (err) {
    if (signal?.aborted) return { ok: false, error: 'Request cancelled' };
    // A failed Git request is not a health check: other project/chat requests
    // can still succeed. Only server detection should change availability.
    reportBackgroundError('git-op', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ── Working tree ─────────────────────────────────────────────────────────────

export function gitStatus(cwd?: string, signal?: AbortSignal, options?: { lineStats?: boolean }): Promise<GitOpResult> {
  return postGit('status', { ...(cwd ? { cwd } : {}), ...(options?.lineStats ? { lineStats: true } : {}) }, signal);
}

export async function gitFileDiff(input: { cwd?: string; cached: boolean; path: string }): Promise<
  GitOpResult & { before?: string; after?: string; deleted?: boolean; binary?: boolean }
> {
  return postGit('fileDiff', input);
}

export function gitDiff(input?: {
  cwd?: string;
  cached?: boolean;
  path?: string;
  /** Unstaged + untracked diffs for commit message generation */
  workingTree?: boolean;
  /** Read an immutable staged diff and its identity for a guarded commit. */
  forCommit?: boolean;
}): Promise<GitOpResult> {
  return postGit('diff', input ?? {});
}

export function gitStage(input: {
  paths: string[];
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('stage', input);
}

export function gitStageAll(cwd?: string): Promise<GitOpResult> {
  return postGit('stageAll', cwd ? { cwd } : {});
}

export function gitUnstage(input: {
  paths: string[];
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('unstage', input);
}

export function gitDiscard(input: {
  paths: string[];
  stagedPaths?: string[];
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('discard', input);
}

export function gitIgnore(input: {
  paths?: string[];
  extensions?: string[];
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('ignore', input);
}

export function gitCommit(input: {
  message: string;
  cwd?: string;
  stagedOnly?: boolean;
  expectedSnapshot?: GitCommitSnapshot;
}): Promise<GitOpResult> {
  return postGit('commit', input);
}

export function gitPush(input?: {
  cwd?: string;
  repo?: string;
  setUpstream?: boolean;
  branch?: string;
  /** Push exactly this commit to `branch`'s upstream, whatever HEAD is now (#1481). */
  expectedSha?: string;
}): Promise<GitOpResult> {
  return postGit('push', input ?? {});
}

export function gitPull(
  cwd?: string,
  retry?: { strategy: 'merge' | 'rebase'; expectedTarget: GitPullTarget },
): Promise<GitOpResult> {
  return postGit('pull', { cwd: cwd || undefined, ...retry });
}

export function gitFetch(cwd?: string): Promise<GitOpResult> {
  return postGit('fetch', cwd ? { cwd } : {});
}

export interface GitLogResult extends GitOpResult {
  commits?: GitCommitEntry[];
  hasMore?: boolean;
  nextSkip?: number | null;
  historyBranches?: string[];
  historyUnchanged?: boolean;
}

export function gitLog(input?: {
  cwd?: string;
  count?: number;
  skip?: number;
  fullRefs?: boolean;
  historyKey?: string | null;
  ifHistoryKey?: string | null;
  ref?: string;
}, signal?: AbortSignal): Promise<GitLogResult> {
  return postGit('log', input ?? {}, signal);
}

// ── Branches ─────────────────────────────────────────────────────────────────

export function gitBranches(cwd?: string, signal?: AbortSignal, repo?: string): Promise<GitOpResult> {
  return postGit('branches', { cwd, repo }, signal);
}

export interface GitWorktreeStatusResult {
  ok: boolean;
  error?: string;
  branch?: string;
  trunk?: string | null;
  merged?: boolean | null;
  dirty?: boolean;
}

export function gitWorktreeStatus(cwd: string): Promise<GitWorktreeStatusResult> {
  return postGit('worktreeStatus', { cwd }) as Promise<GitWorktreeStatusResult>;
}

/** One local branch with its inferred parent (see server/git/branch-tree.js). */
export interface GitBranchTreeEntry {
  name: string;
  sha: string;
  subject: string;
  /** Tip committer date, ISO 8601. */
  date: string;
  /** Branch this one was most likely forked from; null for roots (trunk, orphans). */
  parent: string | null;
  /** Commits on this branch that the parent lacks. */
  ahead: number;
  /** Commits on the parent this branch lacks. */
  behind: number;
  /** Tip is already reachable from the trunk. */
  merged: boolean;
  upstream: string | null;
  upstreamAhead: number;
  upstreamBehind: number;
  upstreamGone: boolean;
  /** Checked out in another worktree, so it cannot be checked out here. */
  worktree: boolean;
  /** That worktree's path, when `worktree` is true. */
  worktreePath?: string;
}

export interface GitBranchTreeResult {
  ok: boolean;
  error?: string;
  current?: string;
  trunk?: string;
  branches?: GitBranchTreeEntry[];
}

export function gitBranchTree(cwd?: string): Promise<GitBranchTreeResult> {
  return postGit('branchTree', cwd ? { cwd } : {}) as Promise<GitBranchTreeResult>;
}

export function gitCheckout(input: {
  branch: string;
  create?: boolean;
  startPoint?: string;
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('checkout', input);
}

export function gitCheckoutDetach(input: {
  sha: string;
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('checkoutDetach', input);
}

export function gitCreateTag(input: {
  name: string;
  sha: string;
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('createTag', input);
}

export function gitRemoteUrl(cwd?: string): Promise<GitOpResult> {
  return postGit('remoteUrl', cwd ? { cwd } : {});
}

export function gitDeleteRemoteBranch(input: { branch: string; cwd?: string }): Promise<GitOpResult> {
  return postGit('deleteRemoteBranch', input);
}

export function gitDiffSummary(cwd: string): Promise<GitOpResult> {
  return postGit('diffSummary', { cwd });
}

export function gitDeleteBranch(input: {
  branch: string;
  force?: boolean;
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('deleteBranch', input);
}

export function gitWorktreeAdd(input: {
  branch: string;
  path?: string;
  baseRef?: string;
  checkoutExisting?: boolean;
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('worktreeAdd', input);
}

export function gitWorktreeRemove(input: {
  path: string;
  force?: boolean;
  /** Clear a lock left by another tool first; still refuses a dirty tree without `force`. */
  unlock?: boolean;
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('worktreeRemove', input);
}

export function gitShow(input: {
  sha: string;
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('show', input);
}

export function gitMerge(input: {
  branch?: string;
  noFf?: boolean;
  abort?: boolean;
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('merge', input);
}

export function gitRebase(input: {
  onto?: string;
  abort?: boolean;
  continue?: boolean;
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('rebase', input);
}

// ── Stash ────────────────────────────────────────────────────────────────────

export function gitStashList(cwd?: string): Promise<GitOpResult> {
  return postGit('stashList', cwd ? { cwd } : {});
}

export function gitStashPush(input?: {
  cwd?: string;
  message?: string;
  paths?: string[];
}): Promise<GitOpResult> {
  return postGit('stashPush', input ?? {});
}

export function gitStashPop(input?: {
  cwd?: string;
  index?: number;
}): Promise<GitOpResult> {
  return postGit('stashPop', input ?? {});
}

export function gitStashApply(input?: {
  cwd?: string;
  index?: number;
}): Promise<GitOpResult> {
  return postGit('stashApply', input ?? {});
}

export function gitStashDrop(input?: {
  cwd?: string;
  index?: number;
}): Promise<GitOpResult> {
  return postGit('stashDrop', input ?? {});
}

export function gitCherryPick(input: {
  sha?: string;
  abort?: boolean;
  continue?: boolean;
  cwd?: string;
}): Promise<GitOpResult> {
  return postGit('cherryPick', input);
}

/**
 * Capture a dangling commit of the working tree (temp index; HEAD/index untouched).
 * MIN-409 agent undo snapshots.
 */
export function gitSnapshotCreate(input?: {
  cwd?: string;
  message?: string;
}): Promise<GitOpResult> {
  return postGit('snapshotCreate', input ?? {});
}

/**
 * Restore working tree to a snapshot commit without moving HEAD.
 * Takes a safety snapshot first and returns its sha as `safetySha`.
 */
export function gitSnapshotRestore(input: {
  cwd?: string;
  sha: string;
}): Promise<GitOpResult> {
  return postGit('snapshotRestore', input);
}

/**
 * Diff two snapshot commits, or a commit vs the current working tree when `toSha` is omitted.
 */
export function gitSnapshotDiff(input: {
  cwd?: string;
  fromSha: string;
  toSha?: string;
}): Promise<GitOpResult> {
  return postGit('snapshotDiff', input);
}
