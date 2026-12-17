import { gitBranchTree, gitPush, type GitBranchTreeResult, type GitOpResult } from '../state/git-api';
import { appConfirm } from './app-dialog';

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
  const confirmed = await deps.confirm(`${branch} has no remote branch to push to. Create origin/${branch} and set it as the upstream?`, {
    title: repository ? `Publish branch in ${repository}` : 'Publish branch',
    confirmLabel: 'Create remote branch',
  });
  if (!confirmed) return { ok: false, error: 'cancelled' };
  return deps.push({ cwd, setUpstream: true, branch, ...pin });
}
