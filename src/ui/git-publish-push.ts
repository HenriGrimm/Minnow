import { gitBranchTree, gitFetch, gitPush, type GitBranchTreeResult, type GitOpResult } from '../state/git-api';
import { appConfirm } from './app-dialog';
import { pullWithStrategyChoice } from './git-pull-choice';

interface PushDeps {
  branchTree: (cwd?: string) => Promise<GitBranchTreeResult>;
  push: typeof gitPush;
  confirm: typeof appConfirm;
}

const defaults: PushDeps = { branchTree: gitBranchTree, push: gitPush, confirm: appConfirm };

/** The commit a Commit & push just made, and the branch it landed on. */
export interface AcknowledgedCommit { sha: string; branch: string }

/**
 * Prompt before publishing a local branch that has no live upstream.
 * Given the commit Commit & push just made, the push targets that commit and
 * its branch, so a checkout switch in between never pushes another branch (#1481).
 */
export async function pushWithPublishPrompt(
  cwd?: string,
  deps: PushDeps = defaults,
  repository?: string,
  acknowledged?: AcknowledgedCommit | null,
): Promise<GitOpResult> {
  const tree = await deps.branchTree(cwd);
  if (!tree.ok) return { ok: false, error: tree.error ?? 'Could not inspect the current branch' };
  const pinned = acknowledged?.sha && acknowledged.branch ? acknowledged : null;
  const branch = pinned?.branch ?? tree.current?.trim() ?? '';
  const current = tree.branches?.find((entry) => entry.name === branch);
  const pin = pinned ? { branch: pinned.branch, expectedSha: pinned.sha } : {};
  if (!branch || !current || (current.upstream && !current.upstreamGone)) {
    return deps.push({ cwd, ...pin });
  }
  return publishBranch(cwd, branch, repository, deps, pin);
}

async function publishBranch(
  cwd: string | undefined, branch: string, repository: string | undefined,
  deps: PushDeps, pin: { expectedSha?: string }, isCurrent: () => boolean = () => true,
): Promise<GitOpResult> {
  const confirmed = await deps.confirm(`${branch} has no remote branch to push to. Create origin/${branch} and set it as the upstream?`, {
    title: repository ? `Publish branch in ${repository}` : 'Publish branch',
    confirmLabel: 'Create remote branch',
  });
  if (!confirmed || !isCurrent()) return { ok: false, error: 'cancelled' };
  return deps.push({ cwd, setUpstream: true, branch, ...pin });
}

export function syncCountText(behind: number, ahead: number): string {
  return [behind && `↓${behind}`, ahead && `↑${ahead}`].filter(Boolean).join(' ');
}

/** Toolbar counts can be stale; decide from the freshly fetched upstream. */
export async function syncBranch(
  cwd?: string, repository?: string, isCurrent: () => boolean = () => true,
): Promise<GitOpResult> {
  const cancelled = { ok: false, error: 'cancelled' };
  if (!isCurrent()) return cancelled;
  const fetched = await gitFetch(cwd);
  if (!fetched.ok) return fetched;
  if (!isCurrent()) return cancelled;
  const tree = await gitBranchTree(cwd);
  if (!tree.ok) return tree;
  if (!isCurrent()) return cancelled;
  const branch = tree.branches?.find(entry => entry.name === tree.current);
  if (!branch) return { ok: false, error: 'Check out a local branch before syncing.' };
  if (!branch.upstream || branch.upstreamGone) {
    return publishBranch(cwd, branch.name, repository, defaults, {}, isCurrent);
  }
  if (branch.upstreamBehind > 0) {
    const pulled = await pullWithStrategyChoice(cwd, repository, isCurrent);
    if (!pulled.ok || !branch.upstreamAhead) return pulled;
    if (!isCurrent()) return cancelled;
    const updated = await gitBranchTree(cwd);
    if (!updated.ok) return updated;
    const tip = updated.branches?.find(entry => entry.name === updated.current);
    if (!tip || tip.name !== branch.name || tip.upstream !== branch.upstream || tip.upstreamGone || tip.upstreamBehind) {
      return { ok: false, error: 'The branch or upstream changed. Sync again.' };
    }
    if (!tip.upstreamAhead) return pulled;
  } else if (!branch.upstreamAhead) {
    return { ok: true };
  }
  return isCurrent() ? gitPush({ cwd }) : cancelled;
}
