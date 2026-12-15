import { getWorkspacePath } from '../state/workspace';
import { folderAtPath, getWorkspaceFolders, hasSeveralFolders, type WorkspaceFolder } from '../state/workspace-folders';
import { getGitPanelFileBrowseCwd } from './git-panel';
import { getFileTreeListingWorkspaceRoot } from './file-tree-listing-root';
import { normalizePanelPath, panelPathsEqual } from './panel-worktree-cwd';
import { displayWorktreeTitle } from './worktree-display';

/** Absolute cwd for new PTY sessions: same root as the file explorer (listing worktree when set, else git panel cwd, else main workspace). */
export function resolveFileExplorerTerminalCwd(): string {
  const listingRoot = getFileTreeListingWorkspaceRoot()?.trim();
  if (listingRoot) return listingRoot;
  const panelCwd = getGitPanelFileBrowseCwd()?.trim();
  if (panelCwd) return panelCwd;
  return getWorkspacePath().trim() || '.';
}

/** The added workspace folder a shell starts in, which is a place of its own rather than a worktree. */
function addedFolderAt(cwd: string): WorkspaceFolder | undefined {
  const folder = folderAtPath(cwd);
  return folder?.isMain ? undefined : folder;
}

/** True when cwd is a worktree distinct from the main workspace. */
export function isTerminalWorktreeCwd(cwd: string): boolean {
  const ws = getWorkspacePath().trim();
  if (!ws) return false;
  return !panelPathsEqual(cwd, ws) && !addedFolderAt(cwd);
}

/** Muted header suffix when browsing a task worktree (e.g. " · task-abc"). */
export function getTerminalCwdLabelSuffix(cwd: string): string {
  const folder = addedFolderAt(cwd);
  if (folder) return ` · ${folder.name}`;
  if (!isTerminalWorktreeCwd(cwd)) return '';
  return ` · ${displayWorktreeTitle({ path: cwd })}`;
}

/** PTY tab title: shell label plus workspace or worktree scope (e.g. "PowerShell 7 · workspace"). */
export function formatTerminalTabTitle(shellLabel: string, cwd: string): string {
  const label = shellLabel.trim() || 'Terminal';
  if (!isTerminalWorktreeCwd(cwd) && !addedFolderAt(cwd)) {
    return `${label} · ${hasSeveralFolders() ? getWorkspaceFolders()[0]!.name : 'workspace'}`;
  }
  const suffix = getTerminalCwdLabelSuffix(cwd);
  return suffix ? `${label}${suffix}` : label;
}

/** Tooltip for a PTY tab — full shell label and absolute cwd. */
export function formatTerminalTabTooltip(shellLabel: string, cwd: string): string {
  const label = shellLabel.trim() || 'Terminal';
  const scope = isTerminalWorktreeCwd(cwd)
    ? formatTerminalCwdHeader(cwd)
    : addedFolderAt(cwd)?.name ?? 'main workspace';
  return `${label} — ${scope}\n${cwd}`;
}

/** Short label for the terminal header cwd chip. */
export function formatTerminalCwdHeader(cwd: string): string {
  if (isTerminalWorktreeCwd(cwd)) {
    const title = displayWorktreeTitle({ path: cwd });
    return title === 'Worktree' ? title : `${title} (worktree)`;
  }
  const folder = addedFolderAt(cwd);
  if (folder) return folder.name;
  const normalized = normalizePanelPath(cwd);
  return normalized.split('/').filter(Boolean).pop() ?? cwd;
}

export interface TerminalShellHintOptions {
  /** File explorer root changed while a PTY tab is open elsewhere. */
  scopeChanged?: boolean;
  activeShellDiffers?: boolean;
}

/** Shell cwd hint text; reflects file-explorer worktree cwd and scope-change guidance. Empty when there is nothing to say. */
export function formatTerminalShellHint(
  cwd: string,
  options?: TerminalShellHintOptions,
): string {
  if (options?.scopeChanged && options?.activeShellDiffers) {
    const suffix = getTerminalCwdLabelSuffix(cwd);
    const label = suffix ? suffix.slice(3) : formatTerminalCwdHeader(cwd);
    return `File root changed — open a new terminal tab (+) to start in ${label}. Current shell keeps its directory.`;
  }
  if (isTerminalWorktreeCwd(cwd)) {
    return `Shell cwd: ${cwd} (file explorer worktree).`;
  }
  return '';
}

/** Compare two terminal cwd paths (undefined-safe via panel normalization). */
export function terminalCwdsEqual(a: string, b: string): boolean {
  return panelPathsEqual(a, b);
}
