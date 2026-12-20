import {
  fetchWorkspace,
  removeRecentWorkspace,
  type WorkspaceRecentItem,
} from '../config/workspace-api';
import { getWorkspaceLabel, getWorkspacePath, getWorkspaceRecentItems, setWorkspaceFromServer } from '../state/workspace';
import { normalizeWorkspacePath } from '../lib/normalize-workspace-path';
import {
  closeOpenWorkspace,
  readOpenWorkspaceWindows,
  type OpenWorkspaceMap,
} from '../lib/open-workspace-windows';
import { markPreviewOccluder, unmarkPreviewOccluder } from './preview-occlusion';
import { openShellOverlay, shellOverlayClosed } from './shell-overlay-state';
import { createIcon } from './icon';
import { activate, inWindow, windowPaths, workspaceDisplayName } from './workspace-deck';
import { rememberFavicon, workspaceGlyph } from './workspace-icon';
import { placeFloating } from './components/position';
import { isContextMenuOpen, openContextMenu } from './context-menu';
import { getWorkspaceFolders, type WorkspaceFolder } from '../state/workspace-folders';
import { isPairedDevice } from '../api/session-token';
import { gitBranchForPath } from './workspace-folder-branches';
export type WorkspaceMenuStatusState = 'ok' | 'err' | 'spin';

/** Injectable deps so tests avoid importing tools/config or status chains. */
export interface WorkspaceMenuDeps {
  isServerAvailable: () => boolean;
  reportStatus: (state: WorkspaceMenuStatusState, msg: string) => void;
}

let menuDeps: WorkspaceMenuDeps = {
  isServerAvailable: () => false,
  reportStatus: () => {},
};

/** Wire server detection and status from workspace-button at init. */
export function setWorkspaceMenuDeps(partial: Partial<WorkspaceMenuDeps>): void {
  menuDeps = { ...menuDeps, ...partial };
}

let menuEl: HTMLUListElement | null = null;
let anchorBtn: HTMLButtonElement | null = null;
let menuOpen = false;
let outsidePointerHandler: ((e: PointerEvent) => void) | null = null;
let escapeHandler: ((e: KeyboardEvent) => void) | null = null;

export type WorkspaceSelectHandler = (absPath: string) => Promise<void>;
export type OpenNewWorkspaceHandler = () => Promise<void>;

let onSelectWorkspace: WorkspaceSelectHandler | null = null;
let onOpenNew: OpenNewWorkspaceHandler | null = null;

/**
 * Folders that already have a window, normalized. Only Electron can hold more
 * than one view; elsewhere this is always empty and the per-row action is
 * omitted entirely.
 */
let openWorkspaces: OpenWorkspaceMap = new Map();

async function refreshOpenWorkspaces(): Promise<void> {
  openWorkspaces = await readOpenWorkspaceWindows();
}

/** Close the window holding a folder, then repaint the menu. */
async function closeOpenWorkspaceRow(item: WorkspaceRecentItem): Promise<void> {
  const result = await closeOpenWorkspace(item.path);
  if (!result.ok) {
    menuDeps.reportStatus('err', result.error);
    return;
  }
  menuDeps.reportStatus(
    'ok',
    result.closed ? `Closed ${item.label}` : `${item.label} was not open`,
  );
  await renderMenuList();
}

/**
 * Open a folder in its own window, or focus the window that already has it —
 * a folder opens in exactly one view.
 */
async function openRecentInNewWindow(item: WorkspaceRecentItem): Promise<void> {
  const openWorkspace = window.minnow?.window?.openWorkspace;
  if (!openWorkspace) return;
  closeWorkspaceMenu();
  const result = await openWorkspace(item.path);
  if (!result.ok) {
    menuDeps.reportStatus('err', result.error);
    return;
  }
  menuDeps.reportStatus(
    'ok',
    result.focused ? `Focused the window on ${item.label}` : `Opened ${item.label} in a new window`,
  );
}

/** Wire callbacks from workspace-button (shared post-switch refresh). */
export function configureWorkspaceRecentMenu(handlers: {
  onSelectWorkspace: WorkspaceSelectHandler;
  onOpenNew: OpenNewWorkspaceHandler;
}): void {
  onSelectWorkspace = handlers.onSelectWorkspace;
  onOpenNew = handlers.onOpenNew;
}

function ensureMenu(): HTMLUListElement {
  if (menuEl) return menuEl;

  menuEl = document.createElement('ul');
  menuEl.id = 'workspaceMenu';
  menuEl.className = 'workspace-menu hidden';
  menuEl.setAttribute('role', 'menu');
  menuEl.setAttribute('aria-label', 'Workspaces');
  menuEl.dataset.shellOverlay = 'workspace-menu';
  menuEl.addEventListener('keydown', onMenuKeydown);
  document.body.appendChild(menuEl);
  return menuEl;
}

/** Position the menu below the anchor, right-aligned so it opens left (top-right control). */
function positionMenu(btn: HTMLButtonElement, menu: HTMLElement): void {
  menu.style.right = 'auto';
  const graphite = Boolean(btn.closest('#osGraphiteWorkspaceSlot'));
  menu.classList.toggle('workspace-menu--graphite', graphite);
  menu.style.width = graphite ? `${btn.getBoundingClientRect().width}px` : '';
  placeFloating(menu, btn, { placement: 'bottom-end' });
}

function setAnchorExpanded(expanded: boolean): void {
  if (!anchorBtn) return;
  anchorBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
}

function detachGlobalListeners(): void {
  if (outsidePointerHandler) {
    document.removeEventListener('pointerdown', outsidePointerHandler, true);
    outsidePointerHandler = null;
  }
  if (escapeHandler) {
    document.removeEventListener('keydown', escapeHandler, true);
    escapeHandler = null;
  }
}

/** Close the popover and clear listeners. */
export function closeWorkspaceMenu(): void {
  if (!menuOpen) return;
  menuOpen = false;
  if (menuEl) unmarkPreviewOccluder(menuEl);
  detachGlobalListeners();
  if (menuEl) menuEl.classList.add('hidden');
  setAnchorExpanded(false);
  shellOverlayClosed('workspace-menu');
}

/** Whether the recent workspaces menu is open. */
export function isWorkspaceMenuOpen(): boolean {
  return menuOpen;
}

function attachGlobalListeners(): void {
  outsidePointerHandler = (e: PointerEvent) => {
    const target = e.target as Node | null;
    if (!menuEl || !anchorBtn) return;
    // The folder-name label toggles the menu too; let its click close it instead.
    const control = anchorBtn.closest('.workspace-control') ?? anchorBtn;
    // A folder's own action menu opens outside this one.
    if (menuEl.contains(target) || control.contains(target) || isContextMenuOpen()) return;
    closeWorkspaceMenu();
  };
  document.addEventListener('pointerdown', outsidePointerHandler, true);

  escapeHandler = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || isContextMenuOpen()) return;
    e.preventDefault();
    closeWorkspaceMenu();
    anchorBtn?.focus({ preventScroll: true });
  };
  document.addEventListener('keydown', escapeHandler, true);
}

function menuItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"]), button[aria-label]:not([disabled])'));
}

function onMenuKeydown(event: KeyboardEvent): void {
  const menu = event.currentTarget as HTMLElement;
  const items = menuItems(menu);
  if (items.length === 0) return;
  const index = items.indexOf(document.activeElement as HTMLElement);
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
    event.preventDefault();
    let next = event.key === 'ArrowDown' ? index + 1 : index - 1;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End' || (index < 0 && event.key === 'ArrowUp')) next = items.length - 1;
    items[(next + items.length) % items.length]?.focus();
  } else if ((event.key === 'Enter' || event.key === ' ') && document.activeElement instanceof HTMLLIElement) {
    event.preventDefault();
    document.activeElement.click();
  }
}

function createRecentRow(item: WorkspaceRecentItem): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'workspace-menu__item';
  li.dataset.workspacePath = item.path;
  li.setAttribute('role', 'menuitem');
  li.tabIndex = -1;
  if (!item.exists) {
    li.classList.add('workspace-menu__item--disabled');
    li.setAttribute('aria-disabled', 'true');
  }
  if (item.isCurrent) {
    li.setAttribute('aria-current', 'true');
  }

  const check = document.createElement('span');
  check.className = 'workspace-menu__check';
  check.textContent = item.isCurrent ? '✓' : '';
  check.setAttribute('aria-hidden', 'true');
  const mark = document.createElement('span');
  mark.className = 'workspace-menu__mark';
  if (item.iconDataUrl) rememberFavicon(item.path,item.iconDataUrl);
  mark.append(workspaceGlyph(item.path,item.label));
  mark.setAttribute('aria-hidden', 'true');

  const label = document.createElement('span');
  label.className = 'workspace-menu__label';
  label.textContent = inWindow(item.path) ? workspaceDisplayName(item.path) : item.label;

  const pathLine = document.createElement('span');
  pathLine.className = 'workspace-menu__path';
  pathLine.textContent = (item.folderCount ?? 1) > 1 ? `${item.folderCount} folders · ${item.path}` : item.path;
  li.title = (item.folderPaths ?? [item.path]).join('\n');

  li.appendChild(check);
  li.appendChild(mark);
  li.appendChild(label);
  li.appendChild(pathLine);

  const openWindow = openWorkspaces.get(normalizeWorkspacePath(item.path));
  const alreadyOpen = Boolean(openWindow) && !inWindow(item.path);
  const backgrounded = openWindow?.visible === false;
  if (alreadyOpen) {
    li.dataset.openInWindow = 'true';
    if (backgrounded) li.dataset.workspaceBackgrounded = 'true';
    li.title = backgrounded
      ? `${item.path} — running in the background`
      : `${item.path} — already open in another window`;
    const badge = document.createElement('span');
    badge.className = 'workspace-menu__open-badge';
    badge.textContent = backgrounded ? 'Background' : 'Open';
    li.appendChild(badge);
  }

  if (!item.exists) {
    if (!isPairedDevice()) {
      const locate = document.createElement('button');
      locate.type = 'button';
      locate.className = 'workspace-menu__locate';
      locate.textContent = 'Locate…';
      locate.setAttribute('aria-label', `Locate ${item.label}`);
      locate.addEventListener('click', (event) => {
        event.stopPropagation();
        closeWorkspaceMenu();
        void folderActions().then((actions) => actions.locateWorkspace(item.path, item.label));
      });
      li.appendChild(locate);
    }
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'workspace-menu__remove';
    removeBtn.setAttribute('aria-label', `Remove ${item.label} from recent workspaces`);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void (async () => {
        try {
          await removeRecentWorkspace(item.path);
          await renderMenuList();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          menuDeps.reportStatus('err', message);
        }
      })();
    });
    li.appendChild(removeBtn);

    li.addEventListener('click', () => {
      menuDeps.reportStatus('err', 'Workspace folder no longer exists');
    });
    return li;
  }

  // Nothing to offer on the row for this window's own folder.
  if (window.minnow?.window?.openWorkspace && !item.isCurrent && !inWindow(item.path)) {
    const newWindowBtn = document.createElement('button');
    newWindowBtn.type = 'button';
    newWindowBtn.className = 'workspace-menu__new-window';
    newWindowBtn.append(alreadyOpen ? '→' : createIcon('windowRestore', { size: 14 }));
    const action = alreadyOpen
      ? `Focus the window already on ${item.label}`
      : `Open ${item.label} in a new window`;
    newWindowBtn.title = action;
    newWindowBtn.setAttribute('aria-label', action);
    newWindowBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void openRecentInNewWindow(item);
    });
    li.appendChild(newWindowBtn);
  }

  // A window can only be released from outside itself, so the row that reports
  // a folder as open is also the place that closes it.
  if ((inWindow(item.path) || (alreadyOpen && !item.isCurrent)) && window.minnow?.window?.closeWorkspace) {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'workspace-menu__close-workspace';
    closeBtn.textContent = '×';
    const closeLabel = inWindow(item.path) ? `Close workspace ${workspaceDisplayName(item.path)}` : `Close the window on ${item.label}`;
    closeBtn.title = closeLabel;
    closeBtn.setAttribute('aria-label', closeLabel);
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void closeOpenWorkspaceRow(item);
    });
    li.appendChild(closeBtn);
  }

  li.addEventListener('click', () => {
    if (item.isCurrent) {
      closeWorkspaceMenu();
      return;
    }
    if (inWindow(item.path)) {
      closeWorkspaceMenu();
      activate(item.path);
      return;
    }
    // A folder open elsewhere is focused, never switched into this window —
    // two views on one folder would fight over the same sessions.db rows.
    if (alreadyOpen) {
      void openRecentInNewWindow(item);
      return;
    }
    void selectRecentWorkspace(item.path);
  });

  return li;
}

async function selectRecentWorkspace(absPath: string): Promise<void> {
  closeWorkspaceMenu();
  if (!onSelectWorkspace) return;
  menuDeps.reportStatus('spin', 'Switching workspace…');
  try {
    await onSelectWorkspace(absPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    menuDeps.reportStatus('err', message);
  }
}

const folderActions = () => import('./workspace-folder-actions');

/** One folder of the open workspace: name, branch and path, with its actions behind ⋯. */
function createFolderRow(folder: WorkspaceFolder): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'workspace-menu__item workspace-menu__folder';
  li.dataset.workspacePath = folder.path;
  li.setAttribute('role', 'menuitem');
  li.setAttribute('aria-haspopup', 'menu');
  li.tabIndex = -1;
  li.title = folder.path;
  const missing = folder.exists === false;
  if (missing) li.classList.add('workspace-menu__folder--missing');

  const mark = document.createElement('span');
  mark.className = 'workspace-menu__check';
  mark.setAttribute('aria-hidden', 'true');
  mark.append(createIcon('folder', { size: 14 }));
  const label = document.createElement('span');
  label.className = 'workspace-menu__label';
  const name = document.createElement('span');
  name.textContent = folder.name;
  label.append(name);
  if (folder.isMain) {
    const tag = document.createElement('span');
    tag.className = 'workspace-menu__tag';
    tag.textContent = 'Main';
    label.append(tag);
  }
  if (!missing) {
    const branch = document.createElement('span');
    branch.className = 'workspace-menu__branch';
    label.append(branch);
    void gitBranchForPath(folder.path).then((value) => {
      if (!value || !branch.isConnected) return;
      branch.replaceChildren(createIcon('gitBranch', { size: 12 }), value);
    });
  }
  const pathLine = document.createElement('span');
  pathLine.className = 'workspace-menu__path';
  if (missing) pathLine.textContent = `Not found · ${folder.path}`;
  else {
    // Folders of one workspace often share a long start, so the end is what must stay visible.
    pathLine.classList.add('workspace-menu__path--end');
    const text = document.createElement('bdi');
    text.dir = 'ltr';
    text.textContent = folder.path;
    pathLine.append(text);
  }
  li.append(mark, label, pathLine);

  const openActions = (anchor: HTMLElement) => void folderActions().then(({ folderMenuItems }) => {
    openContextMenu({ anchor, restoreFocus: anchor, label: `Actions for ${folder.name}`,
      items: folderMenuItems(folder).map((item) => ('onSelect' in item
        ? { ...item, onSelect: () => { closeWorkspaceMenu(); return item.onSelect(); } } : item)) });
  });
  if (missing && !isPairedDevice()) {
    const locate = document.createElement('button');
    locate.type = 'button';
    locate.className = 'workspace-menu__locate';
    locate.textContent = 'Locate…';
    locate.setAttribute('aria-label', `Locate ${folder.name}`);
    locate.addEventListener('click', (event) => {
      event.stopPropagation();
      closeWorkspaceMenu();
      void folderActions().then(async (actions) => {
        await (folder.isMain ? actions.locateWorkspace(folder.path, getWorkspaceLabel()) : actions.locateFolder(folder));
      });
    });
    li.append(locate);
  }
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'workspace-menu__more';
  more.append(createIcon('more', { size: 14 }));
  more.setAttribute('aria-label', `Actions for ${folder.name}`);
  more.title = 'Folder actions';
  more.addEventListener('click', (event) => { event.stopPropagation(); openActions(more); });
  li.append(more);
  li.addEventListener('click', () => openActions(li));
  li.addEventListener('contextmenu', (event) => { event.preventDefault(); openActions(more); });
  return li;
}

function createActionRow(label: string, icon: Parameters<typeof createIcon>[0], run: () => void): HTMLLIElement {
  const li = document.createElement('li');
  li.setAttribute('role', 'none');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'workspace-menu__action';
  button.setAttribute('role', 'menuitem');
  button.append(createIcon(icon, { size: 14 }), label);
  button.addEventListener('click', () => { closeWorkspaceMenu(); run(); });
  li.append(button);
  return li;
}

function createHeading(text: string): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'workspace-menu__heading';
  li.setAttribute('role', 'presentation');
  li.textContent = text;
  return li;
}

function createDivider(): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'workspace-menu__divider';
  li.setAttribute('role', 'separator');
  return li;
}

/**
 * The open workspace: its folders and what can be done to it. With one folder
 * there is nothing to list, so only the actions show.
 */
function paintCurrentWorkspace(menu: HTMLUListElement): void {
  const folders = getWorkspaceFolders();
  if (!getWorkspacePath() || folders.length === 0) return;
  if (folders.length > 1) {
    menu.append(createHeading(`Folders in ${getWorkspaceLabel()}`), ...folders.map(createFolderRow));
  }
  if (!isPairedDevice()) {
    menu.append(
      createActionRow('Add folder…', 'addFolder', () => void folderActions().then((m) => m.addFoldersToWorkspace())),
      createActionRow('Rename workspace…', 'edit', () => void folderActions().then((m) => m.renameCurrentWorkspace())),
    );
  }
  if (menu.childElementCount) menu.append(createDivider());
}

/** Paint MRU rows plus footer actions into the menu element. */
function paintWorkspaceMenuList(menu: HTMLUListElement, recent: WorkspaceRecentItem[]): void {
  const focused = menu.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  const workspace = focused?.closest<HTMLElement>('[data-workspace-path]')?.dataset.workspacePath;
  const action = focused?.className;
  menu.innerHTML = '';
  paintCurrentWorkspace(menu);
  if (windowPaths().length) {
    menu.appendChild(createHeading('Open in this window'));
    for (const path of windowPaths()) {
      const item = recent.find(r => normalizeWorkspacePath(r.path) === normalizeWorkspacePath(path));
      menu.appendChild(createRecentRow(item ?? { path, label: path.split(/[\\/]/).pop() || path, exists:true,
        isCurrent: normalizeWorkspacePath(path) === normalizeWorkspacePath(getWorkspacePath()) }));
    }
  }
  const other = recent.filter(item => !inWindow(item.path));
  if (other.length || !windowPaths().length) menu.appendChild(createHeading('Recent workspaces'));
  for (const item of other) menu.appendChild(createRecentRow(item));

  menu.appendChild(createDivider());

  const openLi = document.createElement('li');
  openLi.setAttribute('role', 'none');
  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'workspace-menu__action';
  openBtn.setAttribute('role', 'menuitem');
  openBtn.append(createIcon('folder', { size: 14 }), 'Open new workspace…');
  openBtn.addEventListener('click', () => {
    closeWorkspaceMenu();
    void onOpenNew?.();
  });
  openLi.appendChild(openBtn);
  menu.appendChild(openLi);

  const newWindow = window.minnow?.window?.newWindow;
  if (newWindow) {
    const newWindowLi = document.createElement('li');
    newWindowLi.setAttribute('role', 'none');
    const newWindowBtn = document.createElement('button');
    newWindowBtn.type = 'button';
    newWindowBtn.className = 'workspace-menu__action';
    newWindowBtn.setAttribute('role', 'menuitem');
    newWindowBtn.textContent = 'New window';
    newWindowBtn.addEventListener('click', () => {
      closeWorkspaceMenu();
      void (async () => {
        const result = await newWindow();
        if (!result.ok) menuDeps.reportStatus('err', result.error);
      })();
    });
    newWindowLi.appendChild(newWindowBtn);
    menu.appendChild(newWindowLi);
  }
  if (focused) {
    const replacement = menuItems(menu).find((item) => (
      item.closest<HTMLElement>('[data-workspace-path]')?.dataset.workspacePath === workspace &&
      item.className === action
    ));
    (replacement ?? menuItems(menu)[0])?.focus({ preventScroll: true });
  }
}

/** Re-fetch workspace and paint MRU rows. */
export async function renderMenuList(): Promise<void> {
  const menu = ensureMenu();
  const cached = getWorkspaceRecentItems();
  if (cached.length > 0) {
    paintWorkspaceMenuList(menu, [...cached]);
  }

  await refreshOpenWorkspaces();
  const info = await fetchWorkspace({ includeIcons:true });
  if (info) {
    setWorkspaceFromServer(info);
  }
  const recent = info?.recent ?? [...cached];
  paintWorkspaceMenuList(menu, [...recent]);
}

/** Open or close the menu for tests and the top bar button. */
export async function toggleWorkspaceMenu(btn: HTMLButtonElement): Promise<void> {
  if (!menuDeps.isServerAvailable()) {
    menuDeps.reportStatus('err', 'Workspace requires Minnow running locally');
    return;
  }

  if (menuOpen) {
    closeWorkspaceMenu();
    btn.focus({ preventScroll: true });
    return;
  }

  anchorBtn = btn;
  const menu = ensureMenu();
  const cached = getWorkspaceRecentItems();
  paintWorkspaceMenuList(menu, [...cached]);
  openShellOverlay('workspace-menu', closeWorkspaceMenu);
  menu.classList.remove('hidden');
  positionMenu(btn, menu);
  menuOpen = true;
  markPreviewOccluder(menu, 'menu');
  setAnchorExpanded(true);
  attachGlobalListeners();
  menuItems(menu)[0]?.focus({ preventScroll: true });
  try {
    await renderMenuList();
  } catch (error) {
    menuDeps.reportStatus('err', error instanceof Error ? error.message : 'Could not refresh recent workspaces');
  }
}

/** Test helper — render list into menu without opening. */
export async function renderWorkspaceMenuForTest(container?: HTMLElement): Promise<void> {
  if (container) {
    menuEl = container as HTMLUListElement;
    menuEl.className = 'workspace-menu';
    menuEl.setAttribute('role', 'menu');
  }
  await renderMenuList();
}

/** Reset module singletons between workspace menu tests. */
export function resetWorkspaceMenuForTests(): void {
  openWorkspaces = new Map();
  closeWorkspaceMenu();
  detachGlobalListeners();
  menuEl = null;
  anchorBtn = null;
  menuOpen = false;
  outsidePointerHandler = null;
  escapeHandler = null;
}
