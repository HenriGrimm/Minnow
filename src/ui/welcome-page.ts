import { WORKSPACES_CHANGED_EVENT } from '../state/workspace-folders';
import { isPairedDevice } from '../api/session-token';
import { showToast } from './toast';
import { runSettingsAction } from './settings-controls';
import { appAlert, appConfirm, appPrompt } from './app-dialog';
import '../styles/workspace-welcome-page.css';

import {
  cloneWorkspaceRepository,
  createWorkspaceSubfolder,
  fetchWorkspace,
  moveRecentWorkspace,
  removeRecentWorkspace,
  renameWorkspace,
  type WorkspaceRecentItem,
} from '../config/workspace-api';
import { applyWorkspaceFolders, isDefaultWorkspace } from '../state/workspace';
import { detectLocalServer, getLocalServerAvailable } from '../tools/client';
import { isOsShellEnabled } from '../os/page-bridge';
import { executeWorkspaceSwitch } from './workspace-switch-guard';
import { normalizeWorkspacePath } from '../lib/normalize-workspace-path';
import {
  closeOpenWorkspace,
  onOpenWorkspacesChanged,
  readOpenWorkspaceWindows,
  type OpenWorkspaceMap,
} from '../lib/open-workspace-windows';
import { openWorkspaceFolderPicker } from './workspace-folder-picker';
import { addSetupFolder, getSetupFolders, resetSetupFolders, saveSetup, setupFolderName } from './welcome-folders';
import { setStatus } from './status';
import { MINNOW_GLYPH_HEADER_HTML } from './minnow-glyph';
import { createIcon } from './icon';
import { changeWorkspaceIcon, rememberFavicon, workspaceGlyph } from './workspace-icon';
import { hasDeck, inWindow, activate } from './workspace-deck';
import { getWorkspaceGitSummary, workspaceBranchLabel } from './sidebar-git-state';
import { parseRemoteRepository, validateRemoteFolderName } from '../lib/remote-repository.mjs';

/** Session-only parent for the create-project wizard (Change location). */
let wizardParentPath = '';

let staticBindingsDone = false;
let createPanelOpen = false;
let recentsRequest = 0;
let createRemoteMode = false;
let createBusy = false;
let suggestedRemoteName = '';
let clonedProjectPath = '';

// ── DOM helpers ──────────────────────────────────────────────────────────────

function getWelcomeRoot(): HTMLElement | null {
  return document.getElementById('welcomeView');
}

function getChatShell(): HTMLElement | null {
  return document.getElementById('appBody');
}

function getTopbar(): HTMLElement | null {
  return document.querySelector('header.topbar');
}

// ── Boot gates ───────────────────────────────────────────────────────────────

/** True for full-page routes that should not auto-open welcome on boot. */
export function isOtherFullPageHash(hash: string): boolean {
  return (
    hash.startsWith('#/settings') ||
    hash.startsWith('#/bugs') ||
    hash.startsWith('#/app/issues') ||
    hash.startsWith('#/benchmark') ||
    hash.startsWith('#/expert-lab') ||
    hash.startsWith('#/experts') ||
    hash.startsWith('#/app/') ||
    hash.startsWith('#/desktop') ||
    hash.startsWith('#/workspaces')
  );
}

/** Whether welcome should open when foregrounding the Code app (Minnow Shell). */
export function shouldPromptCodeWorkspaceWelcome(launchWorkspacePath?: string): boolean {
  if (isOsShellEnabled()) {
    return false;
  }
  if (launchWorkspacePath?.trim()) {
    return false;
  }
  return isDefaultWorkspace();
}

/** Whether welcome should open after init when workspace sync completes. */
export function shouldShowWelcomeOnBoot(): boolean {
  if (isOsShellEnabled()) return false;
  const hash = window.location.hash;
  if (hash.startsWith('#/welcome')) {
    return isDefaultWorkspace();
  }
  if (isOtherFullPageHash(hash)) {
    return false;
  }
  return isDefaultWorkspace() && (hash === '' || hash === '#/' || hash === '#');
}

/** Whether the welcome page is visible. */
export function isWelcomePageOpen(): boolean {
  return getWelcomeRoot()?.classList.contains('is-open') ?? false;
}

function setWelcomePending(pending: boolean): void {
  document.documentElement.classList.toggle('welcome-pending', pending);
}

// ── Workspace gate ───────────────────────────────────────────────────────────

/** Sync banner + disabled state for open/create controls (call after detectLocalServer). */
function syncServerAvailabilityUi(): void {
  const available = getLocalServerAvailable();
  const banner = document.getElementById('welcomeServerBanner');
  const openBtn = document.getElementById('btnWelcomeOpenProject') as HTMLButtonElement | null;
  const createBtn = document.getElementById('btnWelcomeCreateProject') as HTMLButtonElement | null;
  const remoteBtn = document.getElementById('btnWelcomeCreateRemote') as HTMLButtonElement | null;
  const submitBtn = document.getElementById('btnWelcomeCreateSubmit') as HTMLButtonElement | null;
  const changeParentBtn = document.getElementById(
    'btnWelcomeChangeParent',
  ) as HTMLButtonElement | null;

  if (banner) {
    banner.classList.toggle('hidden', available);
  }
  const addFolderBtn = document.getElementById('btnWelcomeAddFolder') as HTMLButtonElement | null;
  for (const btn of [openBtn, createBtn, remoteBtn, submitBtn, changeParentBtn, addFolderBtn]) {
    if (btn) {
      btn.disabled = !available || createBusy;
    }
  }
}

/** Refresh welcome server banner/buttons when tool-server ping result changes. */
export function onWelcomeServerAvailabilityChanged(): void {
  if (!isWelcomePageOpen()) {
    return;
  }
  syncServerAvailabilityUi();
}

function updateParentPathLabel(): void {
  const el = document.getElementById('welcomeParentPath');
  if (el) {
    el.textContent = wizardParentPath.trim() || '…';
    el.title = wizardParentPath;
  }
}

function showCreateError(message: string | null): void {
  const el = document.getElementById('welcomeCreateError');
  if (!el) {
    return;
  }
  if (!message) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.textContent = message;
  el.classList.remove('hidden');
}

let gateSwitchMode = false;

async function setWorkspaceGateOpening(opening: boolean): Promise<void> {
  if (!isOsShellEnabled()) return;
  const gate = await import('../os/workspace-gate');
  gate.markWorkspaceGateOpening(opening);
}

async function completeWorkspaceActivation(): Promise<void> {
  if (isOsShellEnabled()) {
    const gate = await import('../os/workspace-gate');
    if (hasDeck()) {
      gateSwitchMode = false;
      gate.closeWorkspaceGate();
      return;
    }
    if (gateSwitchMode) {
      gateSwitchMode = false;
      await gate.onWorkspaceGateChosen();
      return;
    }
    await setWorkspaceGateOpening(true);
    await gate.onWorkspaceGateChosen();
    return;
  }
  closeWelcome();
}

/** Refresh gate UI after open (server banner, recents). */
export function refreshWorkspaceGateUi(): void {
  syncServerAvailabilityUi();
  void detectLocalServer().then(() => {
    syncServerAvailabilityUi();
    void loadWizardParentFromServer().then(() => renderRecentsList());
  });
  showCreatePanel(false);
}

/** Menubar workspace switch — Code already booted; use fast gate close path. */
export function onWorkspaceGateOpenedForSwitch(): void {
  gateSwitchMode = true;
}

/** Boot / route gate — cold pick uses hold-until-paint path. */
export function resetWorkspaceGateSwitchMode(): void {
  gateSwitchMode = false;
}

// ── Create wizard ────────────────────────────────────────────────────────────

function showCreatePanel(show: boolean, fromRemote = false): void {
  if (createBusy) return;
  createPanelOpen = show;
  createRemoteMode = show && fromRemote;
  suggestedRemoteName = '';
  clonedProjectPath = '';
  const panel = document.getElementById('welcomeCreatePanel');
  const actions = document.querySelector('.welcome-page__actions');
  if (panel) {
    panel.classList.toggle('hidden', !show);
    panel.setAttribute('aria-label', fromRemote ? 'Clone repository' : 'New workspace');
  }
  document.getElementById('welcomeRemoteFields')?.classList.toggle('hidden', !createRemoteMode);
  const nameLabel = document.getElementById('welcomeProjectNameLabel');
  if (nameLabel) nameLabel.textContent = createRemoteMode ? 'Folder name' : 'Name';
  document.getElementById('welcomeFolderFields')?.classList.toggle('hidden', createRemoteMode);
  resetSetupFolders(syncSetupFolders);
  const submit = document.getElementById('btnWelcomeCreateSubmit');
  if (submit) submit.textContent = createRemoteMode ? 'Clone and open' : 'Create workspace';
  const remoteInput = document.getElementById('welcomeRemoteUrl') as HTMLInputElement | null;
  if (remoteInput) remoteInput.value = '';
  if (actions instanceof HTMLElement) {
    actions.classList.toggle('hidden', show && !document.documentElement.classList.contains('mn-graphite-workspace'));
  }
  document.getElementById('btnWelcomeCreateProject')?.setAttribute('aria-expanded', String(show && !fromRemote));
  document.getElementById('btnWelcomeCreateRemote')?.setAttribute('aria-expanded', String(show && fromRemote));
  if (show) {
    const input = document.getElementById('welcomeProjectName') as HTMLInputElement | null;
    showCreateError(null);
    if (input) {
      input.value = '';
      (createRemoteMode ? remoteInput : input)?.focus();
    }
  }
}

const INIT_GIT_PREF = 'minnow.newWorkspace.initGit.v1';

/** "Initialize git" stays as the user last left it; on by default. */
function readInitGitPref(): boolean {
  try { return localStorage.getItem(INIT_GIT_PREF) !== '0'; } catch { return true; }
}

function writeInitGitPref(on: boolean): void {
  try { localStorage.setItem(INIT_GIT_PREF, on ? '1' : '0'); } catch { /* private mode */ }
}

/** Only a brand-new folder is initialized; clones and picked folders bring their own history. */
function syncInitGitField(): void {
  const show = createPanelOpen && !createRemoteMode && getSetupFolders().length === 0;
  document.getElementById('welcomeInitGitField')?.classList.toggle('hidden', !show);
  document.getElementById('welcomeInitGitHint')?.classList.toggle('hidden', !show);
  const box = document.getElementById('welcomeInitGit') as HTMLInputElement | null;
  if (box && !box.dataset.bound) {
    box.dataset.bound = '1';
    box.addEventListener('change', () => writeInitGitPref(box.checked));
  }
  if (box && show) box.checked = readInitGitPref();
}

/** Without folders, Minnow makes one named after the workspace; with them, nothing new is created. */
function syncSetupFolders(): void {
  syncInitGitField();
  const picked = getSetupFolders().length > 0;
  document.getElementById('welcomeLocationHint')?.classList.toggle('hidden', picked);
  const label = document.getElementById('welcomeLocationLabel');
  if (label) label.textContent = createRemoteMode ? 'Location:' : 'Or leave this empty to start with a new folder in';
  const input = document.getElementById('welcomeProjectName') as HTMLInputElement | null;
  if (input) input.placeholder = setupFolderName() || 'my-app';
}

async function onAddSetupFolder(): Promise<void> {
  if (createBusy || !getLocalServerAvailable()) return;
  const result = await openWorkspaceFolderPicker({
    title: 'Add a folder', confirmVerb: 'Choose', elevated: true, initialPath: wizardParentPath || undefined,
  });
  if (result.cancelled || !result.path) return;
  showCreateError(null);
  try {
    await addSetupFolder(result.path);
  } catch (error) {
    showCreateError(error instanceof Error ? error.message : String(error));
  }
}

/** Validate a single-segment folder name (mirrors server/workspace/browse.js). */
export function validateProjectFolderName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) {
    return 'Enter a project name';
  }
  if (trimmed === '.' || trimmed === '..') {
    return 'Invalid project name';
  }
  if (/[\\/:*?"<>|]/.test(trimmed)) {
    return 'Name contains invalid characters';
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(trimmed)) {
    return 'Invalid project name';
  }
  return null;
}

async function loadWizardParentFromServer(): Promise<void> {
  const info = await fetchWorkspace();
  if (info?.newProjectParent?.trim()) {
    wizardParentPath = info.newProjectParent.trim();
  }
  const defaultPath = document.getElementById('welcomeDefaultProjectPath');
  if (defaultPath) {
    defaultPath.textContent = info?.newProjectParent?.trim() || 'your default folder';
    defaultPath.title = info?.newProjectParent?.trim() || '';
  }
  updateParentPathLabel();
}

// ── Recents ──────────────────────────────────────────────────────────────────

const SANDBOX_HINT = "Minnow's folder when you don't have a project.";

interface RecentRowOptions {
  pinned?: boolean;
  hint?: string;
  glyphHtml?: string;
}

let moveBusy = false;

async function onMoveRecentProject(item: WorkspaceRecentItem, button: HTMLButtonElement): Promise<void> {
  if (moveBusy) return;
  moveBusy = true;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    const result = await openWorkspaceFolderPicker({
      title: 'Choose where to move the project',
      confirmVerb: 'Choose destination',
      initialPath: wizardParentPath || undefined,
    });
    if (result.cancelled || !result.path) return;
    const confirmed = await appConfirm(
      `Move “${item.label}” from ${item.path} into ${result.path}? The whole folder moves with its name unchanged. Nothing at the destination will be replaced.`,
      { title: 'Move project?', confirmLabel: 'Move project' },
    );
    if (!confirmed) return;
    setStatus('spin', 'Moving project…');
    const moved = await moveRecentWorkspace(item.path, result.path);
    setStatus('ok', 'Project moved');
    showToast(`Moved ${item.label}`);
    await renderRecentsList();
    const movedRow = Array.from(document.querySelectorAll<HTMLButtonElement>('#welcomeRecentsList button.welcome-page__recents-row'))
      .find(row => normalizeWorkspacePath(row.title) === normalizeWorkspacePath(moved));
    movedRow?.focus();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus('err', message);
    await appAlert(message, 'Could not move project');
  } finally {
    moveBusy = false;
    button.disabled = !getLocalServerAvailable();
    button.removeAttribute('aria-busy');
    if (button.isConnected) button.focus();
  }
}

/** Rename from the workspace screen. Only the name changes; the folder and its chats stay where they are. */
async function onRenameRecentProject(item: WorkspaceRecentItem, button: HTMLButtonElement): Promise<void> {
  const next = await appPrompt('Chats, settings and the folder on disk stay as they are.', item.label, {
    title: 'Rename project', confirmLabel: 'Rename', placeholder: item.label,
  });
  const name = next?.trim();
  if (!name || name === item.label) {
    if (button.isConnected) button.focus();
    return;
  }
  try {
    applyWorkspaceFolders(await renameWorkspace(name, item.path));
    showToast(`Renamed to ${name}`);
    await renderRecentsList();
    Array.from(document.querySelectorAll<HTMLButtonElement>('#welcomeRecentsList button.welcome-page__recents-row'))
      .find(row => normalizeWorkspacePath(row.title) === normalizeWorkspacePath(item.path))?.focus();
  } catch (error) {
    await appAlert(error instanceof Error ? error.message : String(error), 'Could not rename project');
  }
}

async function onLocateRecentProject(item: WorkspaceRecentItem): Promise<void> {
  const { locateWorkspace } = await import('./workspace-folder-actions');
  const path = await locateWorkspace(item.path, item.label);
  if (!path) return;
  await renderRecentsList();
  Array.from(document.querySelectorAll<HTMLButtonElement>('#welcomeRecentsList button.welcome-page__recents-row'))
    .find(row => normalizeWorkspacePath(row.title) === normalizeWorkspacePath(path))?.focus();
}

function appendTrailingActions(li: HTMLLIElement, item: WorkspaceRecentItem, pinned: boolean): void {
  const actions = document.createElement('div');
  actions.className = 'welcome-page__recents-actions';

  // Only Electron can hold more than one view; the browser has nothing to open.
  if (item.exists && window.minnow?.window?.openWorkspace) {
    const newWindowBtn = document.createElement('button');
    newWindowBtn.type = 'button';
    newWindowBtn.className = 'welcome-page__recents-new-window';
    newWindowBtn.append(createIcon('externalLink', { size: 14 }));
    newWindowBtn.title = `Open ${item.label} in a new window`;
    newWindowBtn.setAttribute('aria-label', `Open ${item.label} in a new window`);
    newWindowBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void runSettingsAction(newWindowBtn, '', () => openRecentWorkspaceInNewWindow(item.path));
    });
    actions.appendChild(newWindowBtn);
  }

  // Sandbox is pinned; it cannot be removed from the list.
  if (!pinned) {
    if (item.exists) {
      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'welcome-page__recents-rename';
      renameBtn.append(createIcon('edit', { size: 14 }));
      renameBtn.title = `Rename project: ${item.label}`;
      renameBtn.setAttribute('aria-label', renameBtn.title);
      renameBtn.disabled = !getLocalServerAvailable();
      renameBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void onRenameRecentProject(item, renameBtn);
      });
      actions.appendChild(renameBtn);

      const moveBtn = document.createElement('button');
      moveBtn.type = 'button';
      moveBtn.className = 'welcome-page__recents-move';
      moveBtn.append(createIcon('folder', { size: 14 }));
      moveBtn.title = `Move project: ${item.label}`;
      moveBtn.setAttribute('aria-label', moveBtn.title);
      moveBtn.disabled = !getLocalServerAvailable() || (gateSwitchMode && item.isCurrent);
      if (gateSwitchMode && item.isCurrent) moveBtn.title = 'Close the project before moving it';
      moveBtn.addEventListener('click', () => void onMoveRecentProject(item, moveBtn));
      actions.appendChild(moveBtn);
    }
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'welcome-page__recents-remove';
    removeBtn.append(createIcon('trash', { size: 14 }));
    removeBtn.title = `Remove ${item.label} from recent workspaces`;
    removeBtn.setAttribute('aria-label', removeBtn.title);
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void (async () => {
        try {
          await removeRecentWorkspace(item.path);
          await renderRecentsList();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          setStatus('err', message);
        }
      })();
    });
    actions.appendChild(removeBtn);
  }

  li.appendChild(actions);
}

function createRecentRow(item: WorkspaceRecentItem, options: RecentRowOptions = {}): HTMLLIElement {
  const li = document.createElement('li');
  li.setAttribute('role', 'listitem');
  li.className = 'welcome-page__recents-item';
  li.dataset.workspaceSearch = [item.label, item.path, ...(item.folderPaths ?? [])].join(' ').toLocaleLowerCase();
  if (options.pinned) li.dataset.pinned = 'true';
  const glyph = document.createElement('span');
  glyph.className = 'welcome-page__recents-glyph';
  glyph.setAttribute('aria-hidden', 'true');
  if (options.glyphHtml) glyph.innerHTML = options.glyphHtml;
  else {
    rememberFavicon(item.path, item.exists ? item.iconDataUrl : undefined);
    glyph.append(workspaceGlyph(item.path, item.label));
    li.oncontextmenu = event => {
      event.preventDefault();
      changeWorkspaceIcon(item.path, item.label, () => void renderRecentsList());
    };
  }

  const copy = document.createElement('span');
  copy.className = 'welcome-page__recents-copy';

  const label = document.createElement('span');
  label.className = 'welcome-page__recents-label';
  label.textContent = item.label;
  const identity = document.createElement('span');
  identity.className = 'welcome-page__recents-identity';
  identity.append(label);
  const summary = item.exists && !options.pinned ? getWorkspaceGitSummary(item.path) : null;
  const branch = summary ? workspaceBranchLabel(summary) : null;
  if (branch?.text) {
    const badge = document.createElement('span');
    badge.className = 'welcome-page__recents-branch';
    badge.title = branch.title;
    badge.append(createIcon('gitBranch', { size: 12 }), branch.text);
    identity.append(badge);
  }
  copy.appendChild(identity);

  if (options.hint) {
    const hint = document.createElement('span');
    hint.className = 'welcome-page__recents-hint';
    hint.textContent = options.hint;
    copy.appendChild(hint);
  } else {
    const pathLine = document.createElement('span');
    pathLine.className = 'welcome-page__recents-path';
    const folderCount = item.folderCount ?? 1;
    pathLine.textContent = !item.exists ? `Not found · ${item.path}`
      : folderCount > 1 ? `${folderCount} folders · ${item.path}` : item.path;
    pathLine.title = (item.folderPaths ?? [item.path]).join('\n');
    copy.appendChild(pathLine);
  }

  if (!item.exists) {
    const row = document.createElement('div');
    row.className = 'welcome-page__recents-row welcome-page__recents-row--missing';
    row.appendChild(glyph);
    row.appendChild(copy);
    if (!options.pinned && !isPairedDevice()) {
      const locate = document.createElement('button');
      locate.type = 'button';
      locate.className = 'welcome-page__recents-open';
      locate.textContent = 'Locate…';
      locate.setAttribute('aria-label', `Locate ${item.label}`);
      locate.disabled = !getLocalServerAvailable();
      locate.addEventListener('click', () => void onLocateRecentProject(item));
      row.appendChild(locate);
    }
    li.appendChild(row);
    appendTrailingActions(li, item, Boolean(options.pinned));
    return li;
  }

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'welcome-page__recents-row';
  btn.title = item.path;
  btn.setAttribute('aria-label', `Open ${item.label}`);

  const action = document.createElement('span');
  action.className = 'welcome-page__recents-open';
  action.textContent = 'Open';
  action.setAttribute('aria-hidden', 'true');
  btn.append(glyph, copy, action);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    try {
      await runSettingsAction(action, 'Opening…', () => activateRecentWorkspace(item.path, item.label));
    } finally {
      btn.disabled = createBusy;
      btn.removeAttribute('aria-busy');
    }
  });

  li.appendChild(btn);
  appendTrailingActions(li, item, Boolean(options.pinned));
  return li;
}

/**
 * Open a folder in its own window — or focus the window that already has it,
 * since a folder opens in exactly one view.
 */
async function openRecentWorkspaceInNewWindow(absPath: string): Promise<void> {
  const openWorkspace = window.minnow?.window?.openWorkspace;
  if (!openWorkspace) return;
  if (!getLocalServerAvailable()) {
    setStatus('err', 'Workspace requires Minnow running locally');
    return;
  }
  const result = await openWorkspace(absPath);
  if (!result.ok) {
    setStatus('err', result.error);
    return;
  }
  showToast(result.focused ? 'Focused the window already on that folder' : 'Opened a new window');
  await renderRecentsList();
}

/** Close the window holding a folder, then repaint the row that offered it. */
async function closeRecentWorkspaceWindow(item: WorkspaceRecentItem): Promise<void> {
  const result = await closeOpenWorkspace(item.path);
  if (!result.ok) {
    setStatus('err', result.error);
    return;
  }
  showToast(result.closed ? `Closed ${item.label}` : `${item.label} was not open`);
  await renderRecentsList();
}

/**
 * Mark a row whose folder already has a window, and offer to close it. Without
 * the close action the only way to release a backgrounded workspace was to quit
 * Minnow, which is how they piled up.
 */
function decorateOpenRecentRow(
  row: HTMLLIElement,
  item: WorkspaceRecentItem,
  openElsewhere: OpenWorkspaceMap,
): void {
  const openWindow = openElsewhere.get(normalizeWorkspacePath(item.path));
  if (!openWindow || inWindow(item.path)) return;

  row.dataset.openInWindow = 'true';
  const backgrounded = openWindow.visible === false;
  if (backgrounded) row.dataset.workspaceBackgrounded = 'true';

  const stateLabel = backgrounded ? 'Running in background' : 'Open';
  const button = row.querySelector('button.welcome-page__recents-row');
  if (button instanceof HTMLElement) {
    button.title = backgrounded
      ? `${item.path} — running in the background`
      : `${item.path} — already open in another window`;
    const actionLabel = backgrounded ? 'Show window' : 'Focus window';
    button.setAttribute('aria-label', `${actionLabel} for ${item.label}`);
    const badge = document.createElement('span');
    badge.className = 'welcome-page__recents-badge';
    badge.textContent = stateLabel;
    const open = button.querySelector('.welcome-page__recents-open');
    if (open) open.textContent = actionLabel;
    button.querySelector('.welcome-page__recents-identity')?.append(badge);
  }

  row.querySelector('.welcome-page__recents-new-window')?.remove();
  const move = row.querySelector<HTMLButtonElement>('.welcome-page__recents-move');
  if (move) {
    move.disabled = true;
    move.title = 'Close the project before moving it';
  }

  if (!window.minnow?.window?.closeWorkspace) return;
  const actions = row.querySelector('.welcome-page__recents-actions');
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'welcome-page__recents-close';
  closeBtn.append(createIcon('windowClose', { size: 12 }));
  closeBtn.title = `Close ${item.label} and stop its chats and agents`;
  closeBtn.setAttribute('aria-label', `Close the window on ${item.label}`);
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void closeRecentWorkspaceWindow(item);
  });
  actions?.prepend(closeBtn);
}

async function renderRecentsList(): Promise<void> {
  const list = document.getElementById('welcomeRecentsList');
  const empty = document.getElementById('welcomeRecentsEmpty');
  const pinnedList = document.getElementById('welcomePinnedList');
  if (!list) {
    return;
  }

  const request = ++recentsRequest;
  const info = await fetchWorkspace({ includeIcons: true });
  const recent = info?.recent ?? [];
  const sandbox = info?.sandbox;
  const openElsewhere = await readOpenWorkspaceWindows();
  if (request !== recentsRequest || list !== document.getElementById('welcomeRecentsList')) return;

  if (pinnedList) {
    pinnedList.innerHTML = '';
    if (sandbox) {
      const row = createRecentRow(sandbox, {
        pinned: true,
        hint: SANDBOX_HINT,
        glyphHtml: MINNOW_GLYPH_HEADER_HTML,
      });
      decorateOpenRecentRow(row, sandbox, openElsewhere);
      pinnedList.appendChild(row);
    }
    const recentSection = list.closest('.welcome-page__recents');
    if (document.documentElement.classList.contains('mn-graphite-workspace') && recent.length) recentSection?.after(pinnedList);
    else recentSection?.before(pinnedList);
  }

  list.innerHTML = '';
  for (const item of recent) {
    const row = createRecentRow(item);
    decorateOpenRecentRow(row, item, openElsewhere);
    list.appendChild(row);
  }

  if (empty) {
    empty.classList.toggle('hidden', recent.length > 0);
  }
  filterRecentWorkspaces();
  if (createBusy) {
    getWelcomeRoot()?.querySelectorAll<HTMLButtonElement>('button').forEach((button) => { button.disabled = true; });
  }
}

// ── Opening progress ─────────────────────────────────────────────────────────

/** After this long, "Opening demo…" becomes "Still opening demo…". */
export const STILL_OPENING_AFTER_MS = 8_000;
let openProgressTimer: ReturnType<typeof setTimeout> | null = null;

function folderLabel(absPath: string): string {
  return absPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || absPath;
}

/** The status and error lines under the gate's actions, made on first use. */
function openFeedback(): { status: HTMLElement; error: HTMLElement } | null {
  const root = getWelcomeRoot();
  if (!root) return null;
  let status = document.getElementById('welcomeOpenStatus');
  let error = document.getElementById('welcomeOpenError');
  if (!status || !error) {
    const wrap = document.createElement('div');
    wrap.className = 'welcome-page__open-feedback';
    status = document.createElement('p');
    status.id = 'welcomeOpenStatus';
    status.className = 'welcome-page__open-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.hidden = true;
    error = document.createElement('p');
    error.id = 'welcomeOpenError';
    error.className = 'welcome-page__error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    wrap.append(status, error);
    const actions = root.querySelector('.welcome-page__actions');
    if (actions) actions.after(wrap);
    else (root.querySelector('.welcome-page__inner') ?? root).append(wrap);
  }
  return { status, error };
}

function showOpenProgress(label: string | null): void {
  if (openProgressTimer) clearTimeout(openProgressTimer);
  openProgressTimer = null;
  const feedback = openFeedback();
  const busyRoot = document.getElementById('osWorkspaceGate') ?? getWelcomeRoot();
  if (!label) {
    if (feedback) {
      feedback.status.hidden = true;
      feedback.status.textContent = '';
    }
    busyRoot?.removeAttribute('aria-busy');
    return;
  }
  busyRoot?.setAttribute('aria-busy', 'true');
  if (!feedback) return;
  feedback.error.hidden = true;
  feedback.status.textContent = `Opening ${label}…`;
  feedback.status.hidden = false;
  openProgressTimer = setTimeout(() => {
    openProgressTimer = null;
    feedback.status.textContent = `Still opening ${label}…`;
  }, STILL_OPENING_AFTER_MS);
}

function showOpenError(message: string): void {
  const feedback = openFeedback();
  if (!feedback) {
    setStatus('err', message);
    return;
  }
  feedback.error.textContent = message;
  feedback.error.hidden = false;
}

/**
 * Switch to a folder picked on the gate and say so while it loads. In the
 * desktop shell the next window takes a few seconds to boot behind this one,
 * which used to pass with no feedback at all.
 */
async function openWorkspaceWithProgress(absPath: string, label = folderLabel(absPath)): Promise<void> {
  showOpenProgress(label);
  try {
    const info = await executeWorkspaceSwitch(absPath);
    if (!info) {
      setStatus('ok', 'Workspace unchanged');
      return;
    }
    await setWorkspaceGateOpening(true);
    await completeWorkspaceActivation();
    setStatus('ok', `Workspace: ${info.label}`);
  } catch (err) {
    await setWorkspaceGateOpening(false);
    showOpenError(err instanceof Error ? err.message : String(err));
  } finally {
    showOpenProgress(null);
  }
}

async function activateRecentWorkspace(absPath: string, label?: string): Promise<void> {
  if (!getLocalServerAvailable()) {
    setStatus('err', 'Workspace requires Minnow running locally');
    return;
  }

  if (inWindow(absPath)) {
    await completeWorkspaceActivation();
    activate(absPath);
    return;
  }
  // A folder already open somewhere just gets focused — two views on one folder
  // would fight over the same `sessions.db` rows.
  const openWorkspace = window.minnow?.window?.openWorkspace;
  const openWindows = await readOpenWorkspaceWindows();
  if (openWorkspace && openWindows.has(normalizeWorkspacePath(absPath))) {
    const result = await openWorkspace(absPath);
    if (!result.ok) setStatus('err', result.error);
    else showToast('Focused the window already on that folder');
    return;
  }

  await openWorkspaceWithProgress(absPath, label);
}

// ── Open project ─────────────────────────────────────────────────────────────

async function onOpenProject(): Promise<void> {
  if (!getLocalServerAvailable()) {
    setStatus('err', 'Workspace requires Minnow running locally');
    return;
  }

  const openButton = document.getElementById('btnWelcomeOpenProject');
  const quickLocations = document.documentElement.classList.contains('mn-graphite-workspace');
  setStatus('spin', 'Choose workspace folder…');
  if (!quickLocations) await setWorkspaceGateOpening(true);
  openButton?.setAttribute('aria-expanded', 'true');
  try {
    const workspace = await fetchWorkspace();
    const result = await openWorkspaceFolderPicker({
      initialPath: workspace?.newProjectParent,
      quickLocations,
    });
    if (result.cancelled) {
      await setWorkspaceGateOpening(false);
      setStatus('ok', 'Workspace unchanged');
      return;
    }
    if (!result.path) {
      await setWorkspaceGateOpening(false);
      setStatus('err', 'No folder selected');
      return;
    }
    await setWorkspaceGateOpening(false);
    await openWorkspaceWithProgress(result.path);
  } catch (err) {
    await setWorkspaceGateOpening(false);
    const message = err instanceof Error ? err.message : String(err);
    setStatus('err', message);
  } finally {
    openButton?.setAttribute('aria-expanded', 'false');
  }
}

async function onChangeWizardParent(): Promise<void> {
  if (!getLocalServerAvailable()) {
    return;
  }
  const name = (document.getElementById('welcomeProjectName') as HTMLInputElement | null)?.value.trim();
  const result = await openWorkspaceFolderPicker({
    title: name ? `Choose where to create ${name}` : 'Choose where to create the project',
    confirmVerb: 'Use this folder',
    initialPath: wizardParentPath || undefined,
  });
  if (!result.cancelled && result.path) {
    clearClonedProjectPath();
    wizardParentPath = result.path;
    updateParentPathLabel();
  }
}

async function onCreateProjectSubmit(): Promise<void> {
  if (createBusy) return;
  if (!getLocalServerAvailable()) {
    setStatus('err', 'Workspace requires Minnow running locally');
    return;
  }

  const input = document.getElementById('welcomeProjectName') as HTMLInputElement | null;
  const name = input?.value ?? '';
  const remoteInput = document.getElementById('welcomeRemoteUrl') as HTMLInputElement | null;
  let remote = '';
  if (createRemoteMode && !clonedProjectPath) {
    try {
      remote = parseRemoteRepository(remoteInput?.value ?? '').remote;
    } catch (err) {
      showCreateError(err instanceof Error ? err.message : String(err));
      remoteInput?.focus();
      return;
    }
  }
  const withFolders = !createRemoteMode && getSetupFolders().length > 0;
  const initGit = !createRemoteMode && !withFolders
    && (document.getElementById('welcomeInitGit') as HTMLInputElement | null)?.checked !== false;
  const validationError = withFolders ? null : createRemoteMode ? validateRemoteFolderName(name) : validateProjectFolderName(name);
  if (validationError) {
    showCreateError(validationError);
    input?.focus();
    return;
  }

  const parent = wizardParentPath.trim();
  if (!parent && !withFolders) {
    showCreateError('Choose a parent folder first');
    return;
  }

  setCreateBusy(true);
  showCreateError(null);
  const progress = document.getElementById('welcomeCreateProgress');
  if (progress) {
    progress.textContent = createRemoteMode ? (clonedProjectPath ? 'Opening workspace…' : 'Cloning repository… This may take a few minutes.') : 'Creating workspace…';
    progress.classList.remove('hidden');
  }
  setStatus('spin', createRemoteMode ? (clonedProjectPath ? 'Opening workspace…' : 'Cloning repository…') : 'Creating workspace…');

  try {
    const created = createRemoteMode
      ? { path: clonedProjectPath || (await cloneWorkspaceRepository(parent, name.trim(), remote)).path }
      : withFolders ? { path: await saveSetup(name.trim()) } : await createWorkspaceSubfolder(parent, name.trim());
    if (createRemoteMode) clonedProjectPath = created.path;
    const info = await executeWorkspaceSwitch(created.path);
    if (!info) {
      setStatus('ok', 'Workspace unchanged');
      return;
    }
    if (initGit) {
      if (progress) progress.textContent = 'Setting up git…';
      const { initializeWorkspaceGit } = await import('../state/initialize-git');
      const git = await initializeWorkspaceGit(created.path);
      // The workspace exists either way; say what is missing instead of undoing it.
      if (!git.ok) {
        const { showToast } = await import('./toast');
        showToast(`Workspace created, but git was not set up: ${git.error ?? 'unknown error'}. Use Set up git in Source Control.`, 'error');
      }
    }
    setCreateBusy(false);
    showCreatePanel(false);
    await setWorkspaceGateOpening(true);
    await completeWorkspaceActivation();
  } catch (err) {
    await setWorkspaceGateOpening(false);
    const message = err instanceof Error ? err.message : String(err);
    showCreateError(message);
    setStatus('err', message);
  } finally {
    setCreateBusy(false);
    progress?.classList.add('hidden');
    if (clonedProjectPath) {
      const submit = document.getElementById('btnWelcomeCreateSubmit');
      if (submit) submit.textContent = 'Open cloned folder';
    }
  }
}

function clearClonedProjectPath(): void {
  clonedProjectPath = '';
  if (createRemoteMode) {
    const submit = document.getElementById('btnWelcomeCreateSubmit');
    if (submit) submit.textContent = 'Clone and open';
  }
}

function setCreateBusy(busy: boolean): void {
  createBusy = busy;
  const root = getWelcomeRoot();
  root?.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input').forEach((el) => {
    el.disabled = busy;
  });
  document.getElementById('welcomeCreatePanel')?.setAttribute('aria-busy', String(busy));
  syncServerAvailabilityUi();
}

// ── Page lifecycle ───────────────────────────────────────────────────────────

function closePeerFullPageViews(): void {
  void import('./settings-page').then((m) => {
    if (document.getElementById('settingsView')?.classList.contains('is-open')) {
      m.closeSettings();
    }
  });
}

/** Show welcome and hide the main chat shell. */
export function openWelcome(options?: { skipHash?: boolean }): void {
  if (isOsShellEnabled()) {
    void import('../os/workspace-gate').then((m) => m.openWorkspaceGate());
    return;
  }

  if (!isDefaultWorkspace()) {
    closeWelcome({ skipHash: true });
    return;
  }

  const root = getWelcomeRoot();
  const shell = getChatShell();
  if (!root || !shell) {
    return;
  }

  closePeerFullPageViews();

  root.hidden = false;
  root.classList.add('is-open');
  shell.classList.add('hidden');
  const topbar = getTopbar();
  if (isOsShellEnabled()) {
    root.classList.add('welcome-page--os-overlay');
  } else {
    topbar?.classList.add('topbar--welcome');
  }
  setWelcomePending(false);

  syncServerAvailabilityUi();
  void detectLocalServer().then(() => {
    syncServerAvailabilityUi();
    void loadWizardParentFromServer().then(() => renderRecentsList());
  });
  showCreatePanel(false);

  const nextHash = '#/welcome';
  if (!options?.skipHash && !isOsShellEnabled() && window.location.hash !== nextHash) {
    window.location.hash = nextHash;
  }
}

/** Hide welcome and show the chat shell. */
export function closeWelcome(options?: { skipHash?: boolean }): void {
  const root = getWelcomeRoot();
  const shell = getChatShell();
  if (!root || !shell) {
    return;
  }

  root.classList.remove('is-open');
  root.hidden = true;
  root.classList.remove('welcome-page--os-overlay');
  shell.classList.remove('hidden');
  const topbar = getTopbar();
  topbar?.classList.remove('topbar--welcome');
  if (!isOsShellEnabled()) {
    topbar?.classList.remove('hidden');
  }
  setWelcomePending(false);
  showCreatePanel(false);

  if (!options?.skipHash && !isOsShellEnabled() && window.location.hash.startsWith('#/welcome')) {
    window.location.hash = '#/';
  }

  void import('./preview-electron-visibility').then((m) =>
    m.syncElectronPreviewHostVisibility(),
  );
}

function onHashChange(): void {
  const hash = window.location.hash;

  if (hash.startsWith('#/welcome')) {
    if (!isDefaultWorkspace()) {
      closeWelcome({ skipHash: true });
      if (hash.startsWith('#/welcome')) {
        window.location.hash = '#/';
      }
      return;
    }
    openWelcome({ skipHash: true });
    return;
  }

  if (isWelcomePageOpen() && !isOtherFullPageHash(hash)) {
    closeWelcome({ skipHash: true });
    return;
  }

  const isHomeHash = hash === '' || hash === '#/' || hash === '#';
  if (isHomeHash && isDefaultWorkspace() && !isWelcomePageOpen()) {
    openWelcome({ skipHash: true });
  }
}

function filterRecentWorkspaces(): void {
  const field = document.getElementById('welcomeRecentFilter') as HTMLInputElement | null;
  const list = document.getElementById('welcomeRecentsList');
  const empty = document.getElementById('welcomeRecentsEmpty');
  if (!field || !list || !empty) return;
  const query = field.value.trim().toLocaleLowerCase();
  const rows = Array.from(list.querySelectorAll<HTMLElement>('[data-workspace-search]'));
  for (const row of rows) row.hidden = !row.dataset.workspaceSearch?.includes(query);
  empty.classList.toggle('hidden', rows.some((row) => !row.hidden));
  empty.textContent = query ? 'No recent workspaces match.' : 'Open a folder to see it here.';
}

function mountGraphiteWelcomeDetails(): void {
  const root = getWelcomeRoot();
  const title = root?.querySelector('.welcome-page__title');
  const actions = root?.querySelector('.welcome-page__actions');
  const recent = root?.querySelector('.welcome-page__recents');
  const heading = document.getElementById('welcomeRecentsTitle');
  if (!root || !title || !actions || !recent || !heading) return;
  const introduction = document.createElement('p');
  introduction.className = 'welcome-page__intro';
  introduction.textContent = 'Pick up where you left off, or start something new. A workspace can cover one folder or several.';
  title.after(introduction);
  const recentHeader = document.createElement('div');
  recentHeader.className = 'welcome-page__recents-header';
  heading.before(recentHeader);
  const search = document.createElement('label');
  search.className = 'welcome-page__recents-search';
  const input = document.createElement('input');
  input.type = 'search';
  input.id = 'welcomeRecentFilter';
  input.placeholder = 'Filter by name or path';
  input.setAttribute('aria-label', 'Filter recent workspaces');
  input.addEventListener('input', filterRecentWorkspaces);
  search.append(createIcon('search', { size: 14 }), input);
  recentHeader.append(heading, search);
  const defaultLocation = root.querySelector('.welcome-page__project-default');
  if (defaultLocation) recent.after(defaultLocation);
  for (const id of ['btnWelcomeOpenProject', 'btnWelcomeCreateProject', 'btnWelcomeCreateRemote']) {
    document.getElementById(id)?.setAttribute('aria-expanded', 'false');
  }
  document.getElementById('btnWelcomeOpenProject')?.setAttribute('aria-haspopup', 'dialog');
}

function bindStaticControls(): void {
  if (staticBindingsDone) {
    return;
  }
  staticBindingsDone = true;
  mountGraphiteWelcomeDetails();
  // Another window renamed, moved or located a workspace.
  window.addEventListener(WORKSPACES_CHANGED_EVENT, () => {
    if (document.getElementById('welcomeRecentsList')) void renderRecentsList().catch(() => {});
  });

  document.getElementById('btnWelcomeProjectSettings')?.addEventListener('click', () => {
    void import('./settings-page').then(({ navigateToSettingsField }) => {
      navigateToSettingsField('general.projectLocation', 'general');
    });
  });

  document
    .getElementById('btnWelcomeOpenProject')
    ?.addEventListener('click', (event) => {
      if (document.documentElement.classList.contains('mn-graphite-workspace')) {
        if ((event.currentTarget as HTMLElement).getAttribute('aria-expanded') !== 'true') {
          showCreatePanel(false);
          void onOpenProject();
        }
        return;
      }
      void runSettingsAction(event.currentTarget as HTMLElement, 'Opening workspace…', onOpenProject);
    });

  document.getElementById('btnWelcomeCreateProject')?.addEventListener('click', () => {
    void loadWizardParentFromServer().then(() => showCreatePanel(true));
  });

  document.getElementById('btnWelcomeCreateRemote')?.addEventListener('click', () => {
    void loadWizardParentFromServer().then(() => showCreatePanel(true, true));
  });

  const remoteInput = document.getElementById('welcomeRemoteUrl') as HTMLInputElement | null;
  remoteInput?.addEventListener('input', () => {
    clearClonedProjectPath();
    const input = document.getElementById('welcomeProjectName') as HTMLInputElement | null;
    if (!input || (input.value && input.value !== suggestedRemoteName)) return;
    try { suggestedRemoteName = parseRemoteRepository(remoteInput.value).name; }
    catch { suggestedRemoteName = ''; }
    input.value = suggestedRemoteName;
  });
  remoteInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && createPanelOpen && !createBusy) {
      e.preventDefault();
      void onCreateProjectSubmit();
    }
  });

  document.getElementById('btnWelcomeAddFolder')?.addEventListener('click', () => void onAddSetupFolder());

  document.getElementById('btnWelcomeCreateCancel')?.addEventListener('click', () => {
    showCreatePanel(false);
  });

  document
    .getElementById('btnWelcomeCreateSubmit')
    ?.addEventListener('click', () => void onCreateProjectSubmit());

  document
    .getElementById('btnWelcomeChangeParent')
    ?.addEventListener('click', () => void onChangeWizardParent());

  const projectInput = document.getElementById('welcomeProjectName');
  projectInput?.addEventListener('input', clearClonedProjectPath);
  projectInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && createPanelOpen) {
      e.preventDefault();
      void onCreateProjectSubmit();
    }
  });
}

/** Wire welcome UI, hash routing, and boot gate helpers. */
export function initWelcomePage(): void {
  bindStaticControls();
  window.addEventListener('hashchange', onHashChange);

  // Another window opening or closing changes what these rows should offer.
  onOpenWorkspacesChanged(() => {
    if (document.getElementById('welcomeRecentsList')) void renderRecentsList();
  });

  if (window.location.hash.startsWith('#/welcome')) {
    if (isDefaultWorkspace()) {
      openWelcome({ skipHash: true });
    } else {
      closeWelcome({ skipHash: true });
      window.location.hash = '#/';
    }
  }
}

/** Call before workspace sync on boot to avoid flashing the chat shell. */
export function markWelcomePendingIfNeeded(): void {
  const hash = window.location.hash;
  if (isOtherFullPageHash(hash)) {
    return;
  }
  if (hash === '' || hash === '#/' || hash === '#' || hash.startsWith('#/welcome')) {
    setWelcomePending(true);
  }
}

/** Test helper — paint the recents list into an existing `#welcomeRecentsList`. */
export async function renderWelcomeRecentsForTest(): Promise<void> {
  await renderRecentsList();
}

/** Test helper — reset session dismiss and wizard parent. */
export function resetWelcomeStateForTests(): void {
  staticBindingsDone = false;
  wizardParentPath = '';
  createPanelOpen = false;
  createRemoteMode = false;
  createBusy = false;
  suggestedRemoteName = '';
  clonedProjectPath = '';
  gateSwitchMode = false;
  if (openProgressTimer) clearTimeout(openProgressTimer);
  openProgressTimer = null;
}
