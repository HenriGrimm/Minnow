/**
 * Which repositories a chat's changed files are committed to. A workspace of
 * several folders can span several, and each gets its own commit.
 */

import { hasSeveralFolders } from '../state/workspace-folders';
import { lookupWorkspaceRepos, type WorkspaceRepo } from '../state/workspace-repos';
import { worktreePathsEqual } from '../lib/worktree-list-parse';
import type { FileChangeSummary } from '../usage/code-change-ledger';
import { locateRow, type ShipRepository } from './code-change-ship-state';
import { repoLabels } from './scc-repo-switcher';
import { shipRepositories } from './sidebar-git-state';

export interface CommitTarget {
  /** Repository to commit in. */
  cwd: string;
  label: string;
  /** What to stage first. Two workspace folders can be parts of one repository. */
  stage: { cwd: string; paths: string[] }[];
}

/** Group changed files by repository, the chat's own checkout (`cwd`) first. */
export function groupCommitTargets(rows: readonly FileChangeSummary[], cwd: string, repos: readonly WorkspaceRepo[]): CommitTarget[] {
  const repositories = shipRepositories(cwd, repos);
  const labels = repoLabels(repos);
  const targets = new Map<ShipRepository, CommitTarget>();
  for (const row of rows) {
    const found = locateRow(row, repositories);
    // With one checkout a file recorded elsewhere, as before the project was moved, still
    // means this one. With several, the same path in the wrong repository is another file.
    if (!found && (repos.length || /^(?:[A-Za-z]:)?[\\/]/.test(row.path))) continue;
    const { repo, base, path } = found ?? { repo: repositories[0], base: cwd, path: row.path };
    let target = targets.get(repo);
    if (!target) {
      const known = repos.find((item) => worktreePathsEqual(item.absPath, repo.absPath));
      target = { cwd: repo.absPath, label: (known && labels.get(known.id)) || repo.absPath.split(/[\\/]/).filter(Boolean).pop() || repo.absPath, stage: [] };
      targets.set(repo, target);
    }
    const step = target.stage.find((item) => item.cwd === base);
    if (!step) target.stage.push({ cwd: base, paths: [path] });
    else if (!step.paths.includes(path)) step.paths.push(path);
  }
  return repositories.flatMap((repo) => targets.get(repo) ?? []);
}

/** {@link groupCommitTargets} for a chat working in `cwd`: the workspace, or a worktree with its own copies of the folders. */
export async function commitTargetsFor(rows: readonly FileChangeSummary[], cwd: string): Promise<CommitTarget[]> {
  if (!hasSeveralFolders()) return groupCommitTargets(rows, cwd, []);
  const repos = await lookupWorkspaceRepos({ checkoutPath: cwd, refresh: true });
  if (!repos) throw new Error('Could not read the repositories of this workspace');
  return groupCommitTargets(rows, cwd, repos);
}
