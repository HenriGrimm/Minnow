/**
 * Which issues belong to a workspace. Every list, count and lookup asks here.
 *
 * An issue is stored under one folder and stays there. The open workspace shows
 * the issues of all its folders; any other path means that one folder alone.
 */

import { normalizeWorkspacePath, workspacePathsEqual } from '../lib/normalize-workspace-path';
import { folderAtPath, getWorkspaceFolders, hasSeveralFolders, isWorkspaceFolderPath } from '../state/workspace-folders';
import { getWorkspacePath } from '../state/workspace';
import type { IssueCard } from '../types';

function pathKey(path: string | undefined): string {
  const normalized = normalizeWorkspacePath(path ?? '');
  return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** The folders whose issues `workspacePath` shows. */
export function issueFolderPaths(workspacePath: string): string[] {
  const folders = getWorkspaceFolders();
  return folders.length > 1 && workspacePathsEqual(workspacePath, folders[0].path)
    ? folders.map((folder) => folder.path)
    : [workspacePath];
}

/**
 * A test for `issue.workspacePath`, built once and reused over a whole list.
 * `nested` also accepts issues stored under a directory inside the folder.
 */
export function issueWorkspaceMatcher(
  workspacePath: string,
  options: { nested?: boolean } = {},
): (issuePath: string | undefined) => boolean {
  const roots = issueFolderPaths(workspacePath).map(pathKey);
  return (issuePath) => {
    const key = pathKey(issuePath);
    return roots.some((root) => key === root ||
      Boolean(options.nested && root && key.startsWith(root.endsWith('/') ? root : `${root}/`)));
  };
}

/** True when the issue is stored in any folder of the open workspace. */
export function isIssueInOpenWorkspace(issue: Pick<IssueCard, 'workspacePath'>): boolean {
  return isWorkspaceFolderPath(issue.workspacePath);
}

/** Where work on an issue runs: the open workspace when it holds the issue's folder. */
export function issueRunWorkspacePath(issue: Pick<IssueCard, 'workspacePath'>): string {
  return isIssueInOpenWorkspace(issue) ? getWorkspacePath() : issue.workspacePath;
}

/** The added folder an issue is stored in, or undefined for the main folder and other workspaces. */
export function issueAddedFolder(issue: Pick<IssueCard, 'workspacePath'>) {
  const folder = folderAtPath(issue.workspacePath);
  return folder && !folder.isMain ? folder : undefined;
}

/** A path stored on an issue, as files in the open workspace are named: absolute in an added folder. */
export function issueFilePath(issue: Pick<IssueCard, 'workspacePath'>, path: string): string {
  const folder = issueAddedFolder(issue);
  const clean = path.trim().replace(/\\/g, '/');
  if (!folder || !clean || /^(?:[a-zA-Z]:\/|\/)/.test(clean)) return clean;
  return `${folder.path.replace(/\\/g, '/').replace(/\/+$/, '')}/${clean.replace(/^\.\//, '')}`;
}

/** The folder's name, only when the workspace has several. */
export function issueFolderLabel(issue: Pick<IssueCard, 'workspacePath'>): string {
  return hasSeveralFolders() ? folderAtPath(issue.workspacePath)?.name ?? '' : '';
}
