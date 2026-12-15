/**
 * Adding, removing, renaming and locating the folders of a workspace.
 *
 * One set of flows behind every entry point: the workspace menu, the file tree,
 * the command palette, a dropped folder and an approval card.
 */

import '../styles/workspace-folders.css';
import {
  addWorkspaceFolder,
  checkWorkspaceFolder,
  makeWorkspaceMainFolder,
  relocateWorkspace,
  relocateWorkspaceFolder,
  removeWorkspaceFolder,
  renameWorkspace,
  renameWorkspaceFolder,
  WorkspaceFolderApiError,
  type WorkspaceFolder,
  type WorkspaceFolderSummary,
} from '../config/workspace-api';
import { isPairedDevice } from '../api/session-token';
import { normalizeWorkspacePath } from '../lib/normalize-workspace-path';
import { getFilePanelState, patchFilePanelState } from '../state/file-panel';
import { applyWorkspaceFolders, getWorkspaceLabel, getWorkspacePath, isCurrentWindowWorkspace } from '../state/workspace';
import { folderTreeKey, getWorkspaceFolders } from '../state/workspace-folders';
import { appAlert, appConfirm, appPrompt } from './app-dialog';
import { createButton } from './components/button';
import { openDialog } from './components/dialog';
import type { MenuItem } from './context-menu';
import { createIcon } from './icon';
import { notify, showToast } from './toast';
import { openWorkspaceFolderPicker } from './workspace-folder-picker';

/** Folders are changed on the computer running Minnow; a paired phone only sees them. */
export function canEditWorkspaceFolders(): boolean {
  return !isPairedDevice();
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const baseName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;

function parentOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return cut > 0 ? trimmed.slice(0, cut) : trimmed;
}

async function pickFolder(title: string, near = getWorkspacePath()): Promise<string | null> {
  const result = await openWorkspaceFolderPicker({
    title, confirmVerb: 'Choose', elevated: true, initialPath: parentOf(near),
  });
  return result.cancelled ? null : result.path;
}

/**
 * The folder an approval could add, or null when there is none worth offering:
 * the path is in the workspace already, is Minnow's own data, or is too broad.
 */
export async function suggestFolderFor(path: string): Promise<string | null> {
  if (!canEditWorkspaceFolders() || !getWorkspacePath()) return null;
  try {
    return (await checkWorkspaceFolder(path, { workspace: getWorkspacePath(), enclosing: true })).path;
  } catch {
    return null;
  }
}

/**
 * "Add … to workspace…" for an approval card, or null when nothing fits.
 * `onAdded` says whether the folder alone settles the request: a command may do
 * more than reach the folder, so that one still needs an answer.
 */
export async function createFolderOffer(
  action: { outsidePath?: string; kind: string; floor?: boolean; risk: string } | null | undefined,
  onAdded: (settles: boolean) => void,
  onOpenChange: (open: boolean) => void = () => {},
): Promise<HTMLButtonElement | null> {
  if (!action?.outsidePath || action.floor || action.risk === 'high') return null;
  const folder = await suggestFolderFor(action.outsidePath);
  if (!folder) return null;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = `Add ${baseName(folder)} to workspace…`;
  button.title = folder;
  button.addEventListener('click', () => {
    onOpenChange(true);
    void addFoldersToWorkspace([folder]).then((added) => {
      onOpenChange(false);
      if (!added.length) return;
      button.remove();
      onAdded(action.kind === 'edit' || action.kind === 'read');
    });
  });
  return button;
}

// ── Adding ───────────────────────────────────────────────────────────────────

interface Pick {
  path: string;
  summary?: WorkspaceFolderSummary;
  error?: WorkspaceFolderApiError;
  /** The person agreed to swap out the folders inside this one. */
  replace?: boolean;
}

/** What a folder brings, as label and text pairs. Only what is there is listed. */
export function describeFolderSummary(name: string, summary: WorkspaceFolderSummary): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  const { repositories, issues, memories, chats, instructions } = summary;
  if (repositories.length === 0) rows.push(['Repository', 'None. Source Control skips this folder.']);
  else if (repositories.length === 1) {
    const [repo] = repositories;
    rows.push(['Repository', repo!.branch ? `${repo!.name} on ${repo!.branch}` : repo!.name]);
  } else rows.push(['Repositories', repositories.map((repo) => repo.name).join(', ')]);
  if (issues.open > 0) {
    rows.push(['Issues', `${plural(issues.open, 'open issue')} ${issues.open === 1 ? 'shows' : 'show'} up here${issues.prefix ? ` and ${issues.open === 1 ? 'keeps its' : 'keep their'} ${issues.prefix}- ${issues.open === 1 ? 'number' : 'numbers'}` : ''}`]);
  }
  if (memories > 0) rows.push(['Memory', `${plural(memories, 'project memory', 'project memories')} ${memories === 1 ? 'becomes' : 'become'} available to agents`]);
  if (chats > 0) rows.push(['Chats', `${plural(chats, 'chat')} ${chats === 1 ? 'stays' : 'stay'} in ${name}'s own workspace`]);
  if (instructions.length > 0) rows.push(['Instructions', `Agents follow its ${instructions.join(' and ')} for work in this folder`]);
  return rows;
}

function renderPick(pick: Pick, actions: { remove: () => void; replace: () => void; openOwn: () => void }): HTMLElement {
  const card = document.createElement('li');
  card.className = 'ws-folder-pick';
  const head = document.createElement('div');
  head.className = 'ws-folder-pick__head';
  const text = document.createElement('div');
  text.className = 'ws-folder-pick__text';
  const name = document.createElement('span');
  name.className = 'ws-folder-pick__name';
  name.textContent = baseName(pick.path);
  const path = document.createElement('span');
  path.className = 'ws-folder-pick__path';
  path.textContent = pick.path;
  path.title = pick.path;
  text.append(name, path);
  head.append(createIcon('folder', { size: 16 }), text,
    createButton({ label: 'Remove', variant: 'ghost', size: 'sm', ariaLabel: `Leave out ${baseName(pick.path)}`, onClick: actions.remove }));
  card.append(head);

  if (pick.error && !pick.replace) {
    card.classList.add('ws-folder-pick--refused');
    const note = document.createElement('p');
    note.className = 'ws-folder-pick__error';
    note.setAttribute('role', 'alert');
    note.textContent = pick.error.message;
    card.append(note);
    if (pick.error.code === 'contains-folder') {
      const inner = String(pick.error.details.folderName ?? 'the folder inside it');
      card.append(createButton({ label: `Use this instead of ${inner}`, variant: 'secondary', size: 'sm', onClick: actions.replace }));
    } else if (pick.error.code === 'contains-main') {
      card.append(createButton({ label: 'Open as its own workspace', variant: 'secondary', size: 'sm', onClick: actions.openOwn }));
    }
    return card;
  }
  const facts = document.createElement('dl');
  facts.className = 'ws-folder-pick__facts';
  for (const [label, value] of pick.summary ? describeFolderSummary(baseName(pick.path), pick.summary) : []) {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value;
    facts.append(dt, dd);
  }
  card.append(facts);
  return card;
}

async function inspect(path: string, others: string[]): Promise<Pick> {
  try {
    const checked = await checkWorkspaceFolder(path, { workspace: getWorkspacePath(), others, summary: true });
    return { path: checked.path, summary: checked.summary };
  } catch (error) {
    if (error instanceof WorkspaceFolderApiError) return { path, error };
    return { path, error: new WorkspaceFolderApiError(message(error), 'failed') };
  }
}

/**
 * Show what each folder brings, then add them. Without `paths` it starts with
 * the folder picker. Resolves with the folders that were added.
 */
export async function addFoldersToWorkspace(paths: string[] = []): Promise<WorkspaceFolder[]> {
  if (!canEditWorkspaceFolders()) {
    showToast('Add folders on the computer running Minnow.', 'error');
    return [];
  }
  const start = paths.length ? paths : [await pickFolder('Add a folder')].filter((path): path is string => Boolean(path));
  if (start.length === 0) return [];

  const picks: Pick[] = [];
  const added: WorkspaceFolder[] = [];
  const list = document.createElement('ul');
  list.className = 'ws-folder-picks';
  const status = document.createElement('p');
  status.className = 'ws-folder-status';
  status.setAttribute('role', 'status');
  const more = createButton({ label: 'Choose another folder…', variant: 'ghost', size: 'sm', icon: 'addFolder',
    onClick: async () => {
      dialog.setBusy(true);
      const path = await pickFolder('Add a folder').finally(() => { dialog.setBusy(false); paint(); });
      if (path) await include([path]);
    } });
  const body = document.createElement('div');
  body.append(list, more, status);

  const ready = () => picks.filter((pick) => !pick.error || pick.replace);
  const addButton = () => dialog.footer.querySelector<HTMLButtonElement>('[data-dialog-action="add"]')!;
  const paint = () => {
    list.replaceChildren(...picks.map((pick) => renderPick(pick, {
      remove: () => { picks.splice(picks.indexOf(pick), 1); paint(); },
      replace: () => { pick.replace = true; void describeReplacement(pick); },
      openOwn: () => { dialog.close(null); void openFolderAsWorkspace(pick.path); },
    })));
    const count = ready().length;
    const button = addButton();
    button.disabled = count === 0;
    const label = button.querySelector('.mn-btn__label') ?? button;
    label.textContent = count > 1 ? `Add ${count} folders` : 'Add folder';
  };
  const describeReplacement = async (pick: Pick) => {
    paint();
    const checked = await checkWorkspaceFolder(pick.path, { workspace: getWorkspacePath(), summary: true, replace: true }).catch(() => null);
    if (checked?.summary) { pick.summary = checked.summary; paint(); }
  };
  const include = async (next: string[]) => {
    status.textContent = 'Looking at the folder…';
    for (const path of next) {
      const key = normalizeWorkspacePath(path);
      if (picks.some((pick) => normalizeWorkspacePath(pick.path) === key)) continue;
      picks.push(await inspect(path, ready().map((pick) => pick.path)));
    }
    status.textContent = '';
    paint();
  };

  const dialog = openDialog({
    title: `Add to ${getWorkspaceLabel() || 'this workspace'}`,
    description: 'Agents, search and Source Control cover it straight away. Nothing on disk moves or changes.',
    body,
    size: 'lg',
    actions: [
      { id: 'cancel', label: 'Cancel' },
      { id: 'add', label: 'Add folder', variant: 'primary', run: async () => {
        for (const pick of ready()) {
          try {
            const result = await addWorkspaceFolder(pick.path, { replace: pick.replace, workspace: getWorkspacePath() });
            applyWorkspaceFolders(result);
            if (result.folder) added.push(result.folder);
            picks.splice(picks.indexOf(pick), 1);
          } catch (error) {
            pick.replace = false;
            pick.error = error instanceof WorkspaceFolderApiError ? error : new WorkspaceFolderApiError(message(error), 'failed');
          }
        }
        if (picks.length === 0) return true;
        paint();
        return false;
      } },
    ],
  });
  addButton().disabled = true;
  await include(start);
  await dialog.closed;

  if (added.length) {
    // New folders open in the tree, so the result of adding is visible.
    const open = added.map(folderTreeKey);
    patchFilePanelState({ expandedDirs: [...new Set([...getFilePanelState().expandedDirs, ...open])] });
    const names = added.map((folder) => folder.name).join(' and ');
    showToast(`Added ${names}. Running chats can use ${added.length === 1 ? 'it' : 'them'} from their next step.`);
  }
  return added;
}

// ── Removing ─────────────────────────────────────────────────────────────────

async function runningChatCount(): Promise<number> {
  const [{ sessionState, getChatsForWorkspace }, { isChatRunningRemotely }] = await Promise.all([
    import('../state/sessions'), import('../chat/remote-turn-state'),
  ]);
  if (!sessionState) return 0;
  return getChatsForWorkspace(getWorkspacePath(), sessionState).filter((chat) => isChatRunningRemotely(chat.id)).length;
}

export async function removeFolderFromWorkspace(folder: WorkspaceFolder): Promise<boolean> {
  const key = folderTreeKey(folder);
  const tabs = await import('./file-viewer-tab-store');
  if (tabs.listViewerTabs().some((tab) => tab.isDirty && tab.path.startsWith(`${key}/`))) {
    const { confirmWorkspaceDrafts } = await import('./file-viewer');
    if (!await confirmWorkspaceDrafts({ title: `Remove ${folder.name}?`, reason: 'removing the folder', within: key })) return false;
  }
  const running = await runningChatCount();
  if (running > 0 && !await appConfirm(
    `${plural(running, 'chat is', 'chats are')} running in this workspace. Agents lose access to ${folder.name} at their next step. Nothing on disk changes.`,
    { title: `Remove ${folder.name}?`, confirmLabel: 'Remove folder' },
  )) return false;

  try {
    applyWorkspaceFolders(await removeWorkspaceFolder(folder.id, getWorkspacePath()));
  } catch (error) {
    showToast(message(error), 'error');
    return false;
  }
  const { syncViewerAfterPathChange } = await import('./file-tree-ops');
  syncViewerAfterPathChange(key, null, 'delete');
  const workspace = getWorkspacePath();
  notify({
    title: `Removed ${folder.name}`,
    message: 'Nothing on disk changed. Its issues and memories show only in its own workspace again.',
    actions: [{ label: 'Undo', run: async () => {
      const result = await addWorkspaceFolder(folder.path, { workspace });
      if (folder.name !== result.folder?.name && result.folder) {
        applyWorkspaceFolders(await renameWorkspaceFolder(result.folder.id, folder.name, workspace));
      } else applyWorkspaceFolders(result);
    } }],
  });
  return true;
}

// ── Naming and locating ──────────────────────────────────────────────────────

export async function renameFolder(folder: WorkspaceFolder): Promise<void> {
  const name = await appPrompt('The folder on disk keeps its name.', folder.name, { title: `Rename ${folder.name} in this workspace`, confirmLabel: 'Rename' });
  if (name === null || name.trim() === folder.name) return;
  try { applyWorkspaceFolders(await renameWorkspaceFolder(folder.id, name, getWorkspacePath())); }
  catch (error) { await appAlert(message(error), 'Could not rename the folder'); }
}

export async function renameCurrentWorkspace(): Promise<void> {
  const name = await appPrompt('Leave it empty to use the main folder\'s name. Nothing on disk changes.', getWorkspaceLabel(), { title: 'Rename workspace', confirmLabel: 'Rename' });
  if (name === null || name.trim() === getWorkspaceLabel()) return;
  try { applyWorkspaceFolders(await renameWorkspace(name, getWorkspacePath())); }
  catch (error) { await appAlert(message(error), 'Could not rename the workspace'); }
}

/** Point a folder that moved at its new place. */
export async function locateFolder(folder: WorkspaceFolder): Promise<void> {
  const path = await pickFolder(`Locate ${folder.name}`, folder.path);
  if (!path) return;
  try {
    applyWorkspaceFolders(await relocateWorkspaceFolder(folder.id, path, getWorkspacePath()));
    showToast(`${folder.name} is back`);
  } catch (error) { await appAlert(message(error), `Could not use this folder for ${folder.name}`); }
}

// ── The main folder ──────────────────────────────────────────────────────────

let changingMain = false;

/**
 * Reload this window on the workspace's new main folder. Everything on screen
 * was built with paths relative to the old one, so nothing is kept.
 */
export async function openAtNewMainFolder(path: string): Promise<void> {
  // The window that made the change hears about it too, and goes there itself.
  if (changingMain) return;
  const { setWorkspacePath } = await import('../config/workspace-api');
  const retarget = window.minnow?.window?.switchWorkspace;
  await setWorkspacePath(path);
  if (!retarget) { window.location.reload(); return; }
  const result = await retarget(path);
  if (!result.ok) showToast(result.error, 'error');
}

export async function makeMainFolder(folder: WorkspaceFolder): Promise<boolean> {
  const main = getWorkspaceFolders()[0];
  if (!main || changingMain) return false;
  const confirmed = await appConfirm(
    `New threads, worktrees and issues will start in ${folder.name}, and relative paths will mean files there. Chats stay in this workspace. Each folder keeps its own issues, memories and dev servers, and nothing on disk changes. This window reloads.`,
    { title: `Make ${folder.name} the main folder?`, confirmLabel: 'Make main folder' },
  );
  if (!confirmed) return false;
  const { confirmWorkspaceDrafts } = await import('./file-viewer');
  if (!await confirmWorkspaceDrafts({ title: 'Change the main folder?', reason: 'changing the main folder' })) return false;
  const old = getWorkspacePath();
  changingMain = true;
  let next = '';
  try {
    // Saved now, because the server rewrites these paths as part of the change.
    const [{ persistFilePanelForWorkspace }, { persistTerminalForWorkspace }] = await Promise.all([
      import('../state/file-panel'), import('../config/terminal-meta'),
    ]);
    await persistFilePanelForWorkspace(old);
    await persistTerminalForWorkspace(old);
    next = (await makeWorkspaceMainFolder(folder.id, old)).path;
  } catch (error) {
    await appAlert(message(error), `Could not make ${folder.name} the main folder`);
    return false;
  } finally { changingMain = false; }
  await openAtNewMainFolder(next);
  return true;
}

/**
 * The main folder was moved, or its drive has a new letter: take the whole
 * workspace there. Returns the new path, or null when nothing changed.
 */
export async function locateWorkspace(path: string, label: string): Promise<string | null> {
  if (changingMain) return null;
  // It is most often beside where it was.
  const chosen = await pickFolder(`Locate ${label}`, path);
  if (!chosen) return null;
  changingMain = true;
  let moved;
  try { moved = await relocateWorkspace(path, chosen); }
  catch (error) {
    await appAlert(message(error), `Could not use this folder for ${label}`);
    return null;
  } finally { changingMain = false; }
  if (moved.warnings.length) await appAlert(moved.warnings.join('\n\n'), `${label} is back`);
  else showToast(`${label} is back, with its chats and settings`);
  if (isCurrentWindowWorkspace(path)) await openAtNewMainFolder(moved.path);
  return moved.path;
}

// ── Going to a folder ────────────────────────────────────────────────────────

/** In its own window where there are windows, otherwise by switching this one. */
export async function openFolderAsWorkspace(path: string): Promise<void> {
  const openWorkspace = window.minnow?.window?.openWorkspace;
  if (openWorkspace) {
    const result = await openWorkspace(path);
    if (!result.ok) showToast(result.error, 'error');
    return;
  }
  const { executeWorkspaceSwitch } = await import('./workspace-switch-guard');
  await executeWorkspaceSwitch(path);
}

export async function openTerminalInFolder(folder: WorkspaceFolder): Promise<void> {
  const { openNewTerminal } = await import('./terminal-command-launcher');
  await openNewTerminal({ cwd: folder.path }).catch((error: unknown) => showToast(message(error), 'error'));
}

async function revealFolder(folder: WorkspaceFolder): Promise<void> {
  const { revealPathInSystemExplorer } = await import('./reveal-in-system-explorer');
  await revealPathInSystemExplorer('.', folder.path);
}

/** Actions for one folder, shared by the workspace menu and the file tree. */
export function folderMenuItems(folder: WorkspaceFolder): MenuItem[] {
  const missing = folder.exists === false;
  const editable = canEditWorkspaceFolders();
  const items: MenuItem[] = [];
  if (missing && editable) items.push({ id: 'locate', label: 'Locate…', onSelect: async () => {
    await (folder.isMain ? locateWorkspace(folder.path, getWorkspaceLabel()) : locateFolder(folder));
  } });
  if (editable && !folder.isMain) items.push({ id: 'rename', label: 'Rename…', onSelect: () => renameFolder(folder) });
  if (!missing) {
    items.push(
      { id: 'terminal', label: 'New terminal here', onSelect: () => openTerminalInFolder(folder) },
      { id: 'reveal', label: 'Show in system explorer', onSelect: () => revealFolder(folder) },
    );
    if (editable && !folder.isMain) items.push({ id: 'main', label: 'Make main folder…', onSelect: async () => { await makeMainFolder(folder); } });
    if (!folder.isMain) items.push({ id: 'open', label: 'Open as its own workspace', onSelect: () => openFolderAsWorkspace(folder.path) });
  }
  if (editable && !folder.isMain) {
    items.push({ kind: 'separator' }, { id: 'remove', label: 'Remove from workspace',
      hint: 'Nothing on disk changes', onSelect: async () => { await removeFolderFromWorkspace(folder); } });
  }
  return items;
}

/** True when a dropped or chosen path is not covered yet. */
export function isNewFolderPath(path: string): boolean {
  const key = normalizeWorkspacePath(path);
  return Boolean(key) && !getWorkspaceFolders().some((folder) => normalizeWorkspacePath(folder.path) === key);
}
