/**
 * Which folder's issues a GitHub repository belongs to, when the workspace has
 * several folders.
 *
 * One repository maps to one tracker: the folder whose issues are already linked
 * to it, otherwise the main folder. Cards are matched by the repository they sync
 * with, not by folder, so `api#12` is found whether it was imported while `api`
 * was open on its own or from a workspace that contains it.
 */

import { forgeScopeKey, importScopes, repoSlug, resolveIssueForgeScope, type IssueForgeScope } from '../issues/github-repo-scope';
import { issueFolderPaths } from '../issues/workspace-scope';
import { normalizeWorkspacePath, workspacePathsEqual } from '../lib/normalize-workspace-path';
import type { IssueCard, IssueGithubLink } from '../types';
import { listIssues } from './issues-store';
import { getWorkspacePath } from './workspace';
import { hasSeveralFolders } from './workspace-folders';
import { lookupWorkspaceRepos, type WorkspaceRepo } from './workspace-repos';

export const REPOS_UNREADABLE_ERROR = 'Could not read this workspace’s repositories. Try again in a moment.';

/**
 * The repos of the folder an issue is stored in. A failed lookup is only treated
 * as "no repos" in a one-folder workspace: with several, guessing could write to
 * the wrong repository.
 */
export async function issueHomeRepos(workspacePath: string): Promise<WorkspaceRepo[]> {
  if (!workspacePath) return [];
  const repos = await lookupWorkspaceRepos({ workspacePath });
  if (!repos && hasSeveralFolders()) throw new Error(REPOS_UNREADABLE_ERROR);
  return repos ?? [];
}

export interface GithubTrackers {
  /** Every repo an import lists issues from, with the tracker its issues go to. */
  scopes: IssueForgeScope[];
  /** The card linked to one issue of the repo a scope names, in any folder. */
  find(number: number, scope: IssueForgeScope): IssueCard | undefined;
}

const isGithub = (repo: WorkspaceRepo) =>
  (repo.remote?.host === 'github' || repo.remote?.host === 'github-enterprise') && Boolean(repoSlug(repo));

/** Null when `workspacePath` is one folder on its own, where a card's folder already says which tracker it is in. */
export async function loadGithubTrackers(workspacePath: string): Promise<GithubTrackers | null> {
  const main = getWorkspacePath();
  const folders = issueFolderPaths(main).map(normalizeWorkspacePath);
  if (folders.length < 2 || !folders.some((path) => workspacePathsEqual(path, workspacePath))) return null;

  const homes = new Map<string, WorkspaceRepo[]>();
  await Promise.all(folders.map(async (path) => { homes.set(path, await issueHomeRepos(path)); }));
  const all = homes.get(folders[0])!;

  /** The repo's own path: one spelling for `@api` seen from web and `.` seen from api. */
  const repoPath = (path: string): string =>
    all.find((repo) => [repo.absPath, ...(repo.alsoAt ?? [])].some((at) => workspacePathsEqual(at, path)))?.absPath ?? path;
  const homeOf = (path: string) => folders.find((folder) => workspacePathsEqual(folder, path));
  const scopePath = (scope: IssueForgeScope): string => {
    const repos = homes.get(homeOf(scope.cwd) ?? '') ?? [];
    return repoPath(repos.find((repo) => repo.id === (scope.repo ?? '.'))?.absPath ?? scope.cwd);
  };
  const links = (issue: IssueCard): IssueGithubLink[] => [issue.github, ...(issue.githubReplicas ?? [])]
    .filter((link): link is IssueGithubLink => Boolean(link));
  const linkPath = (issue: IssueCard, github: IssueGithubLink): string => {
    const home = homeOf(issue.workspacePath);
    if (!home) return '';
    try {
      return scopePath(resolveIssueForgeScope({ ...issue, github }, homes.get(home) ?? []));
    } catch {
      return '';
    }
  };

  const find = (number: number, scope: IssueForgeScope) => {
    const path = scopePath(scope);
    return listIssues().find((issue) => links(issue).some((link) =>
      link.number === number && workspacePathsEqual(linkPath(issue, link), path)));
  };

  const linkedHomes = new Map<string, Set<string>>();
  for (const issue of listIssues()) {
    for (const link of links(issue)) {
      const path = linkPath(issue, link);
      if (path) linkedHomes.set(path, (linkedHomes.get(path) ?? new Set()).add(homeOf(issue.workspacePath)!));
    }
  }
  const scopes: IssueForgeScope[] = [];
  for (const repo of all.filter(isGithub)) {
    const linked = linkedHomes.get(repo.absPath);
    const own = folders.find((folder) => [repo.absPath, ...(repo.alsoAt ?? [])].some((at) => workspacePathsEqual(at, folder)));
    const tracker = !linked ? folders[0]
      : own && linked.has(own) ? own
        : folders.find((folder) => linked.has(folder))!;
    const seenFrom = (homes.get(tracker) ?? []).find((candidate) =>
      workspacePathsEqual(repoPath(candidate.absPath), repo.absPath));
    const [scope] = seenFrom ? scopesFor(tracker, homes.get(tracker)!, seenFrom) : [];
    if (scope && !scopes.some((known) => forgeScopeKey(known) === forgeScopeKey(scope))) scopes.push(scope);
  }
  return { scopes, find };
}

/** The scope a folder's own import would use, or the `@api` one for a repo in another folder. */
function scopesFor(cwd: string, repos: readonly WorkspaceRepo[], repo: WorkspaceRepo): IssueForgeScope[] {
  if (repo.folderId) return [{ cwd, repo: repo.id, slug: repoSlug(repo) }];
  const own = importScopes(cwd, repos);
  return own.filter((scope) => (scope.repo ?? '.') === repo.id);
}
