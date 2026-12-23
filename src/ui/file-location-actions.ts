import { isPairedDevice } from '../api/session-token';
import { relativeWorkspacePath } from '../lib/normalize-workspace-path';
import { openContextMenu, type MenuItem } from './context-menu';
import { addedFolderRootFor } from './file-tree-folders';
import { revealPathInSystemExplorer } from './reveal-in-system-explorer';
import { copyTextToClipboard } from './terminal-copy-shortcut';
import { showToast } from './toast';

export function revealFileLabel(): string {
  return /Mac/i.test(navigator.platform) ? 'Reveal in Finder' : 'Reveal in system explorer';
}

export function fileLocationActions(path: string, workspaceRoot?: string) {
  workspaceRoot = addedFolderRootFor(path) ?? workspaceRoot;
  const relative = workspaceRoot ? relativeWorkspacePath(workspaceRoot, path) ?? path : path;
  return {
    reveal: isPairedDevice() ? undefined : async () => {
      const result = await revealPathInSystemExplorer(relative, workspaceRoot);
      if (!result.ok) showToast(result.message, 'error');
    },
    copy: async () => {
      try { await copyTextToClipboard(relative); }
      catch { showToast('Could not copy the file path.', 'error'); }
    },
  };
}

/** Keep normal activation (line jumps, checkout guards and deleted-file review) on the owning row. */
export function showFileLinkMenu(event: MouseEvent, anchor: HTMLElement, file: {
  path: string;
  workspaceRoot?: string;
  open: () => void | Promise<void>;
  deleted?: boolean;
  beforeReveal?: () => Promise<boolean>;
}): void {
  event.preventDefault();
  event.stopPropagation();
  const { reveal, copy } = fileLocationActions(file.path, file.workspaceRoot);
  const run = (action: () => void | Promise<void>) => async () => {
    try { await action(); }
    catch (error) { showToast(error instanceof Error ? error.message : 'Could not open file.', 'error'); }
  };
  const items: MenuItem[] = [
    { id: 'open', label: file.deleted ? 'Review deletion' : 'Open in viewer', onSelect: run(file.open) },
  ];
  if (reveal && !file.deleted) {
    items.push({ id: 'reveal', label: revealFileLabel(), onSelect: run(async () => {
      if (!file.beforeReveal || await file.beforeReveal()) await reveal();
    }) });
  }
  items.push({ kind: 'separator' }, { id: 'copy-path', label: 'Copy path', onSelect: copy });
  openContextMenu({
    items, label: `Actions for ${file.path}`, restoreFocus: anchor,
    ...(event.clientX || event.clientY ? { clientX: event.clientX, clientY: event.clientY } : { anchor }),
  });
}
