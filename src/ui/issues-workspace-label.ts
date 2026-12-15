import { issueAssignedRepoIds, issueRepoPath, type IssueLocationFilter } from '../issues/repo-scope';
import { repoIdInWorkspace } from '../lib/issue-folder-repos.mjs';
import { normalizeWorkspacePath, relativeWorkspacePath, workspacePathsEqual } from '../lib/normalize-workspace-path';
import { folderAtPath, getWorkspaceFolder, getWorkspaceFolders, hasSeveralFolders, isWorkspaceFolderPath } from '../state/workspace-folders';
import type { WorkspaceRepo } from '../state/workspace-repos';
import type { IssueCard } from '../types';

export type IssueWorkspaceFilter = Pick<IssueLocationFilter, 'path' | 'exact' | 'folder'> & { label: string };

export interface IssueWorkspaceContext {
  workspacePath: string;
  workspaceLabel: string;
  repos: readonly WorkspaceRepo[];
  qualifyLabels?: boolean;
}

/** One filter per folder: the issues stored there and those that target it. Empty with a single folder. */
export function issueFolderFilters(): IssueWorkspaceFilter[] {
  return hasSeveralFolders()
    ? getWorkspaceFolders().map(({ name, path }) => ({ path, label: name, folder: true }))
    : [];
}

/** False once the folder a filter names has left the workspace. */
export function issueFilterStillApplies(filter: IssueWorkspaceFilter | undefined): boolean {
  return !filter?.folder || hasSeveralFolders() && isWorkspaceFolderPath(filter.path);
}

/** The directory a repo id, or a part of one, stands for. */
export function repoIdPath(root: string, id: string): string {
  if (!id.startsWith('@')) return issueRepoPath(root, id);
  const [folderId, ...rest] = id.slice(1).split('/');
  const folder = getWorkspaceFolder(folderId);
  return folder ? [folder.path.replace(/[\\/]+$/, ''), ...rest].join('/') : '';
}

/** `@api/services/auth` as people read it: `api/services/auth`. */
export function repoDisplayLabel(repo: string, issueFolderId?: string): string {
  const id = repoIdInWorkspace(issueFolderId, repo);
  if (id === '.' && hasSeveralFolders()) return getWorkspaceFolder('.')?.name ?? id;
  if (!id.startsWith('@')) return id;
  const [folderId, ...rest] = id.slice(1).split('/');
  return [getWorkspaceFolder(folderId)?.name ?? folderId, ...rest].join('/');
}

export function issueWorkspaceTargets(issue: IssueCard, context: IssueWorkspaceContext): IssueWorkspaceFilter[] {
  const path = normalizeWorkspacePath(issue.workspacePath);
  if (!path) return [];
  const relative = relativeWorkspacePath(context.workspacePath, path);
  const rootLabel = context.workspaceLabel || normalizeWorkspacePath(context.workspacePath).split('/').at(-1) || context.workspacePath;
  const folder = hasSeveralFolders() ? folderAtPath(path) : undefined;
  const workspace = folder && !folder.isMain ? folder.name : relative ? (relative === '.' ? rootLabel : `${rootLabel}/${relative}`) : path.split('/').at(-1) || path;
  const prefix = relative && !context.qualifyLabels ? (relative === '.' ? '' : relative) : workspace;
  const repos = issueAssignedRepoIds(issue, context.workspacePath, context.repos);
  return (repos.length ? repos : ['.']).map((repo) => {
    const target = issueRepoPath(path, repo, context.repos);
    return {
      label: repo.startsWith('@') ? `${repoDisplayLabel(repo)}${target ? '' : ' (not in this workspace)'}`
        : repo === '.' ? (prefix || workspace) : prefix ? `${prefix}/${repo}` : repo,
      path: target,
      exact: repos.length > 0,
      ...(folder && !repos.length ? { folder: true } : {}),
    };
  });
}

export function issueWorkspaceSortLabel(issue: IssueCard, context: IssueWorkspaceContext): string {
  return issueWorkspaceTargets(issue, context).map((target) => target.label).join(', ') || 'No workspace';
}

export function createIssueWorkspaceLabel(
  targets: readonly IssueWorkspaceFilter[],
  className: string,
  selected: IssueWorkspaceFilter | undefined,
  onSelect: (filter?: IssueWorkspaceFilter) => void,
): HTMLElement {
  const label = document.createElement('span');
  label.className = `issues-workspace-label ${className}`;
  if (!targets.length) {
    label.textContent = 'No workspace';
    return label;
  }

  for (const [index, target] of targets.entries()) {
    const active = Boolean(selected && workspacePathsEqual(selected.path, target.path) &&
      Boolean(selected.exact) === Boolean(target.exact));
    if (!target.path) {
      label.append(index > 0 ? `, ${target.label}` : target.label);
      continue;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'issues-workspace-label__filter';
    button.textContent = target.label;
    button.title = target.path;
    button.setAttribute('aria-label', `Filter by ${target.label}`);
    button.setAttribute('aria-pressed', String(active));
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      onSelect(active ? undefined : target);
    });
    if (index > 0) label.append(', ');
    label.appendChild(button);
  }
  label.title = targets.map((target) => target.path || target.label).join('\n');
  return label;
}
