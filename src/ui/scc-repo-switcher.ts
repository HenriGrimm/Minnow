/**
 * Source Control repo switcher for workspaces that hold several repos.
 *
 * The center and the sidebar git panel already run every git/forge call in one
 * panel cwd. Choosing a repo points that cwd at the repo's root; the server
 * accepts a repo root discovered inside the workspace (server/git/middleware.js).
 *
 * "All repositories" is a separate choice: Changes and Pull requests can show
 * every repo at once, while History, Branches and the rest always show one.
 */

import type { MenuItem } from './context-menu';
import { resolveRepoForPath, type WorkspaceRepo } from '../state/workspace-repos';
import { folderAtPath, getWorkspaceFolders, hasSeveralFolders } from '../state/workspace-folders';
import { worktreePathsEqual } from '../lib/worktree-list-parse';
import { describeRepoStatus, getRepoStatus } from './scc-repo-status';

const STORAGE_PREFIX = 'minnow.scc.repo:';
const SCOPE_PREFIX = 'minnow.scc.all-repos:';
const repoPicks = new Map<string, string>();
const scopePicks = new Map<string, boolean>();

const pathKey = (workspacePath: string) => workspacePath.replace(/\\/g, '/').toLowerCase();

function storageKey(workspacePath: string): string {
  return `${STORAGE_PREFIX}${pathKey(workspacePath)}`;
}

/** Last repo the viewer picked for this workspace (per-viewer convenience). */
export function readRememberedRepo(workspacePath: string): string | null {
  const key = storageKey(workspacePath);
  const picked = repoPicks.get(key);
  if (picked) return picked;
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function rememberRepo(workspacePath: string, repoId: string): void {
  const key = storageKey(workspacePath);
  repoPicks.set(key, repoId);
  try {
    globalThis.localStorage?.setItem(key, repoId);
  } catch {
    /* Storage may be blocked. Keep the pick for this view. */
  }
}

/**
 * Whether Changes and Pull requests show every repo. A workspace of several
 * folders starts that way; one folder of repos keeps opening on a single repo.
 */
export function readAllRepositories(workspacePath: string): boolean {
  const key = `${SCOPE_PREFIX}${pathKey(workspacePath)}`;
  let picked = scopePicks.get(key);
  if (picked === undefined) {
    try {
      const stored = globalThis.localStorage?.getItem(key);
      if (stored === 'true' || stored === 'false') picked = stored === 'true';
    } catch { /* Storage may be blocked. */ }
  }
  return picked ?? hasSeveralFolders();
}

export function rememberAllRepositories(workspacePath: string, all: boolean): void {
  const key = `${SCOPE_PREFIX}${pathKey(workspacePath)}`;
  scopePicks.set(key, all);
  try {
    globalThis.localStorage?.setItem(key, String(all));
  } catch { /* Keep the choice for this view. */ }
}

export function resetRepoPicksForTests(): void {
  repoPicks.clear();
  scopePicks.clear();
}

/**
 * The panel cwd for a repo: undefined for a repo at the workspace root (the
 * panels' "main checkout"), else the repo's absolute root.
 */
export function repoPanelCwd(repo: WorkspaceRepo): string | undefined {
  return repo.isRoot ? undefined : repo.absPath;
}

/** The repo a panel cwd points at, or null (e.g. a worktree outside the workspace). */
export function repoForPanelCwd(
  panelCwd: string | undefined,
  repos: readonly WorkspaceRepo[],
  workspacePath: string,
): WorkspaceRepo | null {
  if (!panelCwd || worktreePathsEqual(panelCwd, workspacePath)) {
    return repos.find((repo) => repo.isRoot) ?? null;
  }
  return repos.find((repo) => worktreePathsEqual(repo.absPath, panelCwd)) ?? null;
}

/**
 * The repo to show when the center opens on the workspace itself: the
 * remembered pick, else the repo of the active editor file, else the root
 * repo, else the first. Null when there is nothing to choose.
 */
export function pickDefaultRepo(
  repos: readonly WorkspaceRepo[],
  input: { workspacePath: string; activeFilePath?: string | null; remembered?: string | null },
): WorkspaceRepo | null {
  if (!repos.length) return null;
  const remembered = input.remembered ? repos.find((repo) => repo.id === input.remembered) : undefined;
  if (remembered) return remembered;
  if (input.activeFilePath) {
    const hit = resolveRepoForPath(input.activeFilePath, repos, input.workspacePath);
    if (hit) return hit;
  }
  return repos.find((repo) => repo.isRoot) ?? repos[0];
}

/**
 * Short name for a repo: its folder's name, plus the path below it when the
 * folder holds more than one. `owner/name` is the hint.
 */
export function repoLabel(repo: WorkspaceRepo): { label: string; hint?: string } {
  const slug = repo.remote?.owner && repo.remote.name ? `${repo.remote.owner}/${repo.remote.name}` : undefined;
  if (repo.folderId) {
    const below = repo.id.split('/').slice(1).join('/');
    const folder = repo.folderName || repo.folderId;
    return { label: below ? `${folder} › ${below}` : folder, hint: slug };
  }
  if (repo.id !== '.') return { label: repo.id, hint: slug };
  return { label: (hasSeveralFolders() && getWorkspaceFolders()[0]?.name) || 'Workspace root', hint: slug };
}

/** Labels by repo id. Two folders with the same name are told apart by where they are. */
export function repoLabels(repos: readonly WorkspaceRepo[]): Map<string, string> {
  const labels = new Map(repos.map((repo) => [repo.id, repoLabel(repo).label]));
  const seen = new Map<string, number>();
  for (const label of labels.values()) seen.set(label, (seen.get(label) ?? 0) + 1);
  for (const repo of repos) {
    const label = labels.get(repo.id)!;
    const parent = repo.absPath.split(/[\\/]/).filter(Boolean).at(-2);
    if ((seen.get(label) ?? 0) > 1 && parent) labels.set(repo.id, `${label} (${parent})`);
  }
  return labels;
}

/** Names of other workspace folders that are part of this same repo. */
export function repoSharedFolders(repo: WorkspaceRepo): string[] {
  return (repo.alsoAt ?? []).map((path) => folderAtPath(path)?.name ?? path);
}

/** Workspace folders that are gone or on an unplugged drive. Their repos can't be listed. */
export function missingWorkspaceFolders(): { id: string; name: string; path: string }[] {
  return getWorkspaceFolders().filter((folder) => folder.exists === false);
}

/** Second line of a repo row: branch and change count once read, else its remote. */
export function repoRowHint(repo: WorkspaceRepo): string | undefined {
  return describeRepoStatus(getRepoStatus(repo)) || repoLabel(repo).hint;
}

/** Menu rows for the switcher. `all` adds "All repositories" above the repos. */
export function buildRepoMenuItems(
  repos: readonly WorkspaceRepo[],
  currentId: string | null,
  onPick: (repo: WorkspaceRepo) => void,
  all?: { selected: boolean; onPick: () => void },
): MenuItem[] {
  const labels = repoLabels(repos);
  return [
    ...(all ? [{
      id: 'repos:all', label: 'All repositories', checked: all.selected, onSelect: all.onPick,
    } as MenuItem] : []),
    { kind: 'heading', label: 'Repository' },
    ...repos.map((repo): MenuItem => ({
      id: `repo:${repo.id}`, label: labels.get(repo.id)!, hint: repoRowHint(repo),
      checked: !all?.selected && repo.id === currentId, onSelect: () => onPick(repo),
    })),
    ...missingWorkspaceFolders().map((folder): MenuItem => ({
      id: `missing:${folder.id}`, label: folder.name, hint: 'Not found', disabled: true, onSelect: () => {},
    })),
  ];
}
