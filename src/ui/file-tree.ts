import { WORKSPACE_FILE_MIME, WORKSPACE_FILES_MIME } from '../attachments/workspace-ref';
import { isRenderIdle, subscribeRenderIdle } from '../boot/render-idle';
import {
  beginCaptureDrag,
  capturePayloadFromDataTransfer,
  endCaptureDrag,
} from './capture-drag';
import { startNativeWorkspaceDrag } from '../attachments/native-file-drag';
import { parseListDirectoryResult, type ParsedListing } from '../lib/list-directory-parse';
import {
  invalidateCachedDirectoryListings,
  invalidateCachedDirectoryListingsForCurrentWorkspace,
} from '../tools/result-cache';
import { getFilePanelState, patchFilePanelState } from '../state/file-panel';
import { getWorkspacePath, loadWorkspaceFromServer } from '../state/workspace';
import { openContextMenu } from './context-menu';
import { createIcon } from './icon';
import {
  getTreeFolders,
  isInTree,
  isTreeFolderRoot,
  loadTreeFolders,
  pathInTreeFolder,
  treeFolderOf,
  type TreeFolder,
} from './file-tree-folders';
import { gitBranchForPath } from './workspace-folder-branches';
import { lookupWorkspaceRepos } from '../state/workspace-repos';
import {
  buildFileTreeToolContext,
  fileTreeListingRootsEqual,
  getFileTreeListingWorkspaceRoot,
  getFileTreeSidebarTitleSuffix,
  resolveFileTreeListingRoot,
  setFileTreeListingWorkspaceRoot,
} from './file-tree-listing-root';
import { isFileTreeServerAvailable } from './file-tree-server';
import {
  basenameOf,
  filterPaths,
  getFilterQuery,
  invalidateFileTreeIndex,
  sortFilteredPaths,
} from './file-tree-filter';
import { parseFileContentMatches, type FileContentMatch } from './file-tree-content-search';
import { fetchSharedFileIndex, resolveFileTreeSearch } from './file-tree-index-client';
import {
  dirname,
  joinTreePath,
  normalizeTreePath,
} from './file-tree-path';
import {
  buildMenuContext,
  hideFileTreeContextMenu,
  showFileTreeBackgroundContextMenu,
  showFileTreeRowContextMenu,
} from './file-tree-context-menu';
import { getFileTreeClipboard } from './file-tree-clipboard';
import { pasteTargetDirForPath } from './file-tree-path';
import {
  applyRowClickSelection,
  applyTreeSelectionToRows,
  clearTreeSelection,
  getTreeSelectionAnchor,
  getSelectedTreePaths,
  isTreePathSelected,
  pruneTreeSelectionToVisibleRows,
  rangeTreeSelection,
  replaceTreeSelection,
  selectAllVisibleTreeRows,
  selectionForRow,
  setTreeSelectionAnchor,
  toggleTreeSelection,
  treeSelectionCount,
  visibleTreeRowEntries,
} from './file-tree-selection';
type FileTreeEntryKind = 'file' | 'dir';
import {
  dirRowPaddingLeftPx,
  FILE_TREE_DIR_BASE_PADDING_PX,
  fileRowPaddingLeftPx,
} from './file-tree-indent';
import { isFileViewerEditorFocused } from './file-viewer-focus';
import {
  createFileTypeIconElement,
  createFolderTypeIconElement,
} from './file-type-icons';
import * as fileTreeOps from './file-tree-ops';

export {
  FILE_TREE_DEPTH_INDENT_PX,
  FILE_TREE_DIR_BASE_PADDING_PX,
  FILE_TREE_FILE_BASE_PADDING_PX,
} from './file-tree-indent';

const listingCache = new Map<string, ParsedListing>();
let listingScopeVersion = 0;
const loadingDirs = new Set<string>();

/**
 * Root refreshes currently in flight. `renderFileTree` paints "Loading project…"
 * whenever the root listing is missing, so a render that lands after the last
 * refresh finished used to leave that placeholder up for good — the tree looked
 * permanently stuck while the sibling window rendered fine. Anything above zero
 * means a refresh is still coming; zero means nobody is going to fill the cache
 * unless this render asks for it.
 */
let rootRefreshesInFlight = 0;

/** Git status letters keyed by repo-relative path (MIN-198 file tree badges). */
let gitStatusMap = new Map<string, string>();
let gitStatusPollTimer: ReturnType<typeof setTimeout> | undefined;
let gitStatusPollCwd: string | undefined;
let gitStatusPollDebounce: ReturnType<typeof setTimeout> | undefined;
let gitStatusPollInFlight = false;
let listingPoll: AbortController | null = null;
let listingPollOffset = 0;

// ── Git status ───────────────────────────────────────────────────────────────

/** Update git badge map; patch visible rows in place when possible. */
export function setFileTreeGitStatus(map: Map<string, string>): void {
  const prev = gitStatusMap;
  gitStatusMap = map;

  const changed = new Set<string>();
  for (const [path, status] of map) {
    if (prev.get(path) !== status) changed.add(path);
  }
  for (const path of prev.keys()) {
    if (!map.has(path)) changed.add(path);
  }
  if (changed.size === 0) return;

  let needsFullRender = false;
  for (const path of changed) {
    const row = document.querySelector<HTMLElement>(
      `[data-path="${CSS.escape(path)}"]`,
    );
    if (!row) {
      needsFullRender = true;
      break;
    }
    patchGitBadgeOnRow(row, path);
  }

  if (needsFullRender) {
    renderFileTree();
  }
}

/** Git poll timers must not block `node --test` process exit (happy-dom uses Node timers). */
function unrefPollTimerIfSupported(timer: ReturnType<typeof setTimeout> | null | undefined): void {
  if (timer != null && typeof timer === 'object' && 'unref' in timer) {
    (timer as { unref: () => void }).unref();
  }
}

/** Refresh Git badges and visible directory listings every 5s. */
let unsubscribeGitVisibility: (() => void) | null = null;
export function startFileTreeGitStatusPoll(cwd?: string): void {
  if (typeof window === 'undefined') return;
  const normalizedCwd = cwd?.trim() || undefined;
  if (normalizedCwd === gitStatusPollCwd && gitStatusPollTimer !== undefined) {
    return;
  }
  gitStatusPollCwd = normalizedCwd;
  listingPoll?.abort();
  listingPollOffset = 0;
  unsubscribeGitVisibility?.();
  unsubscribeGitVisibility = subscribeRenderIdle((idle) => {
    if (idle) listingPoll?.abort();
    else pollFileTree();
  });
  if (gitStatusPollTimer !== undefined) {
    clearInterval(gitStatusPollTimer);
  }
  if (gitStatusPollDebounce !== undefined) {
    clearTimeout(gitStatusPollDebounce);
  }
  gitStatusPollDebounce = setTimeout(() => {
    gitStatusPollDebounce = undefined;
    pollFileTree();
  }, 200);
  unrefPollTimerIfSupported(gitStatusPollDebounce);
  gitStatusPollTimer = setInterval(() => {
    pollFileTree();
  }, 5000);
  unrefPollTimerIfSupported(gitStatusPollTimer);
}

/** Stop git status polling (tests — open interval blocks node --test between files). */
export function stopFileTreeGitStatusPollForTests(): void {
  unsubscribeGitVisibility?.();
  unsubscribeGitVisibility = null;
  if (gitStatusPollDebounce !== undefined) {
    clearTimeout(gitStatusPollDebounce);
    gitStatusPollDebounce = undefined;
  }
  if (gitStatusPollTimer !== undefined) {
    clearInterval(gitStatusPollTimer);
    gitStatusPollTimer = undefined;
  }
  gitStatusPollCwd = undefined;
  gitStatusPollInFlight = false;
  listingPoll?.abort();
  listingPollOffset = 0;
}

function pollFileTree(): void {
  void pollFileTreeGitStatus();
  void pollFileTreeListings();
}

async function pollFileTreeGitStatus(): Promise<void> {
  if (gitStatusPollInFlight || isRenderIdle()) return;
  gitStatusPollInFlight = true;
  try {
    const { gitStatus } = await import('../state/git-api');
    const ws = getWorkspacePath().trim();
    const cwd = gitStatusPollCwd;
    const repos = await lookupWorkspaceRepos(cwd ? { checkoutPath: cwd } : { workspacePath: ws });
    const targets = repos?.some(repo => !repo.isRoot)
      ? repos.map(repo => ({ cwd: repo.absPath,
        prefix: repo.folderId ? `${normalizeTreePath(repo.absPath)}/` : repo.isRoot ? '' : `${repo.relPath}/` }))
      : [{ cwd, prefix: '' }];
    const statuses = await Promise.all(targets.map(async target => ({ ...target,
      result: await gitStatus(target.cwd, AbortSignal.timeout(10_000)),
    })));
    if (cwd !== gitStatusPollCwd || ws !== getWorkspacePath().trim()) return;
    if (statuses.every(row => !row.result.ok)) {
      if (!isFileTreeServerAvailable() && gitStatusPollTimer !== undefined) {
        clearInterval(gitStatusPollTimer);
        gitStatusPollTimer = undefined;
      }
    }

    const map = new Map<string, string>();
    for (const { result, prefix } of statuses) {
      if (!result.ok) continue;
      for (const bucket of [result.staged, result.unstaged, result.untracked]) {
        for (const entry of bucket ?? []) map.set(prefix + entry.path.replace(/\\/g, '/'), entry.status);
      }
    }
    setFileTreeGitStatus(map);
  } catch {
  } finally {
    gitStatusPollInFlight = false;
  }
}

function appendGitBadge(row: HTMLElement, fullPath: string): void {
  const status = gitStatusMap.get(fullPath.replace(/\\/g, '/'));
  if (!status) return;

  const badge = document.createElement('span');
  badge.className = `file-tree-git-badge file-tree-git-badge--${status === '?' ? 'untracked' : 'changed'}`;
  badge.textContent = status === '?' ? '?' : status.slice(0, 1).toUpperCase();
  badge.title = `Git: ${status}`;
  row.appendChild(badge);
}

/** Replace or remove the git badge on one rendered file row. */
function patchGitBadgeOnRow(row: HTMLElement, fullPath: string): void {
  row.querySelector('.file-tree-git-badge')?.remove();
  appendGitBadge(row, fullPath);
}

let crudBoundHost: HTMLElement | null = null;
let focusedTreePath: string | null = null;
let focusedTreeKind: FileTreeEntryKind | null = null;

// ── Cache ────────────────────────────────────────────────────────────────────

function isExpanded(path: string): boolean {
  if (path === '.') return !getFilePanelState().mainFolderCollapsed;
  return getFilePanelState().expandedDirs.includes(path);
}

export {
  buildFileTreeToolContext,
  getFileTreeListingWorkspaceRoot,
  getFileTreeSidebarTitleSuffix,
} from './file-tree-listing-root';

async function fetchListing(relativePath: string): Promise<ParsedListing | { error: string }> {
  const cached = listingCache.get(relativePath);
  if (cached) return cached;

  const scope = listingScopeVersion;
  const workspace = getWorkspacePath();
  const parsed = await readListing(relativePath, buildFileTreeToolContext());
  if (scope === listingScopeVersion && workspace === getWorkspacePath() && !('error' in parsed)) {
    listingCache.set(relativePath, parsed);
  }
  return parsed;
}

async function readListing(relativePath: string, context: { workspaceRoot?: string; signal?: AbortSignal }) {
  const { executeWorkspaceFileAction } = await import('../tools/client');
  const raw = (
    await executeWorkspaceFileAction('list_directory', { path: relativePath }, context)
  ).content;
  return parseListDirectoryResult(raw);
}

/** Compare fresh directory entries without replacing unchanged rows or refreshing hidden panes. */
async function pollFileTreeListings(): Promise<void> {
  const host = document.getElementById('fileTreeHost');
  if (listingPoll || isRenderIdle() || !isFileTreeServerAvailable()
    || !host?.checkVisibility?.({ visibilityProperty: true })) return;
  const treeInUse = () => host.contains(document.activeElement) || host.matches(':active');
  if (treeInUse()) return;
  const root = getFilePanelState().treeRoot || '.';
  recheckMissingFolders();
  if (!listingCache.has(root) && !getTreeFolders().length) return;
  const workspace = getWorkspacePath();
  const context = buildFileTreeToolContext();
  const expanded = [...host.querySelectorAll<HTMLElement>('[data-tree-dir]')]
    .map((group) => group.dataset.treeDir!).filter((dir) => dir !== root);
  // Check the root every pass and rotate through expanded folders to bound request volume.
  const count = Math.min(expanded.length, 7);
  const dirs = [root, ...Array.from({ length: count }, (_, i) => expanded[(listingPollOffset + i) % expanded.length])];
  if (expanded.length) listingPollOffset = (listingPollOffset + count) % expanded.length;
  const poll = new AbortController();
  listingPoll = poll;
  const signal = AbortSignal.any([poll.signal, AbortSignal.timeout(4_000)]);
  const stillCurrent = () => !signal.aborted && !isRenderIdle() && isFileTreeServerAvailable()
    && !treeInUse() && host.checkVisibility({ visibilityProperty: true })
    && workspace === getWorkspacePath() && context.workspaceRoot === getFileTreeListingWorkspaceRoot()
    && root === (getFilePanelState().treeRoot || '.');
  try {
    for (const dir of dirs) {
      if (!stillCurrent()) break;
      const previous = listingCache.get(dir);
      if (!previous || loadingDirs.has(dir)) continue;
      const next = await readListing(dir, { ...context, signal });
      if (!stillCurrent() || listingCache.get(dir) !== previous || 'error' in next) continue;
      const unchanged = (key: keyof ParsedListing) =>
        previous[key].length === next[key].length && previous[key].every((name, i) => name === next[key][i]);
      if (unchanged('dirs') && unchanged('files')) continue;
      listingCache.set(dir, next);
      invalidateFileTreeIndex();
      invalidateListingCacheScopes(context.workspaceRoot);
      if (getFilterQuery().trim()) renderFileTree();
      else patchDirChildren(dir, root);
    }
  } catch {
    // The next pass retries transient failures without replacing the visible listing.
  } finally {
    listingPoll = null;
  }
}

function setExpanded(path: string, open: boolean): void {
  const state = getFilePanelState();
  if (path === '.') {
    if (Boolean(state.mainFolderCollapsed) === open) patchFilePanelState({ mainFolderCollapsed: !open });
    return;
  }
  let next = [...state.expandedDirs];
  if (open && !next.includes(path)) {
    next.push(path);
  } else if (!open) {
    next = next.filter((p) => p !== path);
  }
  patchFilePanelState({ expandedDirs: next });
}

function invalidateListingCacheScopes(...roots: (string | undefined)[]): void {
  const main = getWorkspacePath().trim();
  const seen = new Set<string>();
  for (const root of roots) {
    const scope = root?.trim() || main;
    if (!scope || seen.has(scope)) continue;
    seen.add(scope);
    invalidateCachedDirectoryListings(scope);
  }
}

export function invalidateFileTreeCache(): void {
  listingCache.clear();
  invalidateFileTreeIndex();
  invalidateListingCacheScopes(
    getFileTreeListingWorkspaceRoot(),
    getWorkspacePath().trim() || undefined,
  );
  if (!getFileTreeListingWorkspaceRoot()) {
    invalidateCachedDirectoryListingsForCurrentWorkspace();
  }
}

export { affectedDirsFromTool } from './file-tree-invalidation';

/** Drop cached listings for specific directories only (not the whole tree). */
export function invalidateListingCacheForDirs(dirs: string[]): void {
  const unique = [...new Set(dirs.map((d) => normalizeTreePath(d)))];
  for (const dir of unique) {
    listingCache.delete(dir);
  }
  invalidateFileTreeIndex();
}

/** Depth of a directory relative to the tree root (0 = root listing). */
function treeDepthForDir(dir: string, treeRoot: string): number {
  if (getTreeFolders().length) {
    const inFolder = pathInTreeFolder(normalizeTreePath(dir));
    return 1 + (inFolder === '.' ? 0 : inFolder.split('/').length);
  }
  const normalizedDir = normalizeTreePath(dir);
  const normalizedRoot = normalizeTreePath(treeRoot);
  if (normalizedDir === normalizedRoot || normalizedDir === '.') return 0;
  const prefix = normalizedRoot === '.' ? '' : `${normalizedRoot}/`;
  const relative = normalizedDir.startsWith(prefix)
    ? normalizedDir.slice(prefix.length)
    : normalizedDir;
  return relative.split('/').filter(Boolean).length;
}

/** Re-render one expanded directory's children container without rebuilding the whole tree. */
function patchDirChildren(dir: string, treeRoot: string): void {
  const host = document.getElementById('fileTreeHost');
  if (!host) return;

  const normalizedDir = normalizeTreePath(dir);
  const normalizedRoot = normalizeTreePath(treeRoot);

  if (normalizedDir === normalizedRoot || normalizedDir === '.') {
    renderFileTree();
    return;
  }

  const container = host.querySelector<HTMLElement>(
    `[data-tree-dir="${CSS.escape(normalizedDir)}"]`,
  );
  if (!container) return;

  const restoreFocus = container.contains(document.activeElement);
  container.innerHTML = '';
  renderSubtree(container, normalizedDir, treeDepthForDir(normalizedDir, treeRoot));
  syncSelectionAfterRender();
  restoreFocusedTreeRow(host, restoreFocus);
}

function captureFileTreeScrollTop(): number {
  const host = document.getElementById('fileTreeHost');
  return host?.scrollTop ?? 0;
}

function restoreFileTreeScrollTop(scrollTop: number): void {
  const host = document.getElementById('fileTreeHost');
  if (host) host.scrollTop = scrollTop;
}

/**
 * Re-attach multi-select to freshly rendered rows. Every render replaces the row
 * elements, so the `--multiselected` class and `aria-selected` have to be painted
 * again; rows that vanished (a collapsed folder, a deleted file) leave the
 * selection at the same time so batch ops never target a path nobody can see.
 */
function syncSelectionAfterRender(): void {
  pruneTreeSelectionToVisibleRows();
  applyTreeSelectionToRows();
}

function restoreFocusedTreeRow(host: HTMLElement, restoreFocus: boolean): void {
  let path = focusedTreePath;
  let row: HTMLElement | null = null;
  while (path && path !== '.' && !row) {
    row = host.querySelector<HTMLElement>(`.file-tree-row[data-path="${CSS.escape(path)}"]`);
    path = dirname(path);
  }
  row ??= host.querySelector<HTMLElement>('.file-tree-row');
  host.removeAttribute('tabindex');
  if (!row) {
    // Keep focus inside the tree while asynchronous listings replace its rows.
    if (restoreFocus) {
      host.tabIndex = -1;
      host.focus({ preventScroll: true });
    }
    return;
  }
  host.querySelector<HTMLElement>('.file-tree-row[tabindex="0"]')?.setAttribute('tabindex', '-1');
  row.tabIndex = 0;
  if (restoreFocus) row.focus({ preventScroll: true });
  else if (row.dataset.path === focusedTreePath) row.classList.add('file-tree-row--focused');
}

// ── Refresh ──────────────────────────────────────────────────────────────────

/** Re-fetch and patch only the given directory listings (VS Code-style incremental refresh). */
export async function refreshDirectories(dirs: string[]): Promise<void> {
  if (!isFileTreeServerAvailable()) {
    renderFileTree();
    return;
  }

  if (getFilterQuery().trim()) {
    invalidateFileTreeIndex();
    renderFileTree();
    return;
  }

  if (dirs.length === 0) {
    await refreshFileTree();
    return;
  }
  const uniqueDirs = [...new Set(dirs.map((d) => normalizeTreePath(d)))].filter(isInTree);
  if (uniqueDirs.length === 0) return;

  const scrollTop = captureFileTreeScrollTop();
  invalidateListingCacheForDirs(uniqueDirs);

  const treeRoot = getFilePanelState().treeRoot || '.';
  for (const dir of uniqueDirs) {
    loadingDirs.add(dir);
    await fetchListing(dir);
    loadingDirs.delete(dir);
    patchDirChildren(dir, treeRoot);
  }

  restoreFileTreeScrollTop(scrollTop);
}

/** Reload the file tree after the effective listing root changes. */
async function refreshFileTreeForListingRootChange(
  nextRoot: string | undefined,
  prevRoot: string | undefined,
): Promise<void> {
  invalidateListingCacheScopes(prevRoot, nextRoot, getWorkspacePath().trim() || undefined);
  setFileTreeListingWorkspaceRoot(nextRoot);
  const scope = ++listingScopeVersion;
  listingCache.clear();
  loadingDirs.clear();
  gitStatusMap.clear();
  invalidateFileTreeIndex();

  patchFilePanelState({
    expandedDirs: [],
    selectedPath: null,
    openViewerTabs: [],
    activeViewerTab: null,
  });

  const { leaveFileViewerCheckout } = await import('./file-viewer');
  if (scope !== listingScopeVersion) return;
  leaveFileViewerCheckout(prevRoot ?? getWorkspacePath());
  await loadTreeFolders();
  if (scope !== listingScopeVersion) return;

  await refreshFileTree();
}

/** Sync file tree listing root with git panel worktree cwd; reload when root changes. */
export async function syncFileTreeToPanelWorktree(
  panelCwd?: string,
  options?: { force?: boolean },
): Promise<void> {
  const nextRoot = resolveFileTreeListingRoot(panelCwd);
  const prevRoot = getFileTreeListingWorkspaceRoot();

  if (!fileTreeListingRootsEqual(prevRoot, nextRoot)) {
    await refreshFileTreeForListingRootChange(nextRoot, prevRoot);
  } else if (options?.force) {
    await refreshFileTree();
  }

  if (!fileTreeListingRootsEqual(nextRoot, getFileTreeListingWorkspaceRoot())) return;
  startFileTreeGitStatusPoll(nextRoot ?? getWorkspacePath());
  syncFileSidebarTitleFromFileTree();
  void import('./terminal-panel').then((m) => m.syncTerminalFromFileExplorer());
}

/** Update #fileSidebarTitle when the files view is visible. */
export function syncFileSidebarTitleFromFileTree(): void {
  const title = document.getElementById('fileSidebarTitle');
  if (!title || document.getElementById('fileSidebarFilesView')?.hasAttribute('hidden') || title.textContent === 'Source Control') return;
  title.textContent = `Files${getFileTreeSidebarTitleSuffix()}`;
}

let filterRenderGeneration = 0;
let filterAbort: AbortController | null = null;

export async function expandDir(path: string): Promise<void> {
  if (!isFileTreeServerAvailable()) return;
  setExpanded(path, true);
  loadingDirs.add(path);
  renderFileTree();
  const listing = await fetchListing(path);
  if ('error' in listing && isTreeFolderRoot(path)) folderErrors.set(path, listing.error);
  else folderErrors.delete(path);
  loadingDirs.delete(path);
  renderFileTree();
}

export function collapseDir(path: string): void {
  setExpanded(path, false);
  renderFileTree();
}

// ── Rows ─────────────────────────────────────────────────────────────────────

function setFocusedRow(path: string, kind: FileTreeEntryKind, row: HTMLElement): void {
  focusedTreePath = path;
  focusedTreeKind = kind;
  const host = document.getElementById('fileTreeHost');
  host?.querySelector('.file-tree-row--focused')?.classList.remove('file-tree-row--focused');
  host?.querySelector('.file-tree-row[tabindex="0"]')?.setAttribute('tabindex', '-1');
  row.tabIndex = 0;
  row.classList.add('file-tree-row--focused');
}

/** Folder the tree lists (task worktree or main workspace); tree paths are relative to it. */
function fileTreeAbsoluteRoot(): string {
  return buildFileTreeToolContext().workspaceRoot?.trim() || getWorkspacePath().trim();
}

/**
 * Paths a drag starting on this row carries: the whole tree selection when the row
 * is part of a multi-row selection, otherwise just the row. Dragging an unselected
 * row must never haul along a selection the user made somewhere else.
 */
function dragPathsForRow(fullPath: string): string[] {
  if (treeSelectionCount() > 1 && isTreePathSelected(fullPath)) {
    return getSelectedTreePaths();
  }
  return [fullPath];
}

/**
 * Draggable file-tree row (composer copy + internal move). In Electron the drag
 * becomes a native OS file drag so it can also land in Explorer, Finder or another
 * app; in-app targets recognise it through the native drag session.
 */
function wireTreeRowDrag(row: HTMLElement, fullPath: string): { consumeClickAfterDrag: () => boolean } {
  row.draggable = true;
  let suppressClick = false;

  row.addEventListener('mousedown', () => {
    suppressClick = false;
  });

  row.addEventListener('dragstart', (event) => {
    suppressClick = true;
    const transfer = event.dataTransfer;
    if (!transfer) return;
    const paths = dragPathsForRow(fullPath);
    transfer.effectAllowed = 'copyMove';
    // First path only, so single-path readers (composer, terminal, capture) are unchanged.
    transfer.setData(WORKSPACE_FILE_MIME, paths[0]!);
    if (paths.length > 1) transfer.setData(WORKSPACE_FILES_MIME, paths.join('\n'));
    transfer.setData('text/plain', paths.join('\n'));
    const payload = capturePayloadFromDataTransfer(transfer);
    if (payload) beginCaptureDrag(transfer, payload);
    if (event.isTrusted) window.minnow?.window?.beginProjectDrag?.(paths, fileTreeAbsoluteRoot());
    startNativeWorkspaceDrag(event, fileTreeAbsoluteRoot(), paths, endCaptureDrag);
  });

  row.addEventListener('dragend', () => {
    suppressClick = true;
  });

  return {
    consumeClickAfterDrag: () => {
      if (!suppressClick) return false;
      suppressClick = false;
      return true;
    },
  };
}

function wireRowContextMenu(
  row: HTMLElement,
  path: string,
  kind: FileTreeEntryKind,
): void {
  row.dataset.path = path;
  row.dataset.entryKind = kind;

  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setFocusedRow(path, kind, row);
    // Right-clicking outside the selection moves it here, so the menu's batch
    // labels always describe what the user is pointing at.
    if (!isTreePathSelected(path)) {
      replaceTreeSelection([{ path, kind }]);
      setTreeSelectionAnchor(path);
    }
    showFileTreeRowContextMenu(buildMenuContext(path, kind), e.clientX, e.clientY);
  });

  row.addEventListener('focus', () => setFocusedRow(path, kind, row));
}

// ── Folder sections ──────────────────────────────────────────────────────────

/** Listing failures per section, so one unreadable folder never blanks the others. */
const folderErrors = new Map<string, string>();
let missingFoldersCheckedAt = 0;

/** A drive that was unplugged may be back: ask again now and then, only while one is missing. */
function recheckMissingFolders(): void {
  if (!getTreeFolders().some((folder) => folder.exists === false || folderErrors.has(folder.key))) return;
  if (Date.now() - missingFoldersCheckedAt < 20_000) return;
  missingFoldersCheckedAt = Date.now();
  const retry = [...folderErrors.keys()];
  void loadWorkspaceFromServer().then(() => { if (retry.length) void refreshFileTree(); });
}

/** Redraw after folders were added, removed, renamed or came back. */
export async function syncFileTreeFolders(): Promise<void> {
  await loadTreeFolders();
  folderErrors.clear();
  const { expandedDirs } = getFilePanelState();
  const kept = expandedDirs.filter(isInTree);
  if (kept.length !== expandedDirs.length) patchFilePanelState({ expandedDirs: kept });
  if (listingCache.size > 0 || document.getElementById('fileTreeHost')?.childElementCount) await refreshFileTree();
}

function showFolderMenu(folder: TreeFolder, at: { clientX: number; clientY: number } | HTMLElement): void {
  void import('./workspace-folder-actions').then(({ folderMenuItems }) => {
    const create = folder.exists === false ? [] : [
      { id: 'new-file', label: 'New File…', onSelect: () => fileTreeOps.createFileInDir(folder.key) },
      { id: 'new-folder', label: 'New Folder…', onSelect: () => fileTreeOps.createFolderInDir(folder.key) },
      ...(getFileTreeClipboard()?.paths.length
        ? [{ id: 'paste', label: 'Paste', onSelect: () => { void fileTreeOps.pasteInto(folder.key); } }] : []),
      { kind: 'separator' as const },
    ];
    const items = [...create, ...folderMenuItems(folder)];
    if (!items.length) return;
    openContextMenu({ label: `Actions for ${folder.name}`, items,
      ...(at instanceof HTMLElement ? { anchor: at, restoreFocus: at } : { clientX: at.clientX, clientY: at.clientY }) });
  });
}

function appendFolderSection(host: HTMLElement, folder: TreeFolder): void {
  const missing = folder.exists === false;
  const expanded = !missing && isExpanded(folder.key);
  const row = document.createElement('div');
  row.className = `file-tree-row file-tree-row--dir file-tree-row--folder${missing ? ' file-tree-row--missing' : ''}`;
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-level', '1');
  row.setAttribute('aria-label', `${folder.name}${folder.isMain ? ', main folder' : ''}${missing ? ', not found' : ''}`);
  if (!missing) row.setAttribute('aria-expanded', String(expanded));
  row.dataset.path = folder.key;
  row.dataset.entryKind = 'dir';
  row.title = folder.path;
  row.tabIndex = -1;
  if (missing) row.append(createIcon('warning', { size: 14, className: 'file-tree-folder-missing' }));
  else row.append(createExpandHit(row, folder.key, expanded));

  const label = document.createElement('span');
  label.className = 'file-tree-label';
  label.textContent = loadingDirs.has(folder.key) ? `${folder.name} …` : folder.name;
  row.append(label);
  const note = document.createElement('span');
  note.className = 'file-tree-folder-note';
  row.append(note);
  if (missing) {
    note.textContent = 'Not found';
    if (!folder.isMain) {
      const locate = document.createElement('button');
      locate.type = 'button';
      locate.className = 'file-tree-folder-locate';
      locate.textContent = 'Locate…';
      locate.setAttribute('aria-label', `Locate ${folder.name}`);
      locate.addEventListener('click', (event) => {
        event.stopPropagation();
        void import('./workspace-folder-actions').then((m) => m.locateFolder(folder));
      });
      row.append(locate);
    }
  } else if (folder.shared) {
    note.textContent = 'Shared';
    note.title = 'This worktree has no copy of this folder. Changes reach the folder other chats use.';
  } else {
    void gitBranchForPath(folder.path).then((branch) => { if (branch && note.isConnected) note.textContent = branch; });
  }

  const toggle = () => {
    if (missing) return;
    if (expanded) collapseDir(folder.key);
    else void expandDir(folder.key);
  };
  row.addEventListener('click', () => {
    setFocusedRow(folder.key, 'dir', row);
    clearTreeSelection();
    toggle();
  });
  row.addEventListener('keydown', (event) => {
    if (event.target !== row) return;
    if (event.key === 'Enter') { event.preventDefault(); toggle(); }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); showFolderMenu(folder, row); }
  });
  row.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
    setFocusedRow(folder.key, 'dir', row);
    hideFileTreeContextMenu();
    showFolderMenu(folder, event);
  });
  row.addEventListener('focus', () => setFocusedRow(folder.key, 'dir', row));
  host.append(row);
  if (!expanded) return;

  const group = document.createElement('div');
  group.className = 'file-tree-children';
  group.id = `file-tree-children-${encodeURIComponent(folder.key)}`;
  group.setAttribute('role', 'group');
  group.dataset.treeDir = folder.key;
  row.setAttribute('aria-owns', group.id);
  host.append(group);
  const failure = folderErrors.get(folder.key);
  if (failure && !listingCache.has(folder.key)) {
    const text = document.createElement('p');
    text.className = 'file-tree-empty file-tree-error';
    text.textContent = friendlyListingError(failure);
    group.append(text);
  } else renderSubtree(group, folder.key, 1);
}

function appendAddFolderRow(host: HTMLElement): void {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'file-tree-add-folder';
  button.append(createIcon('addFolder', { size: 14 }), 'Add folder…');
  button.addEventListener('click', () => { void import('./workspace-folder-actions').then((m) => m.addFoldersToWorkspace()); });
  host.append(button);
}

// ── Render ───────────────────────────────────────────────────────────────────

function renderOfflineEmpty(host: HTMLElement): void {
  host.innerHTML = '';
  const msg = document.createElement('p');
  msg.className = 'file-tree-empty';
  msg.textContent = 'Open Minnow to browse project files.';
  host.appendChild(msg);
}

function friendlyListingError(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes('allowlist') || lower.includes('workspaceroot')) {
    return 'Worktree unavailable. Check that it is registered and still exists on disk.';
  }
  return message;
}

function renderTreeError(host: HTMLElement, message: string): void {
  host.innerHTML = '';
  const msg = document.createElement('p');
  msg.className = 'file-tree-empty file-tree-error';
  msg.textContent = friendlyListingError(message);
  host.appendChild(msg);
  if (/permission.*denied/i.test(message)) {
    const actions = document.createElement('div');
    actions.className = 'file-tree-readiness-actions';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'file-tree-readiness-action';
    retry.textContent = 'Retry file browsing';
    retry.addEventListener('click', () => void refreshFileTree());
    actions.append(retry);
    host.appendChild(actions);
  }
}

function createExpandHit(row: HTMLElement, path: string, expanded: boolean): HTMLSpanElement {
  const hit = document.createElement('span');
  hit.className = 'file-tree-expand' + (expanded ? ' open' : '');
  hit.setAttribute('aria-hidden', 'true');
  hit.addEventListener('click', (e) => {
    e.stopPropagation();
    row.focus({ preventScroll: true });
    if (expanded) collapseDir(path);
    else void expandDir(path);
  });
  return hit;
}

function appendDirRow(
  host: HTMLElement,
  parentPath: string,
  name: string,
  depth: number,
): void {
  const fullPath = joinTreePath(parentPath, name);
  const expanded = isExpanded(fullPath);
  const loading = loadingDirs.has(fullPath);

  const row = document.createElement('div');
  row.className = 'file-tree-row file-tree-row--dir';
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-level', String(depth + 1));
  row.setAttribute('aria-label', name);
  row.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  row.setAttribute('data-path', fullPath);
  row.style.paddingLeft = `${dirRowPaddingLeftPx(depth)}px`;
  row.tabIndex = -1;

  row.appendChild(createExpandHit(row, fullPath, expanded));
  row.appendChild(createFolderTypeIconElement(name, 'tree', { expanded }));

  const label = document.createElement('span');
  label.className = 'file-tree-label';
  label.textContent = loading ? `${name} …` : name;
  row.appendChild(label);

  const drag = wireTreeRowDrag(row, fullPath);

  row.addEventListener('click', (e) => {
    if (drag.consumeClickAfterDrag()) return;
    setFocusedRow(fullPath, 'dir', row);
    // Ctrl/Cmd or Shift is a selection gesture, not a request to expand.
    if (applyRowClickSelection(fullPath, 'dir', e) === 'selection-only') return;
    if (expanded) collapseDir(fullPath);
    else void expandDir(fullPath);
  });
  row.addEventListener('dblclick', (e) => {
    e.preventDefault();
    if (!expanded) void expandDir(fullPath);
  });
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (expanded) collapseDir(fullPath);
      else void expandDir(fullPath);
    }
  });

  wireRowContextMenu(row, fullPath, 'dir');
  host.appendChild(row);

  if (expanded) {
    const group = document.createElement('div');
    group.className = 'file-tree-children';
    group.id = `file-tree-children-${encodeURIComponent(fullPath)}`;
    group.setAttribute('role', 'group');
    group.setAttribute('data-tree-dir', fullPath);
    row.setAttribute('aria-owns', group.id);
    host.appendChild(group);
    renderSubtree(group, fullPath, depth + 1);
  }
}

function appendFileRow(
  host: HTMLElement,
  parentPath: string,
  name: string,
  depth: number,
): void {
  const fullPath = joinTreePath(parentPath, name);
  const selected = getFilePanelState().selectedPath === fullPath;

  const row = document.createElement('div');
  row.className = 'file-tree-row file-tree-row--file' + (selected ? ' selected' : '');
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-level', String(depth + 1));
  row.setAttribute('data-path', fullPath);
  row.style.paddingLeft = `${fileRowPaddingLeftPx(depth)}px`;
  row.tabIndex = -1;

  row.appendChild(createFileTypeIconElement(name, 'tree'));

  const label = document.createElement('span');
  label.className = 'file-tree-label';
  label.textContent = name;
  row.appendChild(label);

  const drag = wireTreeRowDrag(row, fullPath);

  row.addEventListener('click', (e) => {
    e.stopPropagation();
    setFocusedRow(fullPath, 'file', row);
    if (drag.consumeClickAfterDrag()) return;
    if (applyRowClickSelection(fullPath, 'file', e) === 'selection-only') return;
    void import('./file-viewer').then((m) => m.openFileInViewer(fullPath));
  });
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void import('./file-viewer').then((m) => m.openFileInViewer(fullPath));
    }
  });

  wireRowContextMenu(row, fullPath, 'file');
  appendGitBadge(row, fullPath);
  host.appendChild(row);
}

function appendFlatFileRow(host: HTMLElement, fullPath: string, contentMatch?: FileContentMatch): void {
  const selected = getFilePanelState().selectedPath === fullPath;
  const base = basenameOf(fullPath);
  const shown = pathInTreeFolder(fullPath);
  const parent =
    shown.includes('/') ? shown.slice(0, shown.length - base.length - 1) : '';

  const row = document.createElement('div');
  row.className =
    'file-tree-row file-tree-row--file file-tree-row--flat' +
    (contentMatch ? ' file-tree-row--content-match' : '') + (selected ? ' selected' : '');
  row.setAttribute('role', 'option');
  row.setAttribute('data-path', fullPath);
  row.style.paddingLeft = `${FILE_TREE_DIR_BASE_PADDING_PX}px`;
  row.tabIndex = -1;

  row.appendChild(createFileTypeIconElement(base, 'tree'));

  const label = document.createElement('span');
  label.className = 'file-tree-label file-tree-label--flat';
  if (parent) {
    const parentSpan = document.createElement('span');
    parentSpan.className = 'file-tree-path-parent';
    parentSpan.textContent = `${parent}/`;
    const baseSpan = document.createElement('span');
    baseSpan.className = 'file-tree-path-base';
    baseSpan.textContent = base;
    label.appendChild(parentSpan);
    label.appendChild(baseSpan);
  } else {
    label.textContent = base;
  }
  if (contentMatch) {
    const preview = document.createElement('span');
    preview.className = 'file-tree-content-preview';
    preview.textContent = `${contentMatch.line}: ${contentMatch.snippet}`;
    preview.title = `${fullPath}:${contentMatch.line}: ${contentMatch.snippet}`;
    label.appendChild(preview);
  }
  row.appendChild(label);

  const drag = wireTreeRowDrag(row, fullPath);

  const openResult = () => {
    void import('./file-viewer').then((m) => m.openFileInViewer(fullPath, contentMatch ? {
      asCode: true,
      initialLineRange: { startLine: contentMatch.line, endLine: contentMatch.line },
    } : undefined));
  };

  row.addEventListener('click', (e) => {
    e.stopPropagation();
    setFocusedRow(fullPath, 'file', row);
    if (drag.consumeClickAfterDrag()) return;
    if (applyRowClickSelection(fullPath, 'file', e) === 'selection-only') return;
    openResult();
  });
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openResult();
    }
  });

  wireRowContextMenu(row, fullPath, 'file');
  appendGitBadge(row, fullPath);
  host.appendChild(row);
}

/** Every file in the tree's folders, in tree spelling, for Go to file (Mod+P). */
export function fetchWorkspaceFileList(signal: AbortSignal): Promise<string[] | { error: string }> {
  const context = buildFileTreeToolContext();
  return fetchTreeFileIndex('.', context.workspaceRoot ?? getWorkspacePath(), signal);
}

/** File names from every section, each in its own tree spelling. */
async function fetchTreeFileIndex(root: string, workspaceRoot: string, signal: AbortSignal): Promise<string[] | { error: string }> {
  const folders = root === '.' ? getTreeFolders().filter((folder) => folder.exists !== false) : [];
  if (folders.length < 2) return fetchSharedFileIndex(root, workspaceRoot, signal);
  const results = await Promise.all(folders.map(async (folder) => {
    const files = await fetchSharedFileIndex('.', folder.isMain ? workspaceRoot : folder.path, signal);
    return 'error' in files || folder.isMain ? files : files.map((file) => joinTreePath(folder.key, file));
  }));
  const lists = results.filter((result): result is string[] => Array.isArray(result));
  return lists.length ? lists.flat() : results[0]!;
}

/** Search hits, under a heading per folder when there are several. */
function appendFlatResults(host: HTMLElement, items: Array<{ path: string; match?: FileContentMatch }>): void {
  const folders = getTreeFolders();
  if (!folders.length) {
    for (const item of items) appendFlatFileRow(host, item.path, item.match);
    return;
  }
  for (const folder of folders) {
    const own = items.filter((item) => treeFolderOf(item.path)?.key === folder.key);
    if (!own.length) continue;
    const heading = document.createElement('p');
    heading.className = 'file-tree-results-folder';
    heading.setAttribute('role', 'presentation');
    heading.textContent = `${folder.name} · ${own.length}`;
    host.append(heading);
    for (const item of own) appendFlatFileRow(host, item.path, item.match);
  }
}

async function renderFlatResults(host: HTMLElement, root: string, query: string): Promise<void> {
  const generation = ++filterRenderGeneration;
  filterAbort?.abort();
  const controller = new AbortController();
  filterAbort = controller;
  const context = { ...buildFileTreeToolContext(), signal: controller.signal };
  const isCurrent = () => generation === filterRenderGeneration && !controller.signal.aborted && getFilterQuery().trim() === query;
  const restoreFocus = host.contains(document.activeElement);
  host.innerHTML = '';
  host.setAttribute('role', 'listbox');
  host.setAttribute('aria-label', 'Filtered project files');
  host.setAttribute('aria-multiselectable', 'true');

  const wait = document.createElement('p');
  wait.className = 'file-tree-loading';
  wait.textContent = 'Searching project…';
  host.appendChild(wait);
  restoreFocusedTreeRow(host, restoreFocus);

  const contentResult = import('../tools/client').then(({ executeWorkspaceFileAction }) => executeWorkspaceFileAction('grep', {
    pattern: query,
    path: root,
    literal: true,
    case_insensitive: true,
    head_limit: 200,
  }, context)).then((result) => result.content).catch(() => '');
  const result = await resolveFileTreeSearch(
    fetchTreeFileIndex(root, context.workspaceRoot ?? getWorkspacePath(), controller.signal),
    contentResult,
    isCurrent,
    (paths) => {
      const restoreFocus = host.contains(document.activeElement);
      host.innerHTML = '';
      const names = sortFilteredPaths(filterPaths(paths, query), query);
      appendFlatResults(host, names.slice(0, 200).map((path) => ({ path })));
      const contentWait = document.createElement('p');
      contentWait.className = 'file-tree-loading';
      contentWait.textContent = 'Searching file contents…';
      host.appendChild(contentWait);
      syncSelectionAfterRender();
      restoreFocusedTreeRow(host, restoreFocus);
    },
  );
  if (!result) return;

  const restoreResultsFocus = host.contains(document.activeElement);
  host.innerHTML = '';
  host.setAttribute('role', 'listbox');
  host.setAttribute('aria-label', 'Filtered project files');
  host.setAttribute('aria-multiselectable', 'true');

  if ('error' in result) {
    controller.abort();
    renderTreeError(host, result.error);
    restoreFocusedTreeRow(host, restoreResultsFocus);
    return;
  }
  const indexResult = result.paths;
  const grepResult = result.content;

  const nameMatches = sortFilteredPaths(filterPaths(indexResult, query), query);
  const indexedPaths = new Set(indexResult);
  const nameMatchSet = new Set(nameMatches);
  const contentMatches = parseFileContentMatches(grepResult)
    .filter((match) => indexedPaths.has(match.path));
  const contentByPath = new Map(contentMatches.map((match) => [match.path, match]));
  const contentOnlyMatches = contentMatches.filter((match) => !nameMatchSet.has(match.path));
  if (nameMatches.length === 0 && contentOnlyMatches.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'file-tree-empty';
    empty.textContent = 'No matching files';
    host.appendChild(empty);
    restoreFocusedTreeRow(host, restoreResultsFocus);
    return;
  }

  appendFlatResults(host, [
    ...nameMatches.slice(0, 200).map((path) => ({ path, match: contentByPath.get(path) })),
    ...contentOnlyMatches.slice(0, Math.max(0, 200 - nameMatches.length)).map((match) => ({ path: match.path, match })),
  ]);
  syncSelectionAfterRender();
  restoreFocusedTreeRow(host, restoreResultsFocus);
  if (nameMatches.length + contentOnlyMatches.length > 200) {
    const note = document.createElement('p');
    note.className = 'file-tree-empty';
    note.textContent = 'Showing the first 200 files. Narrow your search to see more.';
    host.appendChild(note);
  }
}

function renderSubtree(host: HTMLElement, dirPath: string, depth: number): void {
  const listing = listingCache.get(dirPath);
  if (!listing) {
    if (loadingDirs.has(dirPath)) {
      const wait = document.createElement('p');
      wait.className = 'file-tree-loading';
      wait.textContent = 'Loading…';
      host.appendChild(wait);
    }
    return;
  }

  for (const dir of listing.dirs) {
    appendDirRow(host, dirPath, dir, depth);
  }
  for (const file of listing.files) {
    appendFileRow(host, dirPath, file, depth);
  }
}

// ── Init ─────────────────────────────────────────────────────────────────────

export function renderFileTree(): void {
  const host = document.getElementById('fileTreeHost');
  if (!host) return;

  const scrollTop = captureFileTreeScrollTop();
  const restoreFocus = host.contains(document.activeElement);

  if (!isFileTreeServerAvailable()) {
    filterAbort?.abort();
    filterAbort = null;
    filterRenderGeneration += 1;
    renderOfflineEmpty(host);
    restoreFocusedTreeRow(host, restoreFocus);
    restoreFileTreeScrollTop(scrollTop);
    return;
  }

  const activeFilter = getFilterQuery().trim();
  if (activeFilter) {
    const root = getFilePanelState().treeRoot || '.';
    void renderFlatResults(host, root, activeFilter).then(() => {
      restoreFileTreeScrollTop(scrollTop);
    });
    return;
  }
  filterRenderGeneration += 1;
  filterAbort?.abort();
  filterAbort = null;

  const root = getFilePanelState().treeRoot || '.';
  const rootListing = listingCache.get(root);
  const folders = root === '.' ? getTreeFolders() : [];

  if (folders.length) {
    host.innerHTML = '';
    host.setAttribute('role', 'tree');
    host.setAttribute('aria-label', 'Workspace files');
    host.setAttribute('aria-multiselectable', 'true');
    for (const folder of folders) appendFolderSection(host, folder);
    appendAddFolderRow(host);
    syncSelectionAfterRender();
    restoreFocusedTreeRow(host, restoreFocus);
    restoreFileTreeScrollTop(scrollTop);
    if (listingCache.size === 0 && folderErrors.size === 0 && rootRefreshesInFlight === 0 && loadingDirs.size === 0) void refreshFileTree();
    return;
  }

  if (!rootListing) {
    host.innerHTML = '';
    host.setAttribute('role', 'tree');
    host.setAttribute('aria-label', 'Project files');
    const wait = document.createElement('p');
    wait.className = 'file-tree-loading';
    wait.textContent = 'Loading project…';
    host.appendChild(wait);
    restoreFocusedTreeRow(host, restoreFocus);
    restoreFileTreeScrollTop(scrollTop);
    // No refresh is running, so the placeholder would stay up forever. Kick one.
    if (rootRefreshesInFlight === 0 && !loadingDirs.has(root)) {
      void refreshFileTree();
    }
    return;
  }

  host.innerHTML = '';
  host.setAttribute('role', 'tree');
  host.setAttribute('aria-label', 'Project files');
  host.setAttribute('aria-multiselectable', 'true');
  renderSubtree(host, root, 0);
  syncSelectionAfterRender();
  restoreFocusedTreeRow(host, restoreFocus);

  restoreFileTreeScrollTop(scrollTop);
}

export async function refreshFileTree(): Promise<void> {
  rootRefreshesInFlight += 1;
  try {
    await refreshFileTreeInner();
  } catch (err) {
    // Never leave the "Loading project…" placeholder standing on a throw.
    const host = document.getElementById('fileTreeHost');
    if (host) renderTreeError(host, err instanceof Error ? err.message : String(err));
  } finally {
    rootRefreshesInFlight -= 1;
  }
}

async function refreshFileTreeInner(): Promise<void> {
  const scope = listingScopeVersion;
  const workspace = getWorkspacePath();
  const scrollTop = captureFileTreeScrollTop();
  invalidateFileTreeCache();
  if (!isFileTreeServerAvailable()) {
    renderFileTree();
    return;
  }

  const root = getFilePanelState().treeRoot || '.';
  loadingDirs.add(root);
  renderFileTree();

  let rootResult: ParsedListing | { error: string };
  try {
    rootResult = await fetchListing(root);
  } finally {
    if (scope === listingScopeVersion) loadingDirs.delete(root);
  }

  if (scope !== listingScopeVersion || workspace !== getWorkspacePath()) return;
  const sections = getTreeFolders();
  folderErrors.clear();
  if ('error' in rootResult) {
    if (!sections.length) {
      const host = document.getElementById('fileTreeHost');
      if (host) renderTreeError(host, rootResult.error);
      return;
    }
    folderErrors.set(root, rootResult.error);
  }

  const missing = new Set(sections.filter((folder) => folder.exists === false).map((folder) => folder.key));
  const expanded = getFilePanelState().expandedDirs.filter((dir) => {
    const section = treeFolderOf(dir);
    return isInTree(dir) && !(section && missing.has(section.key));
  });
  if (expanded.length > 0) {
    for (const dir of expanded) {
      loadingDirs.add(dir);
    }
    await Promise.all(
      expanded.map(async (dir) => {
        try {
          const listing = await fetchListing(dir);
          if ('error' in listing && isTreeFolderRoot(dir)) folderErrors.set(dir, listing.error);
        } finally {
          if (scope === listingScopeVersion) loadingDirs.delete(dir);
        }
      }),
    );
  }

  if (scope === listingScopeVersion && workspace === getWorkspacePath()) {
    renderFileTree();
    restoreFileTreeScrollTop(scrollTop);
  }
}

export async function initFileTreeIfNeeded(): Promise<void> {
  if (!isFileTreeServerAvailable()) {
    renderFileTree();
    return;
  }
  if (listingCache.size === 0) {
    await refreshFileTree();
  } else {
    renderFileTree();
  }
}

// ── Keys ─────────────────────────────────────────────────────────────────────

/** F2 on a section renames it in this workspace; the main folder goes by the workspace's name. */
function renameFolderSection(path: string): boolean {
  const folder = getTreeFolders().find((candidate) => candidate.key === path);
  if (!folder) return false;
  if (!folder.isMain) void import('./workspace-folder-actions').then((m) => m.renameFolder(folder));
  return true;
}

/** F2 rename — tree row focus or open file while CodeMirror is focused (BUG-018). */
function handleRenameShortcut(e: KeyboardEvent): void {
  if (e.key !== 'F2' || e.defaultPrevented || !isFileTreeServerAvailable()) return;

  if (focusedTreePath && focusedTreeKind && document.activeElement?.matches('#fileTreeHost .file-tree-row')) {
    e.preventDefault();
    if (renameFolderSection(focusedTreePath)) return;
    fileTreeOps.renamePath(focusedTreePath, focusedTreeKind);
    return;
  }

  if (!isFileViewerEditorFocused()) return;

  e.preventDefault();
  void import('./file-viewer').then((viewer) => {
    const open = viewer.getOpenViewerPath();
    if (open) fileTreeOps.renamePath(open, 'file');
  });
}

/** Move keyboard focus to a rendered row and mark it focused. */
function focusTreeRow(path: string, kind: FileTreeEntryKind): void {
  const row = document.getElementById('fileTreeHost')?.querySelector<HTMLElement>(
    `.file-tree-row[data-path="${CSS.escape(path)}"]`,
  );
  if (!row) return;
  setFocusedRow(path, kind, row);
  row.focus();
  row.scrollIntoView?.({ block: 'nearest' });
}

/**
 * Arrow-key navigation over the rendered rows. Plain moves focus and selection
 * together, Shift extends the range from the anchor (so the selection the user is
 * building stays visible), Ctrl/Cmd moves focus only so they can reach a row and
 * toggle it without losing what they already picked.
 */
function handleArrowNavigation(e: KeyboardEvent): void {
  const rows = visibleTreeRowEntries({ folders: true });
  if (rows.length === 0) return;

  const focused = focusedTreePath ? normalizeTreePath(focusedTreePath) : null;
  const current = focused ? rows.findIndex((row) => row.path === focused) : -1;
  let nextIndex: number;
  if (e.key === 'Home') nextIndex = 0;
  else if (e.key === 'End') nextIndex = rows.length - 1;
  else if (e.key === 'ArrowDown') nextIndex = current + 1;
  else nextIndex = current < 0 ? rows.length - 1 : current - 1;
  e.preventDefault();
  const next = rows[nextIndex];
  if (!next) return;

  if (e.shiftKey) {
    const anchor = getTreeSelectionAnchor() ?? focusedTreePath ?? next.path;
    setTreeSelectionAnchor(anchor);
    const range = rangeTreeSelection(anchor, next.path);
    if (range.length > 0) replaceTreeSelection(range);
  } else if (!e.ctrlKey && !e.metaKey) {
    const section = isTreeFolderRoot(next.path);
    replaceTreeSelection(section ? [] : [next]);
    setTreeSelectionAnchor(section ? null : next.path);
  }

  focusTreeRow(next.path, next.kind);
}

function handleFolderNavigation(e: KeyboardEvent, row: HTMLElement, path: string): void {
  const expanded = row.getAttribute('aria-expanded');
  if (e.key === 'ArrowRight') {
    if (expanded === 'false') void expandDir(path);
    else if (expanded === 'true') {
      const child = row.nextElementSibling?.querySelector<HTMLElement>('.file-tree-row');
      if (child?.dataset.path) focusTreeRow(child.dataset.path, child.dataset.entryKind === 'dir' ? 'dir' : 'file');
    }
  } else if (expanded === 'true') {
    collapseDir(path);
  } else {
    if (!isTreeFolderRoot(path)) focusTreeRow(dirname(path), 'dir');
  }
  e.preventDefault();
}

function handleTreeKeydown(e: KeyboardEvent): void {
  if (e.defaultPrevented || !isFileTreeServerAvailable()) return;

  if (e.key === 'F2') {
    handleRenameShortcut(e);
    return;
  }

  if (isFileViewerEditorFocused()) return;

  const row = (e.target as HTMLElement | null)?.closest<HTMLElement>('.file-tree-row');
  if (!row) return;
  const meta = e.metaKey;
  const ctrl = e.ctrlKey;
  const mod = meta || ctrl;

  if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
    handleArrowNavigation(e);
    return;
  }
  if (!mod && row.getAttribute('role') === 'treeitem' && row.dataset.path &&
      (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
    handleFolderNavigation(e, row, row.dataset.path);
    return;
  }
  if (mod && (e.key === 'a' || e.key === 'A')) {
    e.preventDefault();
    selectAllVisibleTreeRows();
    return;
  }
  if (e.key === 'Escape' && treeSelectionCount() > 0) {
    e.preventDefault();
    clearTreeSelection();
    return;
  }

  if (!focusedTreePath || !focusedTreeKind) return;
  if (isTreeFolderRoot(focusedTreePath)) {
    if (mod && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      void fileTreeOps.pasteInto(focusedTreePath);
    }
    return;
  }
  if (e.key === ' ' && row.getAttribute('role') === 'treeitem') {
    e.preventDefault();
    toggleTreeSelection({ path: focusedTreePath, kind: focusedTreeKind });
    setTreeSelectionAnchor(focusedTreePath);
    return;
  }
  const selected = selectionForRow(focusedTreePath, focusedTreeKind);

  if (mod && (e.key === 'c' || e.key === 'C')) {
    e.preventDefault();
    const files = selected.filter((entry) => entry.kind === 'file').map((entry) => entry.path);
    if (files.length > 0) fileTreeOps.copyPathsToClipboard(files);
    return;
  }
  if (mod && (e.key === 'x' || e.key === 'X')) {
    e.preventDefault();
    fileTreeOps.cutPathsToClipboard(selected.map((entry) => entry.path));
    return;
  }
  if (mod && (e.key === 'v' || e.key === 'V')) {
    e.preventDefault();
    const target = pasteTargetDirForPath(focusedTreePath, focusedTreeKind);
    void fileTreeOps.pasteInto(target);
    return;
  }

  if (e.key === 'Delete') {
    e.preventDefault();
    void fileTreeOps.deletePaths(selected);
  }
}

/** Bind tree host shortcuts and background context menu (once). */
export function initFileTreeCrud(): void {
  const host = document.getElementById('fileTreeHost');
  if (!host || crudBoundHost === host) return;
  crudBoundHost = host;

  host.addEventListener('keydown', handleTreeKeydown);
  document.addEventListener('keydown', handleRenameShortcut);

  // Clicking empty tree space drops the selection, the same as a file manager.
  host.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('.file-tree-row')) return;
    clearTreeSelection();
  });

  host.addEventListener('contextmenu', (e) => {
    const target = e.target as HTMLElement;
    if (target.closest('.file-tree-row')) return;
    if (!isFileTreeServerAvailable()) return;
    e.preventDefault();
    hideFileTreeContextMenu();
    const root = getFilePanelState().treeRoot || '.';
    showFileTreeBackgroundContextMenu(root, e.clientX, e.clientY);
  });
}

export {
  clearTreeSelection,
  getSelectedTreePaths,
  getTreeSelection,
  isTreePathSelected,
  treeSelectionCount,
} from './file-tree-selection';

/** Test helper: current keyboard focus path in the tree. */
export function getFocusedTreePathForTests(): {
  path: string | null;
  kind: FileTreeEntryKind | null;
} {
  return { path: focusedTreePath, kind: focusedTreeKind };
}

/** Test helper: seed an in-memory directory listing without hitting the tool server. */
export function seedFileTreeListingForTests(dir: string, listing: ParsedListing): void {
  listingCache.set(normalizeTreePath(dir), listing);
}

/** Test helper: whether clipboard has items. */
export function hasFileTreeClipboardForTests(): boolean {
  return Boolean(getFileTreeClipboard()?.paths.length);
}
