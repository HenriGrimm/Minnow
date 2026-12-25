import { openShellOverlay, shellOverlayClosed, isShellOverlayOpen, closeShellOverlay } from './shell-overlay-state';
import { createIssueChatActivity, createIssueAgentActivity } from './issues-chat-activity';
import { createIssueExpansionActivity } from './issues-background-activity';
import { formatIssueAge } from '../issues/age';
import { markPreviewOccluder, unmarkPreviewOccluder } from './preview-occlusion';
import { showToast } from './toast';
import '../styles/issues.css';

import { notifyAskQuestionDisplayContextChanged } from '../chat/ask-question-display';
import { canExpandIssueDraft } from '../chat/issues/expand-issue-guards';
import {
  rememberIssueMenuAnchor,
} from './issues-chat-run-target';
import { createAppIcon } from '../os/icons';
import { createIcon, iconHtml } from './icon';
import { createButton } from './components/button';
import {
  CREATE_AND_EXPAND_LABEL,
  CREATE_AND_EXPAND_TITLE,
  EXPAND_WITH_AI_LABEL,
  EXPAND_WITH_AI_TITLE,
  loadIssueExpandModel,
  paintIssueExpandModel,
} from './issues-expand-copy';
import { setButtonLabel } from './components/button';
import { bindIssueDropTarget } from './issue-drop-target';
import { setIssueDragData, endIssueDrag, getActiveIssueDragIds } from '../issues/issue-drag';
import { createIssueEditor, type IssueEditorHandle } from './issue-editor';
import { collectInlineRefs } from '../issues/markdown-inline';
import { taskProgress } from '../issues/markdown-blocks';
import {
  createIssueStatusChip,
  createIssueTypeChip,
  createIssuePriorityChip,
  resolveIssueStatusIcon,
  resolveIssuePriorityIcon,
} from '../issues/type-icons';
import { getForegroundAppId, getOsView } from '../os/instances';
import { isOsAppHash, isOsShellEnabled } from '../os/page-bridge';
import { navigateToDesktop } from '../os/router';
import {
  boardStatuses,
  isClosedStatus,
  sortedPriorities,
  sortedStatuses,
  sortedTypes,
} from '../issues/taxonomy';
import { subscribeIssuesTaxonomyChanges } from '../state/issues-taxonomy-events';
import { getIssuesTaxonomySync } from '../state/issues-taxonomy-store';
import { getIssuesGithubMode, subscribeIssuesGithubMode } from '../state/issues-github';
import { releaseGithubSyncedFieldWrites } from '../state/issues-github-notify';
import { createIssueGithubSyncBadge } from './issues-github-badge';
import { subscribeIssuesChanges } from '../state/issues-events';
import {
  acceptTriageIssue,
  addIssue,
  appendIssueLinks,
  addIssueProject,
  assignIssueToMe,
  collectIssues,
  collectIssueLabelSuggestions,
  declineTriageIssue,
  ensureIssueViews,
  findIssueById,
  isIssuesStoreLoaded,
  listIssueProjects,
  listIssueViews,
  quickCaptureIssue,
  updateIssue,
  type CollectIssuesOptions,
} from '../state/issues-store';
import { sessionState } from '../state/sessions';
import { getMainFolderLabel, getWorkspaceLabel, getWorkspacePath, subscribeWorkspace } from '../state/workspace';
import { fetchWorkspaceRepos, type WorkspaceRepo } from '../state/workspace-repos';
import { hasSeveralFolders } from '../state/workspace-folders';
import { relativeWorkspacePath, workspacePathsEqual } from '../lib/normalize-workspace-path';
import {
  createIssueWorkspaceLabel, issueFilterStillApplies, issueFolderFilters, issueWorkspaceTargets, issueWorkspaceSortLabel,
  repoDisplayLabel, repoIdPath, type IssueWorkspaceContext, type IssueWorkspaceFilter,
} from './issues-workspace-label';
import type {
  IssueCard,
  IssuePriority,
  IssueSavedView,
  IssueStatus,
  IssueType,
} from '../types';
import { isTypingTarget } from './a11y/typing-target';
import { appPrompt, isAppDialogOpen } from './app-dialog';
import { confirmAndDeleteIssues as confirmIssueDeletion } from './issues-delete';
import { registerCommandSource } from './command-registry';
import { deferUntilContextMenuClosed, isContextMenuOpen } from './context-menu';
import { buildNewForm, ensureIssuesChrome } from './issues-chrome';
import {
  captureTitleSeed,
  captureDescriptionSeed,
  capturePayloadToLinks,
  mergeCapturePayloads,
  type CapturePayload,
} from '../issues/capture-payload';
import {
  closeIssuesFileDrawer,
  initIssuesFileDrawer,
  isIssuesFileDrawerOpen,
  subscribeIssuesFileDrawer,
  toggleIssuesFileDrawer,
} from './issues-file-drawer';
import { buildIssuesCommands } from './issues-commands';
import {
  BUILTIN_VIEW_TRIAGE,
  BUILTIN_VIEW_AGENTS,
  BUILTIN_VIEW_MY_OPEN,
  LOCAL_ASSIGNEE_ID,
  SESSION_VIEW_ALL,
  isIssuesGroupBy,
  parseViewFilters,
} from '../issues/saved-views';
import {
  ISSUES_GROUP_BY_OPTIONS,
  buildGroupedIssueRows,
  sortIssuesInGroup,
  type IssuesGroupBy,
} from '../issues/grouping';
import { isUnreviewedTriageIssue } from '../issues/triage';
import {
  loadIssuesUiState,
  saveIssuesUiState,
  type IssuesPersistedUiState,
  type IssuesViewMode,
} from '../issues/ui-state';
import { ranksAfterReorder } from '../issues/rank';
import { subIssueRollup } from '../issues/hierarchy';
import {
  closeIssueDetail,
  getSelectedIssueId,
  isIssuesDetailEditing,
  openIssueDetail,
  refreshIssueDetailIfOpen,
  setIssueDetailNavigation,
  navigateIssueDetail,
} from './issues-detail';
import {
  createIssueExpandButton,
  isIssueDraftExpanding,
  startIssueExpandFromUi,
} from './issues-expand-controls';
import {
  closeIssuesLabelsSuggestionsMenu,
  createIssuesLabelsField,
  isIssuesLabelsFieldFocused,
} from './issues-labels-field';
import {
  createIssueLabelsDisplay,
  deferUntilIssueLabelPopoverClosed,
  isIssuesLabelPopoverFocused,
} from './issues-label-chip';
import {
  ariaSortValue,
  cycleIssuesListSort,
  DEFAULT_ISSUES_LIST_SORT,
  isIssuesSortKey,
  sortIssuesForList,
  type IssuesListSort,
  type IssuesSortKey,
} from './issues-list-sort';
import { stripMainColumnOverlayClasses } from './main-column-overlay';
import {
  closeIssuesContextMenu,
  openIssuesContextMenu,
  type IssuesContextMenuItem,
} from './issues-context-menu';
import {
  hasGithubSyncConflict,
  runIssuesGithubSyncAll,
  subscribeGithubSyncConflicts,
  syncIssuesGithubSyncAllButton,
} from './issues-github-section';
import {
  ensureNewIssueWorkspaceField,
  getNewIssueWorkspacePath,
  refreshNewIssueWorkspaceField,
} from './issues-new-workspace-field';
import {
  ensureNewIssuePropertyFields,
  syncNewIssuePropertyFields,
} from './issues-new-property-field';
import { renderIssuesProjectsScreen } from './issues-projects-screen';

const CHAT_AREA_ISSUES_CLASS = 'chat-area--issues';
const MAIN_COLUMN_ISSUES_CLASS = 'main-column--issues';
const ISSUES_EMBEDDED_CLASS = 'issues-page--embedded';
const EMBED_BACK_BTN_ID = 'btnIssuesEmbedBack';

/** Human labels for sort aria-label (avoid reading indicator glyphs from the button). */
const ISSUES_SORT_LABELS: Record<IssuesSortKey, string> = {
  id: 'ID',
  type: 'Type',
  title: 'Title',
  status: 'Status',
  priority: 'Priority',
  labels: 'Labels',
  workspace: 'Workspace',
  created: 'Created',
};

type IssuesUiFilters = {
  scope: 'current_workspace' | 'all';
  type: IssueType | 'all';
  status: IssueStatus | 'all';
  priority: IssuePriority | 'all';
  projectId: string | null;
  hideDone: boolean;
  search: string;
};

type IssuesScreen = 'issues' | 'projects';

// ── Filters ──────────────────────────────────────────────────────────────────

/** Board and menu status options from the live taxonomy catalog. */
function getBoardStatusOptions(): Array<{ id: IssueStatus; label: string }> {
  return boardStatuses(getIssuesTaxonomySync()).map((s) => ({ id: s.id, label: s.label }));
}

/** All statuses for bulk status change menus. */
function getAllStatusOptions(): Array<{ id: IssueStatus; label: string; iconClass: string }> {
  return sortedStatuses(getIssuesTaxonomySync()).map((s) => ({
    id: s.id,
    label: s.label,
    iconClass: resolveIssueStatusIcon(s.id, s),
  }));
}

/** Sync new-issue form options from taxonomy (preserves current value when possible). */
function syncIssuesFilterSelects(): void {
  syncNewIssuePropertyFields();
}

const DEFAULT_FILTERS: IssuesUiFilters = {
  scope: 'current_workspace',
  type: 'all',
  status: 'all',
  priority: 'all',
  projectId: 'all',
  hideDone: false,
  search: '',
};

let initialized = false;
let currentScreen: IssuesScreen = 'issues';
let viewMode: IssuesViewMode = 'list';
let filters: IssuesUiFilters = { ...DEFAULT_FILTERS };
const subWorkspaceByRoot = new Map<string, IssueWorkspaceFilter>();
let repoFilters = { workspacePath: '', repos: [] as WorkspaceRepo[] };
/** Active list-column sort (session-only). Rank wins inside a group when set. */
let listSort: IssuesListSort = { ...DEFAULT_ISSUES_LIST_SORT };
let groupBy: IssuesGroupBy = 'status';
/** Session-only; not a schema key. */
let activeViewId = SESSION_VIEW_ALL;
/** Restored from storage on the first open of the session. */
let uiStateRestored = false;
let issuesUnsub: (() => void) | null = null;
let workspaceUnsub: (() => void) | null = null;
let taxonomyUnsub: (() => void) | null = null;
let githubModeUnsub: (() => void) | null = null;
let githubConflictUnsub: (() => void) | null = null;
let pendingIssueId: string | undefined;
const selectedIssueIds = new Set<string>();
let lastSelectionAnchorId: string | undefined;
/** Keyboard cursor, distinct from peek (`getSelectedIssueId`) and multi-select. */
let focusedIssueId: string | undefined;
const collapsedGroups = new Set<string>();
let unregisterIssuesCommands: (() => void) | null = null;
let issuesKeyHandler: ((event: KeyboardEvent) => void) | null = null;
/** Where #issuesView lived before it was moved into the Code #chatArea embed. */
let issuesViewHome: { parent: HTMLElement; nextSibling: ChildNode | null } | null = null;
/** Chat to restore when closing the Code embed. */
let returnChatId: string | null = null;
let embedEscapeBound = false;

function getRoot(): HTMLElement | null {
  return document.getElementById('issuesView');
}

// ── Embed ────────────────────────────────────────────────────────────────────

/** True when Issues is hosted inside the Code app main column. */
export function isIssuesEmbeddedInCode(): boolean {
  const area = document.getElementById('chatArea');
  const root = getRoot();
  if (!area || !root) return false;
  return area.contains(root) && area.classList.contains(CHAT_AREA_ISSUES_CLASS);
}

/** Sidebar / Code entry should embed instead of launching the fullscreen Issues app. */
export function shouldEmbedIssuesFromCodeSidebar(): boolean {
  return isOsShellEnabled() && getOsView() === 'app' && getForegroundAppId() === 'code';
}

function getDefaultIssuesHome(): { parent: HTMLElement; nextSibling: ChildNode | null } | null {
  const parent = document.getElementById('osAppsLayer');
  if (!parent) return null;
  return { parent, nextSibling: null };
}

/** Remember the apps-layer slot so fullscreen Issues can reclaim the view. */
function rememberIssuesHome(root: HTMLElement): void {
  const area = document.getElementById('chatArea');
  if (area?.contains(root)) return;
  const parent = root.parentElement;
  if (!parent) return;
  issuesViewHome = { parent, nextSibling: root.nextSibling };
}

function removeEmbeddedBackButton(): void {
  document.getElementById(EMBED_BACK_BTN_ID)?.remove();
}

/** Inject a Back control into the Issues header while embedded in Code. */
function ensureEmbeddedBackButton(): void {
  if (document.getElementById(EMBED_BACK_BTN_ID)) return;
  const brand = document.querySelector('#issuesView .issues-header__brand');
  if (!brand) return;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = EMBED_BACK_BTN_ID;
  btn.className = 'icon-btn issues-embed-back';
  btn.setAttribute('aria-label', 'Back to chat');
  btn.title = 'Back to chat';
  btn.innerHTML =
    iconHtml('back');
  btn.addEventListener('click', () => {
    closeIssuesEmbeddedInCode();
  });
  brand.insertBefore(btn, brand.firstChild);
}

function onEmbedEscape(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !isIssuesEmbeddedInCode()) return;
  if (document.getElementById('issuesDetailHost')) return;
  event.preventDefault();
  closeIssuesEmbeddedInCode();
}

function bindEmbedEscape(): void {
  if (embedEscapeBound) return;
  embedEscapeBound = true;
  window.addEventListener('keydown', onEmbedEscape);
}

function unbindEmbedEscape(): void {
  if (!embedEscapeBound) return;
  embedEscapeBound = false;
  window.removeEventListener('keydown', onEmbedEscape);
}

/** Move #issuesView back to the OS apps layer (or its remembered home). */
export function restoreIssuesViewIfMounted(): void {
  const root = getRoot();
  if (!root) {
    issuesViewHome = null;
    return;
  }

  const appsLayer = document.getElementById('osAppsLayer');
  if (appsLayer?.contains(root) && !document.getElementById('chatArea')?.contains(root)) {
    root.classList.remove(ISSUES_EMBEDDED_CLASS);
    removeEmbeddedBackButton();
    issuesViewHome = null;
    return;
  }

  const home = issuesViewHome ?? getDefaultIssuesHome();
  if (!home) return;

  const { parent, nextSibling } = home;
  if (nextSibling && nextSibling.parentNode === parent) {
    parent.insertBefore(root, nextSibling);
  } else {
    parent.appendChild(root);
  }
  root.classList.remove(ISSUES_EMBEDDED_CLASS);
  removeEmbeddedBackButton();
  issuesViewHome = null;
}

/** Restore Issues out of #chatArea before the transcript repaints. */
export function teardownIssuesEmbedBeforeChatPaint(): boolean {
  const area = document.getElementById('chatArea');
  const root = getRoot();
  const inChat = Boolean(area && root && area.contains(root));
  const hadEmbed = isIssuesEmbeddedInCode() || inChat || Boolean(issuesViewHome);

  if (inChat) {
    restoreIssuesViewIfMounted();
  } else {
    issuesViewHome = null;
    root?.classList.remove(ISSUES_EMBEDDED_CLASS);
    removeEmbeddedBackButton();
  }

  stripMainColumnOverlayClasses();
  returnChatId = null;
  unbindEmbedEscape();
  return hadEmbed;
}

async function closeCompetingMainColumnViews(): Promise<void> {
  const { closeOtherCodeStageViews } = await import('./main-column-overlay');
  await closeOtherCodeStageViews('issues');
}

/** Mount Issues inside the Code app #chatArea (does not change the OS foreground app). */
export async function openIssuesEmbeddedInCode(options?: { issueId?: string }): Promise<void> {
  const root = getRoot();
  const area = document.getElementById('chatArea');
  if (!root || !area) return;

  if (isIssuesEmbeddedInCode()) {
    await openIssues({ issueId: options?.issueId, embedded: true });
    return;
  }

  await closeCompetingMainColumnViews();

  returnChatId = sessionState?.activeId ?? null;

  rememberIssuesHome(root);
  area.replaceChildren();
  area.appendChild(root);
  stripMainColumnOverlayClasses();
  area.classList.add(CHAT_AREA_ISSUES_CLASS);
  document.getElementById('mainColumn')?.classList.add(MAIN_COLUMN_ISSUES_CLASS);
  root.classList.add(ISSUES_EMBEDDED_CLASS);
  root.inert = false;

  bindEmbedEscape();
  await openIssues({ issueId: options?.issueId, embedded: true });
  ensureEmbeddedBackButton();
  notifyAskQuestionDisplayContextChanged();
}

/** Tear down the Code embed and optionally restore the prior chat. */
export function closeIssuesEmbeddedInCode(options?: { restoreChat?: boolean }): void {
  if (!isIssuesEmbeddedInCode() && !issuesViewHome) return;

  const savedReturnChatId = returnChatId;
  const root = getRoot();
  root?.classList.remove('is-open');
  pendingIssueId = undefined;
  closeIssueDetail();
  clearIssueSelection();
  unbindIssuesCommands();
  setNewFormOpen(false);

  teardownIssuesEmbedBeforeChatPaint();

  if (options?.restoreChat === false) {
    notifyAskQuestionDisplayContextChanged();
    return;
  }

  const targetId =
    savedReturnChatId && sessionState?.chats.some((c) => c.id === savedReturnChatId)
      ? savedReturnChatId
      : sessionState?.activeId;
  const chat = targetId ? sessionState?.chats.find((c) => c.id === targetId) : undefined;
  const area = document.getElementById('chatArea');
  if (chat) {
    void import('./messages').then((m) => m.renderChatFromHistory(chat));
  } else if (area) {
    area.replaceChildren();
  }
  notifyAskQuestionDisplayContextChanged();
}

/** Toggle Issues embed from the Code sidebar footer button. */
export function toggleIssuesFromSidebar(): void {
  if (isIssuesEmbeddedInCode()) {
    closeIssuesEmbeddedInCode();
    return;
  }
  void openIssuesEmbeddedInCode();
}

// ── Collect ──────────────────────────────────────────────────────────────────

function getMount(): HTMLElement | null {
  return document.getElementById('issuesPanelMount');
}

function mountHeaderIcon(): void {
  const slot = document.getElementById('issuesPageIcon');
  if (!slot || slot.childElementCount > 0) return;
  slot.appendChild(createAppIcon('issues'));
}

function collectOptions(): CollectIssuesOptions {
  const view = activeView();
  const viewFilters = parseViewFilters(view?.filters);
  const { type, status, priority } = filters;
  const options: CollectIssuesOptions = {
    ...issueWorkspaceOptions(),
    type: type === 'all' ? 'all' : (type as IssueType),
    status: status === 'all' ? 'all' : (status as IssueStatus),
    priority: priority === 'all' ? 'all' : (priority as IssuePriority),
    hideDone: filters.hideDone,
    search: filters.search,
  };
  if (viewFilters.unreviewed) options.unreviewed = true;
  if (viewFilters.hasAgent) options.hasAgent = true;
  if (viewFilters.mine) options.mine = true;
  const projectId = filters.projectId;
  if (projectId && projectId !== 'all') options.projectId = projectId;
  else if (projectId === null) options.projectId = null;
  if (viewFilters.assigneeId !== undefined) options.assigneeId = viewFilters.assigneeId;
  return options;
}

function issueWorkspaceOptions(): CollectIssuesOptions {
  const workspacePath = getWorkspacePath();
  const filter = subWorkspaceByRoot.get(workspacePath);
  return {
    scope: filters.scope,
    workspacePath,
    includeSubWorkspaces: true,
    ...(filter ? {
      subWorkspace: { path: filter.path, exact: filter.exact, folder: filter.folder, repoWorkspacePath: repoFilters.workspacePath, repos: repoFilters.repos },
    } : {}),
  };
}

function setSubWorkspaceFilter(filter?: IssueWorkspaceFilter, scope = filters.scope): void {
  const root = getWorkspacePath();
  if (filter) subWorkspaceByRoot.set(root, filter);
  else subWorkspaceByRoot.delete(root);
  setControlValue('issuesScope', scope);
  onFiltersChanged();
}

function subWorkspaceFilterPaths(): string[] {
  const root = getWorkspacePath();
  if (!root) return [];
  const paths = new Set<string>();
  const add = (relative: string) => {
    if (relative === '.') return;
    const parts = relative.split('/');
    // `@api` itself is in the menu as a folder.
    for (let count = parts[0].startsWith('@') ? 2 : 1; count <= parts.length; count += 1) paths.add(parts.slice(0, count).join('/'));
  };
  if (repoFilters.workspacePath === root) {
    for (const repo of repoFilters.repos) add(repo.id);
  }
  for (const issue of collectIssues({ workspacePath: root, includeSubWorkspaces: true, hideDone: false })) {
    const relative = relativeWorkspacePath(root, issue.workspacePath);
    if (relative && relative !== '.') add(relative);
  }
  return [...paths].sort((a, b) => a.localeCompare(b));
}

async function refreshSubWorkspaceRepos(): Promise<void> {
  const workspacePath = getWorkspacePath();
  if (!workspacePath) return;
  const repos = await fetchWorkspaceRepos({ workspacePath });
  if (getWorkspacePath() !== workspacePath) return;
  if (repoFilters.workspacePath === workspacePath && repoFilters.repos === repos) return;
  repoFilters = { workspacePath, repos };
  if (isIssuesPageOpen()) renderIssuesPanel();
}

function subWorkspaceMenuItems(paths = subWorkspaceFilterPaths()): IssuesContextMenuItem[] {
  const root = getWorkspacePath();
  const selected = subWorkspaceByRoot.get(root);
  const folders = issueFolderFilters();
  return [
    {
      id: 'all-workspaces', label: 'All workspaces', checked: !selected && filters.scope === 'all',
      onSelect: () => setSubWorkspaceFilter(undefined, 'all'),
    },
    {
      id: 'all-sub-workspaces', label: folders.length ? 'All folders' : 'Whole workspace', checked: !selected && filters.scope === 'current_workspace',
      onSelect: () => setSubWorkspaceFilter(undefined, 'current_workspace'),
    },
    ...folders.map((folder) => ({
      id: `folder:${folder.path}`,
      label: folder.label,
      checked: Boolean(selected && workspacePathsEqual(folder.path, selected.path)),
      onSelect: () => setSubWorkspaceFilter(folder, 'current_workspace'),
    })),
    ...paths.map((id) => {
      const path = repoIdPath(root, id);
      const label = repoDisplayLabel(id);
      return {
        id: `sub-workspace:${id}`,
        label,
        checked: Boolean(selected && workspacePathsEqual(path, selected.path)),
        onSelect: () => setSubWorkspaceFilter({ path, label }, 'current_workspace'),
      };
    }),
  ];
}

function syncSubWorkspaceControl(): void {
  const button = document.querySelector<HTMLButtonElement>('#btnIssuesSubWorkspace');
  if (!button) return;
  const selected = subWorkspaceByRoot.get(getWorkspacePath());
  const several = hasSeveralFolders();
  button.hidden = currentScreen !== 'issues' || (!selected && !several && !subWorkspaceFilterPaths().length);
  const label = selected?.label ?? (filters.scope === 'all' ? 'All workspaces' : several ? 'All folders' : 'Whole workspace');
  button.title = label;
  button.setAttribute('aria-label', `Filter by ${several ? 'folder' : 'sub-workspace'}, ${label}`);
  setButtonLabel(button, label);
}

function asElement(value: EventTarget | null): Element | null {
  if (!value || typeof value !== 'object') return null;
  return typeof (value as { closest?: unknown }).closest === 'function'
    ? (value as Element)
    : null;
}

function controlValue(id: string): string {
  const node = document.getElementById(id);
  if (!node || !('value' in node)) return '';
  const value = (node as { value: unknown }).value;
  return typeof value === 'string' ? value : '';
}

function setControlValue(id: string, value: string): void {
  const node = document.getElementById(id);
  if (node && 'value' in node) (node as { value: string }).value = value;
}

function activeView(): IssueSavedView | undefined {
  if (activeViewId === SESSION_VIEW_ALL) return undefined;
  return listIssueViews().find((view) => view.id === activeViewId);
}

function visibleIssueOrder(): IssueCard[] {
  if (viewMode === 'board') {
    const issues = collectIssues(collectOptions());
    const taxonomy = getIssuesTaxonomySync();
    const columns = filters.hideDone
      ? getBoardStatusOptions().filter((col) => !isClosedStatus(taxonomy, col.id))
      : getBoardStatusOptions();
    return buildBoardOrderedIssues(sortColumnIssues(issues), columns);
  }
  const grouped = currentGroupedRows();
  const ordered: IssueCard[] = [];
  for (const group of grouped) {
    if (collapsedGroups.has(group.id)) continue;
    for (const row of group.rows) {
      ordered.push(row.issue);
      ordered.push(...row.children);
    }
  }
  return ordered;
}

function showsIssueWorkspaceColumn(): boolean {
  return filters.scope === 'all' || hasSeveralFolders() ||
    (repoFilters.workspacePath === getWorkspacePath() && repoFilters.repos.length > 1);
}

function activeIssuesListSort(): IssuesListSort {
  return listSort.key === 'workspace' && !showsIssueWorkspaceColumn() ? DEFAULT_ISSUES_LIST_SORT : listSort;
}

function sortColumnIssues(issues: IssueCard[]): IssueCard[] {
  const taxonomy = getIssuesTaxonomySync();
  const sort = activeIssuesListSort();
  const byStatus = new Map<string, IssueCard[]>();
  for (const issue of issues) {
    const bucket = byStatus.get(issue.status) ?? [];
    bucket.push(issue);
    byStatus.set(issue.status, bucket);
  }
  const out: IssueCard[] = [];
  for (const bucket of byStatus.values()) {
    out.push(...sortIssuesInGroup(bucket, sort, taxonomy, workspaceSortLabel));
  }
  return out;
}

function currentGroupedRows() {
  const issues = collectIssues(collectOptions());
  return buildGroupedIssueRows(issues, groupBy, activeIssuesListSort(), {
    taxonomy: getIssuesTaxonomySync(),
    projects: listIssueProjects({ includeArchived: true }),
    workspaceLabel: workspaceSortLabel,
    allIssues: collectIssues({
      scope: filters.scope,
      workspacePath: getWorkspacePath(),
      includeSubWorkspaces: true,
      hideDone: false,
    }),
  });
}

// ── Selection ────────────────────────────────────────────────────────────────

/** Build a type badge for list rows. */
function createTypeChip(type: IssueType): HTMLElement {
  const taxonomy = getIssuesTaxonomySync();
  const item = taxonomy.types.find((t) => t.id === type);
  return createIssueTypeChip(type, item);
}

/** Build a status pill for list rows. */
function createStatusChip(status: IssueStatus): HTMLElement {
  const taxonomy = getIssuesTaxonomySync();
  const item = taxonomy.statuses.find((s) => s.id === status);
  return createIssueStatusChip(status, item);
}

/** Build the shared priority chip for rows and board cards. */
function createPriorityChip(priority: IssuePriority): HTMLElement {
  const taxonomy = getIssuesTaxonomySync();
  const item = taxonomy.priorities.find((p) => p.id === priority);
  return createIssuePriorityChip(priority, item);
}

function syncListHeadVisibility(): void {
  const head = document.getElementById('issuesListHead');
  if (!head) return;
  head.hidden = viewMode !== 'list';
  const showWorkspace = showsIssueWorkspaceColumn();
  head.closest('.issues-shell')?.classList.toggle('is-workspace-column-hidden', !showWorkspace);
  const workspaceHead = head.querySelector<HTMLButtonElement>('.issues-list-head__workspace');
  if (workspaceHead) workspaceHead.hidden = !showWorkspace;
}

/** Reflect active sort in button labels and the visual indicator. */
function syncListHeadSortUi(): void {
  const head = document.getElementById('issuesListHead');
  if (!head) return;
  const sort = activeIssuesListSort();
  head.querySelectorAll<HTMLButtonElement>('.issues-list-head__sort[data-sort-key]').forEach((btn) => {
    const key = btn.dataset.sortKey;
    if (!key || !isIssuesSortKey(key)) return;
    const aria = ariaSortValue(sort, key);
    btn.classList.toggle('is-active', aria !== 'none');
    btn.dataset.sortDirection = aria;
    const dirLabel =
      aria === 'ascending' ? 'ascending' : aria === 'descending' ? 'descending' : 'unsorted';
    btn.setAttribute('aria-label', `Sort by ${ISSUES_SORT_LABELS[key]}, ${dirLabel}`);
  });
}

/** Apply filters, then list-column sort (list view only). */
function collectVisibleIssues(): IssueCard[] {
  const issues = collectIssues(collectOptions());
  if (viewMode !== 'list') return issues;
  return sortIssuesForList(issues, activeIssuesListSort(), getIssuesTaxonomySync(), workspaceSortLabel);
}

/** Drop selection entries that are no longer visible under current filters. */
function pruneIssueSelection(visibleIds: Set<string>): void {
  for (const id of selectedIssueIds) {
    if (!visibleIds.has(id)) selectedIssueIds.delete(id);
  }
}

function syncSelectionBar(_visibleCount: number): void {
  const bar = document.getElementById('issuesSelectionBar');
  const countEl = document.getElementById('issuesSelectionCount');
  const selectedCount = selectedIssueIds.size;
  if (bar) bar.hidden = selectedCount === 0;
  if (countEl) {
    countEl.textContent =
      selectedCount === 1 ? '1 issue selected' : `${selectedCount} issues selected`;
  }
}

function setIssueChecked(issueId: string, checked: boolean): void {
  if (checked) selectedIssueIds.add(issueId);
  else selectedIssueIds.delete(issueId);
}

function clearIssueSelection(): void {
  selectedIssueIds.clear();
  lastSelectionAnchorId = undefined;
}

type IssueSelectionInput = {
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  /** When set (context menu), use this checked state instead of toggling. */
  checked?: boolean;
};

/** Apply multiselect from modifier-click or context menu on a row/card. */
function handleIssueSelection(
  issue: IssueCard,
  orderedIssues: IssueCard[],
  index: number,
  input: IssueSelectionInput,
): void {
  const modifier = input.ctrlKey || input.metaKey;
  const explicitChecked = input.checked;

  if (
    input.shiftKey &&
    lastSelectionAnchorId &&
    lastSelectionAnchorId !== issue.id
  ) {
    const anchorIndex = orderedIssues.findIndex((row) => row.id === lastSelectionAnchorId);
    if (anchorIndex >= 0) {
      const checked = explicitChecked ?? true;
      const start = Math.min(anchorIndex, index);
      const end = Math.max(anchorIndex, index);
      for (let i = start; i <= end; i += 1) {
        setIssueChecked(orderedIssues[i].id, checked);
      }
      return;
    }
  }

  if (modifier || explicitChecked !== undefined || input.shiftKey) {
    if (explicitChecked !== undefined) {
      setIssueChecked(issue.id, explicitChecked);
    } else if (modifier) {
      setIssueChecked(issue.id, !selectedIssueIds.has(issue.id));
    } else {
      setIssueChecked(issue.id, true);
    }
    lastSelectionAnchorId = issue.id;
  }
}

function isIssueMultiSelectClick(event: MouseEvent): boolean {
  return event.shiftKey || event.ctrlKey || event.metaKey;
}

/** Board visual order: left-to-right columns, top-to-bottom within each column. */
function buildBoardOrderedIssues(
  issues: IssueCard[],
  columns: Array<{ id: IssueStatus; label: string }>,
): IssueCard[] {
  const ordered: IssueCard[] = [];
  for (const col of columns) {
    for (const issue of issues.filter((row) => row.status === col.id)) {
      ordered.push(issue);
    }
  }
  return ordered;
}

function onIssueItemClick(
  event: MouseEvent,
  issue: IssueCard,
  orderedIssues: IssueCard[],
  index: number,
): void {
  const target = asElement(event.target);
  if (target?.closest('button')) return;
  if (!isIssueMultiSelectClick(event)) {
    focusedIssueId = issue.id;
    navigateToIssueDetail(issue.id);
    return;
  }
  event.preventDefault();
  focusedIssueId = issue.id;
  handleIssueSelection(issue, orderedIssues, index, {
    shiftKey: event.shiftKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
  });
  renderIssuesPanel();
}

/** Issue ids targeted by a row/card action (selection group or single row). */
function resolveIssueActionTargetIds(issueId: string): string[] {
  if (selectedIssueIds.has(issueId) && selectedIssueIds.size > 1) {
    return [...selectedIssueIds];
  }
  return [issueId];
}

// ── Menus ────────────────────────────────────────────────────────────────────

/** Share the complete row menu with compact issue surfaces, loading actions on demand. */
export async function buildIssueRowMenuItems(
  issue: IssueCard,
  targetIds: string[],
  options?: { view: () => void; edit: () => void },
): Promise<IssuesContextMenuItem[]> {
  const menu = await import('./issues-row-menu');
  const items = menu.buildIssueRowMenuItems(issue, targetIds, {
    checked: selectedIssueIds.has(issue.id),
    open: () => navigateToIssueDetail(issue.id),
    toggleSelection: () => { setIssueChecked(issue.id, !selectedIssueIds.has(issue.id)); renderIssuesPanel(); },
    statusOptions: getAllStatusOptions,
    render: renderIssuesPanel, delete: () => confirmAndDeleteIssues(targetIds),
  }, options);
  items.unshift(newIssueMenuItem());
  return items;
}

/** Open the row/card context menu at viewport coordinates. */
async function openIssueRowMenu(
  issue: IssueCard,
  clientX: number,
  clientY: number,
  restoreFocus: HTMLElement,
): Promise<void> {
  rememberIssueMenuAnchor(clientX, clientY, restoreFocus);
  // Rows survive no-op renders, so the captured card can predate the latest edit.
  issue = findIssueById(issue.id) ?? issue;
  const targetIds = resolveIssueActionTargetIds(issue.id);
  openIssuesContextMenu({
    clientX,
    clientY,
    restoreFocus,
    items: await buildIssueRowMenuItems(issue, targetIds),
  });
}

function bindIssueRowContextMenu(
  row: HTMLElement,
  issue: IssueCard,
): void {
  row.addEventListener('contextmenu', (event) => {
    const target = event.target as Element | null;
    if (
      target?.closest(
        '.issues-label-chip, .issues-labels-field__more, .issues-labels-field__add, .issues-labels-popover',
      )
    ) {
      return;
    }
    event.preventDefault();
    openIssueRowMenu(issue, event.clientX, event.clientY, row);
  });
  row.addEventListener('keydown', (event) => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      const rect = row.getBoundingClientRect();
      openIssueRowMenu(issue, rect.left + 8, rect.bottom + 4, row);
    }
  });
}

async function confirmAndDeleteIssues(issueIds: string[]): Promise<void> {
  const ids = [...new Set(issueIds.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0) return;
  const { deletedIds } = await confirmIssueDeletion(ids);
  if (deletedIds.length === 0) return;
  const openId = getSelectedIssueId();
  for (const id of deletedIds) selectedIssueIds.delete(id);
  if (openId && deletedIds.includes(openId)) {
    closeIssueDetail();
    setIssuesRouteHash('#/app/issues');
  }
  renderIssuesPanel();
}

/** Delete one issue from list/detail actions. */
export async function deleteIssueFromUi(issueId: string): Promise<void> {
  await confirmAndDeleteIssues([issueId]);
}

function menuItemsFromPairs(
  pairs: Array<{ id: string; label: string; swatch?: string; iconClass?: string }>,
  onPick: (id: string) => void,
): IssuesContextMenuItem[] {
  return pairs.map((pair) => ({
    id: pair.id,
    label: pair.label,
    iconClass: pair.iconClass,
    onSelect: () => onPick(pair.id),
  }));
}

function openPropertyMenu(
  anchor: Element,
  label: string,
  items: IssuesContextMenuItem[],
): void {
  const restore =
    'focus' in anchor && typeof (anchor as { focus?: unknown }).focus === 'function'
      ? (anchor as unknown as HTMLElement)
      : undefined;
  openIssuesContextMenu({
    anchor: restore,
    restoreFocus: restore,
    label,
    items,
  });
}

function applyPatchToTargets(issueId: string, patch: Parameters<typeof updateIssue>[1]): void {
  for (const id of resolveIssueActionTargetIds(issueId)) {
    try {
      updateIssue(id, patch);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not update issue';
      void import('./toast').then((m) => m.showToast(message, 'error'));
    }
  }
  renderIssuesPanel();
}

function openStatusMenu(anchor: Element, issue: IssueCard): void {
  openPropertyMenu(
    anchor,
    'Status',
    menuItemsFromPairs(getAllStatusOptions(), (id) =>
      applyPatchToTargets(issue.id, { status: id }),
    ),
  );
}

function openPriorityMenu(anchor: Element, issue: IssueCard): void {
  openPropertyMenu(
    anchor,
    'Priority',
    menuItemsFromPairs(
      sortedPriorities(getIssuesTaxonomySync()).map((p) => ({
        id: p.id, label: p.label, iconClass: resolveIssuePriorityIcon(p.id, p),
      })),
      (id) => applyPatchToTargets(issue.id, { priority: id }),
    ),
  );
}

function openAssigneeMenu(anchor: Element, issue: IssueCard): void {
  openPropertyMenu(anchor, 'Assignee', [
    {
      id: 'me',
      label: 'Me',
      onSelect: () => {
        for (const id of resolveIssueActionTargetIds(issue.id)) assignIssueToMe(id);
        renderIssuesPanel();
      },
    },
    {
      id: 'unassign',
      label: 'Unassigned',
      onSelect: () => applyPatchToTargets(issue.id, { assignee: null }),
    },
  ]);
}

function openProjectMenu(anchor: Element, issue: IssueCard): void {
  const projects = listIssueProjects();
  const items: IssuesContextMenuItem[] = [
    {
      id: 'none',
      label: 'No project',
      onSelect: () => applyPatchToTargets(issue.id, { projectId: null }),
    },
    ...projects.map((project) => ({
      id: project.id,
      label: project.name,
      onSelect: () => applyPatchToTargets(issue.id, { projectId: project.id }),
    })),
    {
      id: 'new',
      label: 'New project…',
      separatorBefore: true,
      onSelect: () => void promptNewProject(issue.id),
    },
  ];
  openPropertyMenu(anchor, 'Project', items);
}

function openLabelsMenu(anchor: Element, issue: IssueCard): void {
  const suggestions = collectIssueLabelSuggestions(issue.id);
  const items: IssuesContextMenuItem[] = suggestions.map((label) => ({
    id: `label-${label}`,
    label,
    onSelect: () => {
      const has = issue.labels.some((entry) => entry.toLowerCase() === label.toLowerCase());
      const next = has
        ? issue.labels.filter((entry) => entry.toLowerCase() !== label.toLowerCase())
        : [...issue.labels, label];
      applyPatchToTargets(issue.id, { labels: next });
    },
  }));
  if (items.length === 0) {
    items.push({
      id: 'empty',
      label: 'No workspace labels yet — edit the labels cell',
      disabled: true,
    });
  }
  openPropertyMenu(anchor, 'Labels', items);
}

async function promptNewProject(issueId?: string): Promise<void> {
  const name = await appPrompt('Project name', '', { title: 'New project' });
  if (!name?.trim()) return;
  const project = addIssueProject(name.trim());
  if (issueId) applyPatchToTargets(issueId, { projectId: project.id });
  else renderIssuesPanel();
}

function bindCellMenu(cell: HTMLElement, open: (anchor: Element) => void): void {
  cell.tabIndex = 0;
  cell.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    open(cell);
  });
  cell.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    open(cell);
  });
}

// ── Rows ─────────────────────────────────────────────────────────────────────

function assigneeLabel(issue: IssueCard): string {
  if (!issue.assignee) return '—';
  if (issue.assignee.id === LOCAL_ASSIGNEE_ID) return issue.assignee.label?.trim() || 'Me';
  return issue.assignee.label?.trim() || issue.assignee.id;
}

function agentLabel(issue: IssueCard): string {
  if (!issue.agent) return '';
  if (issue.agent.phase === 'queued') return 'Queued';
  return issue.agent.phase.replace(/_/g, ' ');
}

function linkCounts(issue: IssueCard): string {
  const attachments = issue.attachments?.length ?? 0;
  const links =
    (issue.gitLinks?.length ?? 0) + (issue.codeRefs?.length ?? 0) + (issue.issueRefs?.length ?? 0);
  return `${attachments}/${links}`;
}

function paintRowState(row: HTMLElement, issue: IssueCard): void {
  const isMultiSelected = selectedIssueIds.has(issue.id);
  const isOpen = getSelectedIssueId() === issue.id;
  row.classList.toggle('is-checked', isMultiSelected);
  row.classList.toggle('is-selected', isOpen);
  if (isOpen) row.setAttribute('aria-current', 'true');
  else row.removeAttribute('aria-current');
  if (isMultiSelected) row.setAttribute('aria-description', 'Selected for bulk actions');
  else row.removeAttribute('aria-description');
}

function issueWorkspaceContext(): IssueWorkspaceContext {
  const workspacePath = getWorkspacePath();
  return {
    workspacePath,
    workspaceLabel: getMainFolderLabel(),
    repos: repoFilters.workspacePath === workspacePath ? repoFilters.repos : [],
    qualifyLabels: filters.scope === 'all',
  };
}

function workspaceSortLabel(issue: IssueCard): string {
  return issueWorkspaceSortLabel(issue, issueWorkspaceContext());
}

function buildIssueWorkspaceLabel(issue: IssueCard, className: string): HTMLElement {
  const selected = subWorkspaceByRoot.get(getWorkspacePath());
  return createIssueWorkspaceLabel(issueWorkspaceTargets(issue, issueWorkspaceContext()), className, selected, (filter) => {
    setSubWorkspaceFilter(filter);
    document.getElementById('btnIssuesSubWorkspace')?.focus();
  });
}

function buildIssueRow(
  issue: IssueCard,
  orderedIssues: IssueCard[],
  index: number,
  options?: { depth?: 0 | 1; lastChild?: boolean; rollup?: { done: number; total: number } | null },
): HTMLElement {
  const row = document.createElement('div');
  row.className = 'issues-row';
  row.setAttribute('role', 'listitem');
  row.dataset.issueId = issue.id;
  if (options?.depth === 1) {
    row.classList.add('is-child');
    row.classList.toggle('is-last-child', options.lastChild === true);
  }
  paintRowState(row, issue);

  const id = document.createElement('span');
  id.className = 'issues-row__id';
  id.textContent = issue.id;

  const type = createTypeChip(issue.type);

  const title = document.createElement('span');
  title.className = 'issues-row__title';
  title.textContent = issue.title;
  title.title = issue.title;
  title.prepend(createIssueExpansionActivity(issue.id, issue.workspacePath));

  // Comments are the only way an agent reports back in prose; without a mark on
  // the row there is nothing to tell the user a reply is waiting inside.
  const commentCount = issue.comments?.length ?? 0;
  if (commentCount > 0) {
    const badge = document.createElement('span');
    badge.className = 'issues-row__comments';
    badge.textContent = String(commentCount);
    badge.title = commentCount === 1 ? '1 comment' : `${commentCount} comments`;
    if (issue.comments?.some((comment) => comment.authorKind === 'agent')) {
      badge.classList.add('is-agent');
    }
    title.appendChild(document.createTextNode(' '));
    title.appendChild(badge);
  }

  const githubBadge = createIssueGithubSyncBadge(
    issue, getIssuesGithubMode() === 'mirror', hasGithubSyncConflict(issue.id),
  );
  if (githubBadge) {
    title.prepend(githubBadge, document.createTextNode(' '));
  }
  row.classList.toggle('has-github-conflict', hasGithubSyncConflict(issue.id));

  const status = createStatusChip(issue.status);
  status.className = `${status.className} issues-row__status`;
  bindCellMenu(status, (anchor) => openStatusMenu(anchor, issue));

  const priority = createPriorityChip(issue.priority);
  priority.className = `${priority.className} issues-row__priority`;
  bindCellMenu(priority, (anchor) => openPriorityMenu(anchor, issue));

  const assignee = document.createElement('button');
  assignee.type = 'button';
  assignee.className = 'issues-row__assignee';
  assignee.textContent = assigneeLabel(issue);
  bindCellMenu(assignee, (anchor) => openAssigneeMenu(anchor, issue));

  const project = document.createElement('button');
  project.type = 'button';
  project.className = 'issues-row__project';
  const projectName = issue.projectId
    ? (listIssueProjects({ includeArchived: true }).find((row) => row.id === issue.projectId)?.name
      ?? issue.projectId)
    : '—';
  project.textContent = projectName;
  bindCellMenu(project, (anchor) => openProjectMenu(anchor, issue));

  const agent = document.createElement('span');
  agent.className = 'issues-row__agent';
  const agentText = agentLabel(issue);
  if (agentText) {
    agent.textContent = issue.agent?.step ?? agentText;
    agent.title = issue.agent?.error ?? agentText;
    const phase = issue.agent?.phase;
    if (phase === 'running') agent.classList.add('is-running');
    else if (phase === 'awaiting_input') agent.classList.add('is-waiting');
    else if (phase === 'failed') agent.classList.add('is-failed');
    else if (phase === 'review') agent.classList.add('is-review');
    else agent.classList.add('is-queued');

    if (phase === 'awaiting_input' || phase === 'failed') {
      agent.setAttribute('role', 'button');
      agent.tabIndex = 0;
      agent.addEventListener('click', (event) => {
        event.stopPropagation();
        void openIssueAgentChat(issue.id);
      });
    }
  } else {
    agent.appendChild(createIssueAgentActivity(issue));
  }
  if (issue.agent) agent.replaceChildren(createIssueAgentActivity(issue));
  row.classList.toggle('is-agent-waiting', issue.agent?.phase === 'awaiting_input');

  const rollup = document.createElement('span');
  rollup.className = 'issues-row__rollup';
  const tasks = taskProgress(issue.description);
  if (options?.rollup && options.rollup.total > 0) {
    rollup.textContent = `${options.rollup.done}/${options.rollup.total}`;
    rollup.title = 'Sub-issues done / total';
  } else if (tasks.total > 0) {
    rollup.textContent = `${tasks.done}/${tasks.total}`;
    rollup.classList.add('is-tasks');
    rollup.title = 'Checklist items done / total';
  } else {
    rollup.textContent = '—';
  }

  const counts = document.createElement('span');
  counts.className = 'issues-row__counts';
  counts.textContent = linkCounts(issue);
  counts.title = 'Attachments / links';

  const labels = createIssuesLabelsField({
    issueId: issue.id,
    labels: issue.labels,
    severity: issue.severity,
    variant: 'row',
    onChange: (nextLabels) => {
      updateIssue(issue.id, { labels: nextLabels });
    },
    onBlur: () => refreshIssueDetailIfOpen(),
  });

  const workspace = buildIssueWorkspaceLabel(issue, 'issues-row__workspace');
  const created = document.createElement('time');
  created.className = 'issues-row__created';
  created.textContent = formatIssueAge(issue.createdAt);
  if (Number.isFinite(issue.createdAt)) {
    created.dateTime = new Date(issue.createdAt).toISOString();
    created.title = `Created ${new Date(issue.createdAt).toLocaleString()}`;
  }

  // Match the list grid: labels sit after title; status sits with the trailing metadata.
  row.append(
    id,
    priority,
    type,
    title,
    labels,
    assignee,
    project,
    agent,
    rollup,
    counts,
    status,
    workspace,
    created,
  );
  row.addEventListener('click', (event) => {
    const target = asElement(event.target);
    if (target?.closest('button') || target?.closest('.issues-labels-field')) return;
    onIssueItemClick(event, issue, orderedIssues, index);
  });
  row.tabIndex = focusedIssueId === issue.id ? 0 : -1;
  row.addEventListener('keydown', (event) => {
    if (event.target === row && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      navigateToIssueDetail(issue.id);
    }
  });
  bindIssueRowContextMenu(row, issue);
  row.draggable = true;
  row.addEventListener('dragstart', (event) => {
    const ids =
      selectedIssueIds.has(issue.id) && selectedIssueIds.size > 1
        ? [...selectedIssueIds]
        : [issue.id];
    setIssueDragData(event.dataTransfer, ids);
    event.stopPropagation();
  });
  row.addEventListener('dragend', () => {
    endIssueDrag();
  });
  bindIssueDropTarget(row, issue.id, () => {
    renderIssuesPanel();
    void import('./issues-detail').then((m) => m.refreshIssueDetailIfOpen());
  });
  return row;
}

function renderList(mount: HTMLElement, _issues: IssueCard[]): void {
  const grouped = currentGroupedRows();
  const ordered = visibleIssueOrder();
  const list = document.createElement('div');
  list.className = 'issues-list';
  list.dataset.viewEntry = '.issues-row[tabindex="0"]';

  for (const group of grouped) {
    const section = document.createElement('section');
    section.className = 'issues-group';
    section.dataset.groupId = group.id;

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'issues-group__head';
    head.setAttribute('aria-expanded', collapsedGroups.has(group.id) ? 'false' : 'true');
    if (groupBy === 'status' && group.rows[0]) {
      const icon = createStatusChip(group.rows[0].issue.status);
      icon.classList.add('issues-group__status');
      icon.setAttribute('aria-hidden', 'true');
      head.append(icon);
    }
    const label = document.createElement('span');
    label.className = 'issues-group__label';
    label.textContent = group.label;
    const count = document.createElement('span');
    count.className = 'issues-group__count';
    const visibleCount = group.rows.reduce((n, row) => n + 1 + row.children.length, 0);
    count.textContent = String(visibleCount);
    head.append(label, count);
    head.addEventListener('click', () => {
      if (collapsedGroups.has(group.id)) collapsedGroups.delete(group.id);
      else collapsedGroups.add(group.id);
      renderIssuesPanel();
    });
    section.appendChild(head);

    if (!collapsedGroups.has(group.id)) {
      const body = document.createElement('div');
      body.className = 'issues-group__body';
      body.setAttribute('role', 'list');
      body.setAttribute('aria-label', group.label);
      for (const nested of group.rows) {
        const index = ordered.findIndex((row) => row.id === nested.issue.id);
        body.appendChild(
          buildIssueRow(nested.issue, ordered, index, {
            depth: 0,
            rollup: nested.rollup,
          }),
        );
        for (const [siblingIndex, child] of nested.children.entries()) {
          const childIndex = ordered.findIndex((row) => row.id === child.id);
          body.appendChild(buildIssueRow(child, ordered, childIndex, {
            depth: 1,
            lastChild: siblingIndex === nested.children.length - 1,
          }));
        }
      }
      section.appendChild(body);
    }

    list.appendChild(section);
  }

  mount.appendChild(list);
}

/** Write ranks for a keyboard reorder (Alt+↑/↓). Pointer drag no longer ranks. */
function persistRanksAfterReorder(
  orderedIds: string[],
  movingIds: string[],
  insertIndex: number,
): void {
  const existing = new Map(
    [...orderedIds, ...movingIds].map((id) => [id, findIssueById(id)?.rank]),
  );
  const nextRanks = ranksAfterReorder(orderedIds, existing, movingIds, insertIndex);
  const seen = new Set<string>();
  for (const id of [...orderedIds, ...movingIds]) {
    if (seen.has(id)) continue;
    seen.add(id);
    const rank = nextRanks.get(id);
    if (!rank) continue;
    const isMover = movingIds.includes(id);
    if (isMover) {
      updateIssue(id, { rank });
      continue;
    }
    if (rank !== findIssueById(id)?.rank) updateIssue(id, { rank });
  }
}

// ── Board ────────────────────────────────────────────────────────────────────

/** Rows, cards and peek accept capture, files, and issue-on-issue parent drops. */
function bindIssueCaptureDrop(el: HTMLElement, issueId: string): void {
  bindIssueDropTarget(el, issueId, () => {
    renderIssuesPanel();
    void import('./issues-detail').then((m) => m.refreshIssueDetailIfOpen());
  });
}

function bindCardDrag(card: HTMLElement, issueId: string): void {
  card.draggable = true;
  card.addEventListener('dragstart', (event) => {
    const ids =
      selectedIssueIds.has(issueId) && selectedIssueIds.size > 1
        ? [...selectedIssueIds]
        : [issueId];
    setIssueDragData(event.dataTransfer, ids);
    event.stopPropagation();
  });
  card.addEventListener('dragend', () => {
    endIssueDrag();
  });
  bindIssueCaptureDrop(card, issueId);
}

function bindColumnDrop(columnEl: HTMLElement, status: IssueStatus): void {
  columnEl.addEventListener('dragover', (event) => {
    const ids = getActiveIssueDragIds();
    if (ids.length === 0) return;
    const overCard = asElement(event.target)?.closest('.issues-card');
    if (overCard) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    columnEl.classList.add('is-drag-over');
  });
  columnEl.addEventListener('dragleave', (event) => {
    const related = asElement(event.relatedTarget as EventTarget | null);
    if (related && columnEl.contains(related)) return;
    columnEl.classList.remove('is-drag-over');
  });
  columnEl.addEventListener('drop', (event) => {
    const ids = getActiveIssueDragIds();
    if (ids.length === 0) return;
    const overCard = asElement(event.target)?.closest('.issues-card');
    if (overCard) return;
    event.preventDefault();
    columnEl.classList.remove('is-drag-over');
    for (const id of ids) {
      updateIssue(id, { status });
    }
    renderIssuesPanel();
  });
}

function renderBoard(mount: HTMLElement, issues: IssueCard[]): void {
  const kanban = document.createElement('div');
  kanban.className = 'issues-kanban';
  kanban.setAttribute('role', 'region');
  kanban.setAttribute('aria-label', 'Issue board');

  const taxonomy = getIssuesTaxonomySync();
  const hideDone = filters.hideDone;
  const columns = hideDone
    ? getBoardStatusOptions().filter((c) => !isClosedStatus(taxonomy, c.id))
    : getBoardStatusOptions();
  const sorted = sortColumnIssues(issues);
  const boardOrderedIssues = buildBoardOrderedIssues(sorted, columns);
  const sort = activeIssuesListSort();

  for (const col of columns) {
    const columnEl = document.createElement('section');
    columnEl.className = 'issues-column';
    columnEl.dataset.status = col.id;

    const head = document.createElement('h3');
    head.className = 'issues-column__head';
    const count = issues.filter((i) => i.status === col.id).length;
    head.textContent = `${col.label} (${count})`;
    columnEl.appendChild(head);

    const list = document.createElement('div');
    list.className = 'issues-column__list';

    for (const issue of sortIssuesInGroup(
      issues.filter((i) => i.status === col.id),
      sort,
      taxonomy,
      workspaceSortLabel,
    )) {
      const boardIndex = boardOrderedIssues.findIndex((row) => row.id === issue.id);
      const card = document.createElement('article');
      card.className = 'issues-card';
      card.dataset.issueId = issue.id;
      paintRowState(card, issue);

      const cardHead = document.createElement('div');
      cardHead.className = 'issues-card__head';
      const id = document.createElement('div');
      id.className = 'issues-card__id';
      id.textContent = issue.id;
      id.append(createIssueExpansionActivity(issue.id, issue.workspacePath), createIssueChatActivity(issue));
      const githubBadge = createIssueGithubSyncBadge(
        issue, getIssuesGithubMode() === 'mirror', hasGithubSyncConflict(issue.id),
      );
      if (githubBadge) id.append(document.createTextNode(' '), githubBadge);
      if (canExpandIssueDraft(issue)) {
        cardHead.append(id, createIssueExpandButton(issue, 'board'));
      } else {
        cardHead.append(id);
      }

      const title = document.createElement('h4');
      title.className = 'issues-card__title';
      title.textContent = issue.title;

      const meta = document.createElement('div');
      meta.className = 'issues-card__meta';
      const priority = createPriorityChip(issue.priority);
      bindCellMenu(priority, (anchor) => openPriorityMenu(anchor, issue));
      meta.appendChild(priority);
      const assignee = assigneeLabel(issue);
      if (assignee !== '—') {
        const assigneeBit = document.createElement('span');
        assigneeBit.textContent = assignee;
        meta.appendChild(assigneeBit);
      }
      const agentText = agentLabel(issue);
      if (agentText) {
        const chip = document.createElement('span');
        chip.className = 'issues-card__agent';
        chip.classList.add(issue.agent?.phase === 'running' ? 'is-running' : 'is-queued');
        chip.textContent = agentText;
        meta.appendChild(chip);
      }
      const labelsDisplay = createIssueLabelsDisplay(issue.labels);
      if (labelsDisplay) meta.appendChild(labelsDisplay);
      const rollup = subIssueRollup(issue.id, collectIssues({ hideDone: false, scope: 'all' }), taxonomy);
      if (rollup.total > 0) {
        const rollupBit = document.createElement('span');
        rollupBit.textContent = `${rollup.done}/${rollup.total}`;
        meta.appendChild(rollupBit);
      }
      meta.appendChild(buildIssueWorkspaceLabel(issue, 'issues-card__workspace'));

      card.append(cardHead, title, meta);
      card.addEventListener('click', (event) => {
        onIssueItemClick(event, issue, boardOrderedIssues, boardIndex);
      });
      bindIssueRowContextMenu(card, issue);
      bindCardDrag(card, issue.id);
      list.appendChild(card);
    }

    columnEl.appendChild(list);
    bindColumnDrop(columnEl, col.id);
    kanban.appendChild(columnEl);
  }

  mount.appendChild(kanban);
}

// ── Views ────────────────────────────────────────────────────────────────────

/*
 * A render replaces every row. Background refreshes (GitHub poll, another
 * window's save, agent progress) that land between mousedown and mouseup put
 * the two on different elements, so the click never fires; between moves they
 * drop :hover until the pointer moves again, which reads as a flash.
 */
let listPointer: { x: number; y: number } | null = null;
let listPointerHeld = false;
let listDragActive = false;
let renderHeldForPointer = false;
let listPointerTrackingBound = false;

function bindListPointerTracking(): void {
  if (listPointerTrackingBound) return;
  listPointerTrackingBound = true;
  const inMount = (target: EventTarget | null): boolean =>
    target instanceof Node && Boolean(getMount()?.contains(target));
  const track = (event: PointerEvent): void => {
    listPointer = inMount(event.target) ? { x: event.clientX, y: event.clientY } : null;
  };
  const release = (): void => {
    listPointerHeld = false;
    listDragActive = false;
    if (!renderHeldForPointer) return;
    renderHeldForPointer = false;
    // After the click that follows this pointerup has been dispatched.
    setTimeout(renderIssuesPanel, 0);
  };
  document.addEventListener('pointermove', track, { capture: true, passive: true });
  document.addEventListener('pointerdown', (event) => {
    track(event);
    if (event.button === 0 && inMount(event.target)) listPointerHeld = true;
  }, true);
  document.addEventListener('pointerout', (event) => {
    if (!event.relatedTarget) listPointer = null;
  }, true);
  document.addEventListener('dragstart', () => {
    if (listPointerHeld) listDragActive = true;
  }, true);
  document.addEventListener('pointerup', release, true);
  document.addEventListener('dragend', release, true);
  document.addEventListener('pointercancel', () => {
    if (!listDragActive) release();
  }, true);
  window.addEventListener('blur', release);
}

/** Paint hover on the rebuilt row still under a pointer that has not moved. */
function carryHoverAcrossRebuild(): void {
  if (!listPointer || typeof document.elementFromPoint !== 'function') return;
  const hit = document
    .elementFromPoint(listPointer.x, listPointer.y)
    ?.closest<HTMLElement>('.issues-row');
  if (!hit) return;
  hit.classList.add('is-hover');
  hit.addEventListener('pointerleave', () => hit.classList.remove('is-hover'), { once: true });
}

/** Mount markup minus the transient hover mark, for no-op render detection. */
function renderedMarkup(mount: HTMLElement): string {
  const hovered = [...mount.querySelectorAll('.is-hover')];
  for (const el of hovered) el.classList.remove('is-hover');
  const html = mount.innerHTML;
  for (const el of hovered) el.classList.add('is-hover');
  return html;
}

/** Rebuild list or board from current filters. */
export function renderIssuesPanel(): void {
  if (deferUntilContextMenuClosed(renderIssuesPanel)) return;
  if (deferUntilIssueLabelPopoverClosed(renderIssuesPanel)) return;
  bindListPointerTracking();
  if (listPointerHeld) {
    renderHeldForPointer = true;
    return;
  }
  const root = getRoot();
  if (root) ensureIssuesChrome(root);
  const mount = getMount();
  const summaryEl = document.getElementById('issuesSummary');
  if (!mount || !isIssuesStoreLoaded()) return;

  ensureIssueViews();
  syncIssuesScreenNavigation();
  syncSubWorkspaceControl();
  syncIssuesGithubSyncAllButton(repoFilters.workspacePath === getWorkspacePath() && repoFilters.repos.some(
    (repo) => repo.remote?.host === 'github' || repo.remote?.host === 'github-enterprise',
  ));
  if (currentScreen === 'projects') {
    const next = document.createElement('div');
    renderIssuesProjectsScreen(next, {
      onViewProject: showProjectIssues,
      onOpenIssue: (issueId) => { void openIssues({ issueId, screen: 'issues' }); },
    });
    mount.replaceChildren(...next.childNodes);
    if (summaryEl) {
      const projects = listIssueProjects({ includeArchived: true });
      const active = projects.filter((project) => !project.archivedAt).length;
      summaryEl.textContent = `${active} active · ${projects.length - active} archived`;
    }
    syncListHeadVisibility();
    syncSelectionBar(0);
    return;
  }

  const issues = collectVisibleIssues();
  const visibleIds = new Set(issues.map((issue) => issue.id));
  pruneIssueSelection(visibleIds);
  if (focusedIssueId && !visibleIds.has(focusedIssueId)) focusedIssueId = orderedFirstId(issues);
  closeIssuesContextMenu();

  renderViewSelector();
  renderFilterChips();

  // Build off-DOM and swap only when the markup differs, so a refresh that
  // changes nothing visible leaves the hovered / pressed row in place.
  const next = document.createElement('div');
  const empty = document.createElement('div');
  empty.className = 'issues-empty';
  if (issues.length === 0) fillEmptyState(empty);
  empty.classList.toggle('hidden', issues.length > 0);
  next.appendChild(empty);

  if (issues.length === 0) {
  } else if (viewMode === 'list') {
    renderList(next, issues);
    // Keep one Tab entry point even before a row has been clicked or moved to.
    if (!next.querySelector('.issues-row[tabindex="0"]')) {
      const firstRow = next.querySelector<HTMLElement>('.issues-row');
      if (firstRow) firstRow.tabIndex = 0;
    }
  } else {
    renderBoard(next, issues);
  }
  if (renderedMarkup(mount) !== next.innerHTML) {
    mount.replaceChildren(...next.childNodes);
    carryHoverAcrossRebuild();
  }

  if (summaryEl) {
    const openCount = collectIssues({ ...issueWorkspaceOptions(), hideDone: true }).length;
    const triageCount = countUnreviewedTriageIssues();
    summaryEl.textContent = document.documentElement.classList.contains('mn-graphite-apps') && issues.length === openCount
      ? `${openCount} open` : `${issues.length} shown · ${openCount} open`;
    if (triageCount > 0) {
      summaryEl.textContent += ` · ${triageCount} to triage`;
    }
  }

  syncListHeadVisibility();
  syncListHeadSortUi();
  syncSelectionBar(issues.length);
  syncGroupByButton();

  // Every path that changes view, grouping, sort, or chips ends in a render, so
  // one save here covers them all; the module dedupes unchanged writes. Guarded
  // on restore so a render that beats the first open cannot write defaults over
  // the saved state.
  if (uiStateRestored) saveIssuesUiState(readIssuesUiState());

  if (pendingIssueId) {
    const id = pendingIssueId;
    pendingIssueId = undefined;
    focusedIssueId = id;
    openIssueDetail(id);
  } else if (getSelectedIssueId() && !isIssuesDetailEditing()) {
    refreshIssueDetailIfOpen();
  }
}

/**
 * Triage queue size for the tab and the header summary.
 *
 * Closed cards are excluded: a crash that was already fixed and closed is not
 * something the user still has to look at, so counting it makes the badge lie.
 */
function countUnreviewedTriageIssues(): number {
  return collectIssues({
    ...issueWorkspaceOptions(),
    unreviewed: true,
  }).length;
}

function orderedFirstId(issues: IssueCard[]): string | undefined {
  return visibleIssueOrder()[0]?.id ?? issues[0]?.id;
}

/**
 * First-run picks. Each opens the New issue form filled in; nothing is
 * created until the form is submitted.
 */
const ISSUE_START_PRESETS = [
  { id: 'bug', label: 'Report a bug', type: 'bug', description: '## What happened\n\n## Steps to reproduce\n1. \n\n## Expected\n' },
  { id: 'feature', label: 'Plan a feature', type: 'feature', description: '## Goal\n\n## Done when\n- [ ] ' },
  { id: 'task', label: 'Add a task', type: 'task', description: '- [ ] ' },
] as const;

type IssueStartPreset = (typeof ISSUE_START_PRESETS)[number];

/** True when the workspace (or every workspace, in All scope) has no issues at all, closed ones included. */
function workspaceHasNoIssues(): boolean {
  return collectIssues({ scope: filters.scope, workspacePath: getWorkspacePath(), includeSubWorkspaces: true }).length === 0;
}

function openNewIssueFromPreset(preset: IssueStartPreset): void {
  setNewFormOpen(true);
  const types = getIssuesTaxonomySync().types;
  const type = types.some((item) => item.id === preset.type) ? preset.type : types.some((item) => item.id === 'task') ? 'task' : types[0]?.id ?? 'task';
  setControlValue('issuesNewType', type);
  syncNewIssuePropertyFields();
  newIssueDescriptionEditor?.setValue(preset.description);
  document.getElementById('issuesNewTitle')?.focus();
}

/** Back to All issues with no filters, search or folder, so every issue in scope shows. */
function clearIssueFilters(): void {
  subWorkspaceByRoot.delete(getWorkspacePath());
  setControlValue('issuesSearch', '');
  filters = { ...filters, search: '' };
  setActiveView(SESSION_VIEW_ALL);
}

/**
 * What an empty list says. Triage keeps its one line. A workspace with no
 * issues at all gets a short start block; anything else means filters hide
 * every issue, so it offers to clear them.
 */
function fillEmptyState(empty: HTMLElement): void {
  if (activeViewId === BUILTIN_VIEW_TRIAGE) {
    empty.classList.add('issues-empty--triage');
    empty.textContent = countUnreviewedTriageIssues() === 0
      ? 'Nothing needs review. New issues from agents, crashes, and GitHub appear here.'
      : 'No issues match your filters. Clear filters or search to see issues needing review.';
    return;
  }
  if (!workspaceHasNoIssues()) {
    empty.classList.add('issues-empty--filtered');
    const text = document.createElement('span');
    text.textContent = 'No issues match these filters.';
    const clear = createButton({ variant: 'secondary', size: 'sm', label: 'Clear filters', onClick: clearIssueFilters });
    clear.classList.add('issues-empty__clear');
    empty.append(text, clear);
    return;
  }

  empty.classList.add('issues-empty--start');
  const mark = document.createElement('div');
  mark.className = 'issues-empty__mark';
  mark.append(createIcon('appIssues', { size: 20 }));
  const title = document.createElement('h2');
  title.className = 'issues-empty__title';
  title.textContent = 'Start tracking work';
  const text = document.createElement('p');
  text.className = 'issues-empty__text';
  const workOnThis = document.createElement('strong');
  workOnThis.textContent = 'Work on this';
  text.append(
    'An issue is a bug, task or idea you want done. Write it down, then hand it to an agent from the issue\u2019s ',
    workOnThis,
    ' panel.',
  );

  const picks = document.createElement('div');
  picks.className = 'issues-empty__picks';
  for (const preset of ISSUE_START_PRESETS) {
    const pick = createButton({ variant: 'secondary', size: 'sm', label: preset.label, onClick: () => openNewIssueFromPreset(preset) });
    pick.classList.add('issues-empty__pick');
    pick.dataset.preset = preset.id;
    picks.append(pick);
  }

  const actions = document.createElement('div');
  actions.className = 'issues-empty__actions';
  const create = createButton({ variant: 'primary', size: 'sm', icon: 'plus', label: 'New issue', onClick: () => setNewFormOpen(true) });
  create.classList.add('issues-empty__new');
  create.setAttribute('aria-keyshortcuts', 'C');
  const key = document.createElement('kbd');
  key.className = 'issues-empty__kbd';
  key.textContent = 'C';
  create.append(key);
  actions.append(create);
  const hasGithub = repoFilters.workspacePath === getWorkspacePath() && repoFilters.repos.some(
    (repo) => repo.remote?.host === 'github' || repo.remote?.host === 'github-enterprise',
  );
  if (hasGithub) {
    const github = createButton({
      variant: 'secondary', size: 'sm', label: 'Import from GitHub',
      onClick: () => { void runIssuesGithubSyncAll(issuesGithubSyncScope()); },
    });
    github.classList.add('issues-empty__github');
    actions.append(github);
  }
  empty.append(mark, title, text, picks, actions);
}

function renderViewSelector(): void {
  const select = document.getElementById('issuesSavedView') as HTMLSelectElement | null;
  if (!select) return;
  const views = [
    { id: SESSION_VIEW_ALL, name: 'All issues' },
    ...listIssueViews().map((view) => ({
      id: view.id,
      name: view.id === BUILTIN_VIEW_TRIAGE ? 'Needs review'
        : view.id === BUILTIN_VIEW_AGENTS ? 'Agent work'
        : view.id === BUILTIN_VIEW_MY_OPEN ? 'My open issues' : view.name,
    })),
  ];
  // Background refreshes must not disturb a focused or open native selector.
  const changed = select.options.length !== views.length || views.some((view, index) =>
    select.options[index]?.value !== view.id || select.options[index]?.textContent !== view.name,
  );
  if (changed) {
    select.replaceChildren(...views.map((view) => {
      const option = document.createElement('option');
      option.value = view.id;
      option.textContent = view.name;
      return option;
    }));
  }
  select.value = activeViewId;
  select.onchange = () => setActiveView(select.value);
  const descriptions: Record<string, string> = {
    [SESSION_VIEW_ALL]: 'All issues in the selected workspace scope, including completed issues.',
    [BUILTIN_VIEW_TRIAGE]: 'Unreviewed issues from agents, crashes, and GitHub. Accept with Y or decline with N.',
    [BUILTIN_VIEW_AGENTS]: 'Issues with linked chats, boards, or assigned agents, including completed work.',
    [BUILTIN_VIEW_MY_OPEN]: 'Open issues assigned to you or left unassigned.',
  };
  const description = document.getElementById('issuesViewDescription');
  if (description) description.textContent = descriptions[activeViewId] ?? 'Saved issue filters.';
}

function renderFilterChips(): void {
  const host = document.getElementById('issuesChipBar');
  if (!host) return;
  host.replaceChildren();
  const addChip = (
    id: string,
    label: string,
    onRemove?: () => void,
  ): void => {
    const chip = document.createElement(onRemove ? 'button' : 'span');
    chip.className = 'issues-filter-chip';
    if (onRemove) {
      chip.setAttribute('type', 'button');
      chip.addEventListener('click', onRemove);
    }
    chip.textContent = onRemove ? `${label} ×` : label;
    chip.dataset.chipId = id;
    host.appendChild(chip);
  };

  if (filters.type !== 'all') {
    addChip('type', `Type: ${filters.type}`, () => {
      filters = { ...filters, type: 'all' };
      renderIssuesPanel();
    });
  }
  if (filters.status !== 'all') {
    addChip('status', `Status: ${filters.status}`, () => {
      filters = { ...filters, status: 'all' };
      renderIssuesPanel();
    });
  }
  if (filters.priority !== 'all') {
    addChip('priority', `Priority: ${filters.priority}`, () => {
      filters = { ...filters, priority: 'all' };
      renderIssuesPanel();
    });
  }
  if (filters.projectId !== 'all') {
    const project = listIssueProjects({ includeArchived: true }).find((row) => row.id === filters.projectId);
    addChip('project', `Project: ${filters.projectId === null ? 'No project' : project?.name ?? filters.projectId}`, () => {
      filters = { ...filters, projectId: 'all' };
      renderIssuesPanel();
    });
  }
  const subWorkspace = subWorkspaceByRoot.get(getWorkspacePath());
  if (subWorkspace) addChip('sub-workspace', subWorkspace.label, () => setSubWorkspaceFilter());

  const hideChip = document.createElement('button');
  hideChip.type = 'button';
  hideChip.className = 'issues-filter-chip';
  hideChip.classList.toggle('is-on', filters.hideDone);
  hideChip.textContent = filters.hideDone ? 'Hide done' : 'Show done';
  hideChip.addEventListener('click', () => {
    filters = { ...filters, hideDone: !filters.hideDone };
    renderIssuesPanel();
  });
  host.appendChild(hideChip);

  const addFilter = document.createElement('button');
  addFilter.type = 'button';
  addFilter.className = 'issues-filter-chip issues-filter-chip--add';
  addFilter.textContent = 'Filter';
  addFilter.addEventListener('click', () => openAddFilterMenu(addFilter));
  host.appendChild(addFilter);
}

function buildFilterMenuItems(): IssuesContextMenuItem[] {
  const taxonomy = getIssuesTaxonomySync();
  const subWorkspaces = subWorkspaceFilterPaths();
  const several = hasSeveralFolders();
  return [
    ...(several || subWorkspaces.length ? [{
      id: 'sub-workspace',
      label: several ? 'Folder' : 'Sub-workspace',
      submenu: subWorkspaceMenuItems(subWorkspaces),
    }] : []),
    {
      id: 'type',
      label: 'Type',
      submenu: () =>
        sortedTypes(taxonomy).map((item) => ({
          id: item.id,
          label: item.label,
          onSelect: () => {
            filters = { ...filters, type: item.id };
            renderIssuesPanel();
          },
        })),
    },
    {
      id: 'status',
      label: 'Status',
      submenu: () =>
        sortedStatuses(taxonomy).map((item) => ({
          id: item.id,
          label: item.label,
          onSelect: () => {
            filters = { ...filters, status: item.id };
            renderIssuesPanel();
          },
        })),
    },
    {
      id: 'priority',
      label: 'Priority',
      submenu: () =>
        sortedPriorities(taxonomy).map((item) => ({
          id: item.id,
          label: item.label,
          iconClass: resolveIssuePriorityIcon(item.id, item),
          onSelect: () => {
            filters = { ...filters, priority: item.id };
            renderIssuesPanel();
          },
        })),
    },
    {
      id: 'project',
      label: 'Project',
      submenu: () => [
        ...listIssueProjects().map((project) => ({
          id: project.id,
          label: project.name,
          onSelect: () => {
            filters = { ...filters, projectId: project.id };
            renderIssuesPanel();
          },
        })),
        {
          id: 'new-project',
          label: 'New project…',
          separatorBefore: true,
          onSelect: () => void promptNewProject(),
        },
      ],
    },
    {
      id: 'hide-done',
      label: filters.hideDone ? 'Show done' : 'Hide done',
      onSelect: () => {
        filters = { ...filters, hideDone: !filters.hideDone };
        renderIssuesPanel();
      },
    },
  ];
}

function openAddFilterMenu(anchor: HTMLElement): void {
  openIssuesContextMenu({
    anchor,
    restoreFocus: anchor,
    label: 'Filters',
    items: buildFilterMenuItems(),
  });
}

function newIssueMenuItem(): IssuesContextMenuItem {
  return {
    id: 'new-issue',
    label: 'New issue',
    onSelect: () => setNewFormOpen(true),
  };
}

function openBlankIssuesMenu(event: MouseEvent): void {
  const target = asElement(event.target);
  const mount = getMount();
  if (currentScreen !== 'issues' || event.defaultPrevented || !target || !mount?.contains(target)) return;
  // Preserve issue/label menus and native editing or link context menus.
  if (target.closest('.issues-row, .issues-card, button, input, textarea, select, a, [contenteditable]')) return;
  event.preventDefault();
  openIssuesContextMenu({
    clientX: event.clientX,
    clientY: event.clientY,
    restoreFocus: mount,
    label: 'Issues',
    items: [
      { id: 'filters', label: 'Filters', submenu: buildFilterMenuItems },
      newIssueMenuItem(),
    ],
  });
}

// ── Persisted UI state ───────────────────────────────────────────────────────

/** The slice of the page worth remembering between visits. */
function readIssuesUiState(): IssuesPersistedUiState {
  return {
    filterVersion: 2,
    viewMode,
    groupBy,
    activeViewId,
    listSort: { ...listSort },
    filters: {
      scope: filters.scope,
      type: filters.type,
      status: filters.status,
      priority: filters.priority,
      projectId: filters.projectId,
      hideDone: filters.hideDone,
    },
  };
}

/**
 * Reapply the last session's view, grouping, sort, and filter chips.
 *
 * Runs once per session, after views are seeded so a saved tab id can be
 * checked against the real list — a view deleted since last time falls back to
 * All rather than showing an empty page with no tab selected.
 */
function restoreIssuesUiState(): void {
  if (uiStateRestored) return;
  uiStateRestored = true;

  const saved = loadIssuesUiState(readIssuesUiState());
  const known = new Set([SESSION_VIEW_ALL, ...listIssueViews().map((view) => view.id)]);

  viewMode = saved.viewMode;
  groupBy = saved.groupBy;
  activeViewId = known.has(saved.activeViewId) ? saved.activeViewId : SESSION_VIEW_ALL;
  listSort = saved.listSort;
  filters = {
    ...filters,
    scope: saved.filters.scope,
    type: saved.filters.type as IssuesUiFilters['type'],
    status: saved.filters.status as IssuesUiFilters['status'],
    priority: saved.filters.priority as IssuesUiFilters['priority'],
    projectId: saved.filters.projectId,
    hideDone: saved.filters.hideDone,
  };
  // Older clients applied these defaults invisibly on top of the chips.
  // Migrate once; subsequent boots preserve chips the user has removed.
  if (saved.filterVersion !== 2) {
    const viewFilters = parseViewFilters(activeView()?.filters);
    filters = {
      ...filters,
      type: (viewFilters.type ?? filters.type) as IssuesUiFilters['type'],
      status: (viewFilters.status ?? filters.status) as IssuesUiFilters['status'],
      priority: (viewFilters.priority ?? filters.priority) as IssuesUiFilters['priority'],
      projectId: viewFilters.projectId !== undefined ? viewFilters.projectId : filters.projectId,
    };
  }
}

function setActiveView(viewId: string): void {
  activeViewId = viewId;
  const view = activeView();
  if (view?.groupBy && isIssuesGroupBy(view.groupBy)) groupBy = view.groupBy;
  const viewFilters = parseViewFilters(view?.filters);
  filters = {
    ...DEFAULT_FILTERS,
    scope: filters.scope,
    search: filters.search,
    type: (viewFilters.type ?? 'all') as IssuesUiFilters['type'],
    status: (viewFilters.status ?? 'all') as IssuesUiFilters['status'],
    priority: (viewFilters.priority ?? 'all') as IssuesUiFilters['priority'],
    projectId: viewFilters.projectId !== undefined ? viewFilters.projectId : 'all',
    hideDone: viewFilters.hideDone ?? false,
  };
  clearIssueSelection();
  closeIssueDetail();
  renderIssuesPanel();
}

function syncIssuesScreenNavigation(): void {
  const shell = document.querySelector<HTMLElement>('#issuesView .issues-shell');
  if (shell) shell.dataset.screen = currentScreen;
  const entries: Array<[IssuesScreen, string]> = [
    ['issues', 'btnIssuesScreenIssues'],
    ['projects', 'btnIssuesScreenProjects'],
    ['projects', 'btnIssuesHeaderProjects'],
  ];
  for (const [screen, id] of entries) {
    const button = document.getElementById(id);
    const active = screen === currentScreen;
    button?.classList.toggle('is-active', active);
    if (active) button?.setAttribute('aria-current', 'page');
    else button?.removeAttribute('aria-current');
  }
  syncIssueViewButtons();
}

function setIssuesScreen(screen: IssuesScreen, updateRoute = true): void {
  currentScreen = screen;
  closeIssueDetail();
  clearIssueSelection();
  setNewFormOpen(false);
  if (screen === 'projects') closeIssuesFileDrawer();
  if (updateRoute) setIssuesRouteHash(screen === 'projects' ? '#/app/issues/projects' : '#/app/issues');
  renderIssuesPanel();
}

function showProjectIssues(projectId: string): void {
  filters = { ...filters, projectId };
  activeViewId = SESSION_VIEW_ALL;
  setIssuesScreen('issues');
}

function syncGroupByButton(): void {
  const btn = document.getElementById('btnIssuesGroupBy');
  if (!btn) return;
  const label = ISSUES_GROUP_BY_OPTIONS.find((option) => option.id === groupBy)?.label ?? 'Status';
  btn.textContent = `Group: ${label}`;
}

function setViewMode(mode: IssuesViewMode): void {
  viewMode = mode;
  syncControlsFromState();
  renderIssuesPanel();
}

function setGroupBy(next: IssuesGroupBy): void {
  groupBy = next;
  renderIssuesPanel();
}

/** Sync the Issues deep-link hash — skipped while embedded in Code so the OS router does not foreground the fullscreen Issues app. */
export function setIssuesRouteHash(next: string): void {
  if (isIssuesEmbeddedInCode()) return;
  if (window.location.hash !== next) window.location.hash = next;
}

/** Navigate hash + open detail for an issue. */
function navigateToIssueDetail(issueId: string): void {
  focusedIssueId = issueId;
  pendingIssueId = undefined;
  openIssueDetail(issueId);
  setIssuesRouteHash(`#/app/issues/${issueId}`);
  document.querySelectorAll('.issues-row.is-selected, .issues-card.is-selected').forEach((el) => {
    el.classList.remove('is-selected');
    el.removeAttribute('aria-current');
  });
  const row = document.querySelector(`.issues-row[data-issue-id="${CSS.escape(issueId)}"], .issues-card[data-issue-id="${CSS.escape(issueId)}"]`);
  row?.classList.add('is-selected');
  row?.setAttribute('aria-current', 'true');
}

function syncIssueViewButtons(): void {
  for (const [id, mode] of [['issuesViewList', 'list'], ['issuesViewBoard', 'board']] as const) {
    const button = document.getElementById(id);
    const active = currentScreen === 'issues' && viewMode === mode;
    button?.classList.toggle('is-active', active);
    button?.setAttribute('aria-pressed', String(active));
  }
}

function syncControlsFromState(): void {
  setControlValue('issuesScope', filters.scope);
  setControlValue('issuesSearch', filters.search);
  syncIssueViewButtons();
  syncIssuesGithubSyncAllButton();
}

function readFiltersFromControls(): void {
  const scope = controlValue('issuesScope');
  filters = {
    ...filters,
    scope: scope === 'all' ? 'all' : 'current_workspace',
    search: controlValue('issuesSearch'),
  };
}

function issuesGithubSyncScope(): { scope: 'all' | 'current_workspace'; workspacePath: string } {
  readFiltersFromControls();
  return {
    scope: filters.scope,
    workspacePath: getWorkspacePath(),
  };
}

function onFiltersChanged(): void {
  readFiltersFromControls();
  if (isNewFormOpen()) {
    void refreshNewIssueWorkspaceField(filters.scope);
  }
  renderIssuesPanel();
}

function ensureSubscriptions(): void {
  if (!workspaceUnsub) {
    workspaceUnsub = subscribeWorkspace(() => {
      const root = getWorkspacePath();
      if (!issueFilterStillApplies(subWorkspaceByRoot.get(root))) subWorkspaceByRoot.delete(root);
      if (!isIssuesPageOpen()) return;
      if (isNewFormOpen()) void refreshNewIssueWorkspaceField(quickIssuePayload ? 'current_workspace' : filters.scope);
      renderIssuesPanel();
      void refreshSubWorkspaceRepos();
    });
  }
  if (!issuesUnsub) {
    issuesUnsub = subscribeIssuesChanges(() => {
      if (isIssuesPageOpen()) renderIssuesPanel();
    });
  }
  if (!taxonomyUnsub) {
    taxonomyUnsub = subscribeIssuesTaxonomyChanges(() => {
      syncIssuesFilterSelects();
      if (isIssuesPageOpen()) renderIssuesPanel();
    });
  }
  if (!githubModeUnsub) {
    githubModeUnsub = subscribeIssuesGithubMode(() => {
      syncIssuesGithubSyncAllButton();
      if (isIssuesPageOpen()) renderIssuesPanel();
      refreshIssueDetailIfOpen();
    });
  }
  if (!githubConflictUnsub) {
    githubConflictUnsub = subscribeGithubSyncConflicts(() => {
      if (isIssuesPageOpen()) renderIssuesPanel();
      refreshIssueDetailIfOpen();
    });
  }
}

// ── New issue ────────────────────────────────────────────────────────────────

function isNewFormOpen(): boolean {
  return document.getElementById('issuesNewForm')?.classList.contains('is-open') ?? false;
}

let newFormOutsideHandler: ((e: PointerEvent) => void) | null = null;
let newFormEscapeHandler: ((e: KeyboardEvent) => void) | null = null;
let newFormSessionAbort: AbortController | null = null;
let quickIssuePayload: CapturePayload | null = null;
let quickIssueRestoreFocus: HTMLElement | null = null;
export interface QuickIssueFormSession {
  draft: import('../state/issues-store').AddIssueInput;
  onClose: (draft: import('../state/issues-store').AddIssueInput) => void;
  onCreate: (issue: IssueCard) => void;
}
let quickIssueFormSession: QuickIssueFormSession | null = null;

/** Reuse the full Issues input without changing the foreground app. */
export function openQuickIssueForm(payload: CapturePayload, restoreFocus: HTMLElement | null = null, session?: QuickIssueFormSession): boolean {
  buildNewForm();
  if (isNewFormOpen()) {
    if (quickIssuePayload && payload.items.length) {
      quickIssuePayload = mergeCapturePayloads(quickIssuePayload, payload);
      const seed = captureDescriptionSeed(payload);
      if (seed) newIssueDescriptionEditor?.setValue([getNewIssueDescription(), seed].filter(Boolean).join('\n\n'));
    }
    document.getElementById('issuesNewTitle')?.focus();
    return false;
  }
  if (isShellOverlayOpen('capture')) closeShellOverlay();
  quickIssuePayload = payload;
  quickIssueRestoreFocus = restoreFocus;
  quickIssueFormSession = session ?? null;
  setNewFormOpen(true);
  if (session) {
    setControlValue('issuesNewTitle', session.draft.title);
    newIssueDescriptionEditor?.setValue(session.draft.description ?? '');
    if (session.draft.type) setControlValue('issuesNewType', session.draft.type);
    if (session.draft.priority) setControlValue('issuesNewPriority', session.draft.priority);
    newIssueLabels = session.draft.labels ?? [];
    newIssueLabelsField?.remove();
    newIssueLabelsField = null;
    ensureNewIssueLabelsField(session.draft.labels ?? []);
    syncNewIssuePropertyFields();
  } else if (payload.items.length || payload.title || payload.description) {
    setControlValue('issuesNewTitle', captureTitleSeed(payload));
    newIssueDescriptionEditor?.setValue(captureDescriptionSeed(payload));
  }
  return true;
}

function newIssueWorkspacePath(): string {
  // Quick capture stays in this workspace, where the Folder field still applies.
  return quickIssuePayload
    ? getNewIssueWorkspacePath('current_workspace', quickIssuePayload.workspacePath ?? getWorkspacePath())
    : getNewIssueWorkspacePath(filters.scope);
}

function detachNewFormListeners(): void {
  newFormSessionAbort?.abort();
  newFormSessionAbort = null;
  newFormOutsideHandler = null;
  newFormEscapeHandler = null;
}

function attachNewFormSessionListeners(form: HTMLElement, backdrop: HTMLElement | null): void {
  detachNewFormListeners();
  const abort = new AbortController();
  newFormSessionAbort = abort;
  const { signal } = abort;
  const anchor = document.getElementById('btnIssuesNew');

  form.addEventListener(
    'click',
    (event) => {
      const target = event.target as Element | null;
      if (!target?.closest('#btnIssuesNewCancel')) return;
      event.preventDefault();
      event.stopPropagation();
      // Cancel discards the draft; Esc, the backdrop and an outside click keep it.
      setNewFormOpen(false, { discard: true });
    },
    { signal },
  );

  backdrop?.addEventListener(
    'click',
    () => {
      setNewFormOpen(false);
    },
    { signal },
  );

  newFormOutsideHandler = (event) => {
    const liveForm = document.getElementById('issuesNewForm');
    if (!liveForm?.classList.contains('is-open')) return;
    const target = event.target as Node | null;
    if (liveForm.contains(target) || anchor?.contains(target ?? null)) return;
    // Leave the menubar click to toggle capture instead of closing on pointerdown.
    if (quickIssuePayload && quickIssueRestoreFocus?.contains(target)) return;
    if (isIssuesLabelsFieldFocused()) return;
    if (isContextMenuOpen()) return;
    setNewFormOpen(false);
  };
  document.addEventListener('pointerdown', newFormOutsideHandler, { capture: true, signal });

  newFormEscapeHandler = (event) => {
    if (event.key !== 'Escape') return;
    if (isIssuesLabelPopoverFocused()) {
      closeIssuesLabelsSuggestionsMenu();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (isContextMenuOpen()) {
      closeIssuesContextMenu();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setNewFormOpen(false);
  };
  document.addEventListener('keydown', newFormEscapeHandler, { capture: true, signal });
}

function setNewIssuePanelOpen(open: boolean, form: HTMLElement, backdrop: HTMLElement | null): void {
  if (open !== form.classList.contains('is-open')) {
    if (open) markPreviewOccluder(form, 'menu');
    else unmarkPreviewOccluder(form);
  }
  form.classList.toggle('is-open', open);
  backdrop?.classList.toggle('is-open', open);
  form.style.left = '';
  form.style.top = '';
  form.style.visibility = '';
}

let newIssueDescriptionEditor: IssueEditorHandle | null = null;
/** Invalidates submit operations waiting on an upload after cancel/reopen. */
let newIssueFormRevision = 0;

const NEW_ISSUE_LABELS_ID = '__new__';
let newIssueLabels: string[] = [];
let newIssueLabelsField: HTMLElement | null = null;

/** Insert the labels host when an older new-issue form predates the field. */
function ensureNewIssueLabelsHost(form: HTMLElement): void {
  if (document.getElementById('issuesNewLabelsHost')) return;

  const grid = form.querySelector('.issues-new-form__grid');
  const desc = form.querySelector('.issues-new-form__desc');
  if (!grid || !desc) return;

  const labels = document.createElement('div');
  labels.className = 'issues-new-form__labels';

  const fieldLabel = document.createElement('span');
  fieldLabel.className = 'issues-new-form__field-label';
  fieldLabel.textContent = 'Labels';

  const host = document.createElement('div');
  host.id = 'issuesNewLabelsHost';
  host.className = 'issues-new-form__labels-host';

  labels.append(fieldLabel, host);
  grid.insertBefore(labels, desc);
}

function ensureNewIssueLabelsField(labels: string[] = []): void {
  const form = document.getElementById('issuesNewForm');
  if (!form) return;
  ensureNewIssueLabelsHost(form);

  const host = document.getElementById('issuesNewLabelsHost');
  if (!host) return;
  if (newIssueLabelsField && host.contains(newIssueLabelsField)) return;

  newIssueLabelsField?.remove();
  newIssueLabels = [...labels];
  newIssueLabelsField = createIssuesLabelsField({
    issueId: NEW_ISSUE_LABELS_ID,
    workspacePath: () => newIssueWorkspacePath(),
    labels: newIssueLabels,
    variant: 'form',
    onChange: (labels) => {
      newIssueLabels = labels;
    },
  });
  host.replaceChildren(newIssueLabelsField);
}

function resetNewIssueLabels(): void {
  newIssueLabels = [];
  newIssueLabelsField?.remove();
  newIssueLabelsField = null;
  document.getElementById('issuesNewLabelsHost')?.replaceChildren();
}

function getNewIssueDescriptionHost(): HTMLElement | null {
  let host = document.getElementById('issuesNewDescriptionHost');
  if (host) {
    unwrapNewIssueDescriptionLabel(host);
    return host;
  }

  const legacy = document.getElementById('issuesNewDescription');
  if (!(legacy instanceof HTMLTextAreaElement)) return null;

  const migrated = document.createElement('div');
  migrated.id = 'issuesNewDescriptionHost';
  migrated.className = 'issues-detail__desc-wrap is-editing';
  legacy.replaceWith(migrated);
  unwrapNewIssueDescriptionLabel(migrated);
  return migrated;
}

/** `<label>` around the editor steals focus to the toolbar's first button. */
function unwrapNewIssueDescriptionLabel(host: HTMLElement): void {
  const label = host.closest('label.issues-new-form__desc');
  if (!label?.parentElement) return;

  const field = document.createElement('div');
  field.className = 'issues-new-form__desc';
  const fieldLabel = document.createElement('span');
  fieldLabel.className = 'issues-new-form__field-label';
  fieldLabel.textContent = 'Description';
  field.append(fieldLabel, host);
  label.replaceWith(field);
}

function ensureNewIssueDescriptionEditor(): void {
  const host = getNewIssueDescriptionHost();
  if (!host) return;
  if (newIssueDescriptionEditor && host.contains(newIssueDescriptionEditor.root)) return;
  newIssueDescriptionEditor?.destroy();
  host.replaceChildren();

  newIssueDescriptionEditor = createIssueEditor(host, {
    value: '',
    placeholder: 'Describe the problem. / for blocks, # for issues, @ for files.',
    onChange: () => {
    },
  });
}

function getNewIssueDescription(): string {
  // Flush so Create reads the live DOM, not the empty parse from mount.
  return newIssueDescriptionEditor?.flush().trim() ?? '';
}

function resetNewIssueDescription(): void {
  newIssueDescriptionEditor?.setValue('');
}

function syncNewIssueDescriptionRefs(issueId: string, markdown: string): void {
  const refs = collectInlineRefs(markdown);
  if (refs.issueIds.length === 0 && refs.codeRefs.length === 0) return;

  appendIssueLinks(issueId, {
    issueRefs: refs.issueIds
      .filter((id) => id !== issueId && findIssueById(id))
      .map((id) => ({ issueId: id, kind: 'related' as const, addedAt: Date.now() })),
    codeRefs: refs.codeRefs,
  });
}

let newIssueExpandAbort: AbortController | null = null;

function readNewIssueExpandSource() {
  return {
    id: '__new__',
    workspacePath: newIssueWorkspacePath(),
    title: controlValue('issuesNewTitle'),
    description: getNewIssueDescription(),
    type: controlValue('issuesNewType') || 'task',
    priority: controlValue('issuesNewPriority') || 'none',
    labels: [...newIssueLabels],
  };
}

const NEW_EXPAND_IDLE_LABEL = EXPAND_WITH_AI_LABEL;
const NEW_EXPAND_BUSY_LABEL = 'Expanding…';
const NEW_EXPAND_IDLE_TITLE = EXPAND_WITH_AI_TITLE;
const NEW_EXPAND_BUSY_TITLE = 'Expanding this draft — click to cancel';
const NEW_EXPAND_BUSY_STATUS = 'Writing a title, description, type, labels, and priority…';

/**
 * Paint the in-flight state of the new-issue expander.
 *
 * The button alone used to carry all of it, by swapping its label to "Cancel
 * expansion" — which reads as a state you are leaving, not one you are in. So
 * the button now keeps its own name and gains the sparkles spinner, and a live
 * status line under the actions says what is being written.
 */
function paintNewIssueExpand(busy: boolean): void {
  const button = document.getElementById('issuesNewExpand');
  if (button) {
    const label = button.querySelector('.issues-btn__label');
    if (label) label.textContent = busy ? NEW_EXPAND_BUSY_LABEL : NEW_EXPAND_IDLE_LABEL;
    button.classList.toggle('composer-expand-btn--busy', busy);
    button.setAttribute('aria-busy', busy ? 'true' : 'false');
    button.title = busy ? NEW_EXPAND_BUSY_TITLE : NEW_EXPAND_IDLE_TITLE;
  }
  const status = document.getElementById('issuesNewExpandStatus');
  if (status) {
    status.textContent = busy ? NEW_EXPAND_BUSY_STATUS : '';
    status.hidden = !busy;
  }
  document.getElementById('issuesNewForm')?.classList.toggle('is-expanding', busy);
}

const NEW_EXPAND_FLASH_CLASS = 'is-expanded-flash';
const NEW_EXPAND_FLASH_MS = 900;
let newIssueExpandFlashTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * One-shot highlight over the fields the expansion just rewrote.
 *
 * Removed as soon as it finishes: a CSS animation left running keeps the
 * compositor awake, which costs real tokens/second on a local model.
 */
function flashNewIssueExpandedFields(): void {
  const grid = document.querySelector('#issuesNewForm .issues-new-form__grid');
  if (!(grid instanceof HTMLElement)) return;
  if (newIssueExpandFlashTimer) clearTimeout(newIssueExpandFlashTimer);
  grid.classList.remove(NEW_EXPAND_FLASH_CLASS);
  // Force a reflow so re-adding the class restarts the animation.
  void grid.offsetWidth;
  grid.classList.add(NEW_EXPAND_FLASH_CLASS);
  newIssueExpandFlashTimer = setTimeout(() => {
    newIssueExpandFlashTimer = null;
    grid.classList.remove(NEW_EXPAND_FLASH_CLASS);
  }, NEW_EXPAND_FLASH_MS);
}

function cancelNewIssueExpand(): void {
  newIssueExpandAbort?.abort();
  newIssueExpandAbort = null;
  paintNewIssueExpand(false);
}

function ensureNewIssueExpandButton(form: HTMLElement): void {
  if (form.querySelector('#issuesNewExpand')) return;
  const actions = form.querySelector('.issues-new-form__actions');
  if (!actions) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'issuesNewExpand';
  button.className = 'issues-btn issues-btn--expand composer-expand-btn';
  button.innerHTML =
    iconHtml('sparkles', { className: 'composer-expand-btn__icon', size: 14 }) +
    '<span class="composer-expand-btn__spinner" aria-hidden="true"></span>' +
    '<span class="issues-btn__label"></span>';
  const label = button.querySelector('.issues-btn__label');
  if (label) label.textContent = NEW_EXPAND_IDLE_LABEL;
  button.title = NEW_EXPAND_IDLE_TITLE;
  button.setAttribute('aria-busy', 'false');
  button.addEventListener('click', () => void expandNewIssueForm());
  actions.prepend(button);

  if (!form.querySelector('#issuesNewExpandStatus')) {
    const status = document.createElement('p');
    status.id = 'issuesNewExpandStatus';
    status.className = 'issues-new-form__expand-status';
    status.setAttribute('aria-live', 'polite');
    status.hidden = true;
    actions.insertAdjacentElement('afterend', status);
  }
  if (!form.querySelector('#issuesNewExpandModel')) {
    const line = document.createElement('p');
    line.id = 'issuesNewExpandModel';
    line.className = 'issues-new-form__expand-model mn-expand-model';
    line.hidden = true;
    (form.querySelector('#issuesNewExpandStatus') ?? actions).insertAdjacentElement('afterend', line);
  }
}

let newIssueExpandModelRevision = 0;

/** Say which model Expand will use, or disable it and say where to choose one. */
async function refreshNewIssueExpandModel(): Promise<void> {
  const revision = ++newIssueExpandModelRevision;
  const model = await loadIssueExpandModel();
  if (revision !== newIssueExpandModelRevision) return;
  const line = document.getElementById('issuesNewExpandModel');
  if (!line) return;
  paintIssueExpandModel(line, [
    document.getElementById('issuesNewExpand') as HTMLButtonElement | null,
    document.getElementById('issuesNewExpandAndCreate') as HTMLButtonElement | null,
  ], model, { unsavedDraft: true });
}

async function expandNewIssueForm(): Promise<void> {
  if (newIssueExpandAbort) {
    cancelNewIssueExpand();
    return;
  }
  const source = readNewIssueExpandSource();
  if (!canExpandIssueDraft(source)) {
    showToast('Add a title or description to expand');
    return;
  }
  const controller = new AbortController();
  newIssueExpandAbort = controller;
  paintNewIssueExpand(true);
  try {
    await newIssueDescriptionEditor?.waitForImages();
    if (controller.signal.aborted) return;
    Object.assign(source, readNewIssueExpandSource());
    const { expandUnsavedIssueDraft } = await import('./issues-expand');
    const draft = await expandUnsavedIssueDraft(source, controller.signal);
    if (!draft || controller.signal.aborted || !isNewFormOpen()) return;
    if (JSON.stringify(source) !== JSON.stringify(readNewIssueExpandSource())) {
      showToast('Draft changed while expanding. Expand again to include your edits.');
      return;
    }
    setControlValue('issuesNewTitle', draft.title);
    newIssueDescriptionEditor?.setValue(draft.description);
    setControlValue('issuesNewType', draft.type ?? source.type);
    setControlValue('issuesNewPriority', draft.priority ?? source.priority);
    syncNewIssuePropertyFields();
    newIssueLabels = draft.labels ?? source.labels;
    newIssueLabelsField?.remove();
    newIssueLabelsField = createIssuesLabelsField({
      issueId: NEW_ISSUE_LABELS_ID,
      workspacePath: () => newIssueWorkspacePath(),
      labels: newIssueLabels,
      variant: 'form',
      onChange: (labels) => { newIssueLabels = labels; },
    });
    document.getElementById('issuesNewLabelsHost')?.replaceChildren(newIssueLabelsField);
    flashNewIssueExpandedFields();
    showToast('Draft expanded. Review it before creating the issue.', 'success');
  } catch (error) {
    if (!controller.signal.aborted) {
      showToast(error instanceof Error ? error.message : 'Could not expand the draft', 'error');
    }
  } finally {
    if (newIssueExpandAbort === controller) cancelNewIssueExpand();
  }
}

let newIssueFormBindingsDone = false;

/** The new-issue form lives on document.body; bind its controls outside #issuesView. */
function bindNewIssueFormControls(): void {
  if (newIssueFormBindingsDone) return;
  const form = document.getElementById('issuesNewForm');
  if (!form) return;

  ensureNewIssueWorkspaceField(form);
  ensureNewIssuePropertyFields(form);
  ensureNewIssueDescriptionEditor();
  ensureNewIssueLabelsField();
  syncNewIssuePropertyFields();

  ensureNewIssueExpandButton(form);
  const actions = form.querySelector('.issues-new-form__actions');
  if (actions && !form.querySelector('#issuesNewExpandAndCreate')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'issuesNewExpandAndCreate';
    button.className = 'issues-btn';
    button.textContent = CREATE_AND_EXPAND_LABEL;
    button.title = CREATE_AND_EXPAND_TITLE;
    button.addEventListener('click', (event) => void submitNewIssue(event, true));
    // Secondary create sits beside the primary one, after Cancel.
    const create = actions.querySelector('button[type="submit"]');
    actions.insertBefore(button, create && create.parentElement === actions ? create : null);
  }
  form.addEventListener('submit', submitNewIssue);
  newIssueFormBindingsDone = true;
}

/** Empty every field so the next New issue starts from the defaults. */
function resetNewIssueDraft(): void {
  setControlValue('issuesNewTitle', '');
  resetNewIssueDescription();
  resetNewIssueLabels();
  setControlValue('issuesNewType', '');
  setControlValue('issuesNewPriority', '');
  syncNewIssuePropertyFields();
}

function setNewFormOpen(open: boolean, options: { discard?: boolean } = {}): void {
  bindNewIssueFormControls();

  const form = document.getElementById('issuesNewForm');
  const backdrop = document.getElementById('issuesNewFormBackdrop');
  const anchor = document.getElementById('btnIssuesNew');
  if (!form) return;

  if (!open) {
    const session = quickIssueFormSession;
    quickIssueFormSession = null;
    if (options.discard) {
      cancelNewIssueExpand();
      resetNewIssueDraft();
    }
    session?.onClose({
      title: controlValue('issuesNewTitle'), description: getNewIssueDescription(),
      type: controlValue('issuesNewType'), priority: controlValue('issuesNewPriority'),
      labels: [...newIssueLabels], workspacePath: newIssueWorkspacePath(),
    });
    newIssueFormRevision++;
    cancelNewIssueExpand();
    setNewIssuePanelOpen(false, form, backdrop);
    anchor?.setAttribute('aria-expanded', 'false');
    detachNewFormListeners();
    if (quickIssuePayload) shellOverlayClosed('capture');
    quickIssuePayload = null;
    const restore = quickIssueRestoreFocus;
    quickIssueRestoreFocus = null;
    if (restore?.isConnected) restore.focus();
    return;
  }

  ensureNewIssueDescriptionEditor();
  ensureNewIssueLabelsField();
  syncNewIssuePropertyFields();
  void refreshNewIssueWorkspaceField(quickIssuePayload ? 'current_workspace' : filters.scope, {
    folder: quickIssuePayload?.workspacePath ?? getWorkspacePath(),
  });
  if (quickIssuePayload) openShellOverlay('capture', () => setNewFormOpen(false));
  void refreshNewIssueExpandModel();
  setNewIssuePanelOpen(true, form, backdrop);
  anchor?.setAttribute('aria-expanded', 'true');

  attachNewFormSessionListeners(form, backdrop);

  const title = document.getElementById('issuesNewTitle');
  if (title && 'focus' in title && typeof (title as { focus?: unknown }).focus === 'function') {
    (title as { focus: () => void }).focus();
  }
}

async function submitNewIssue(event: Event, expandInBackground = false): Promise<void> {
  event.preventDefault();
  const editor = newIssueDescriptionEditor;
  const revision = newIssueFormRevision;
  await editor?.waitForImages();
  if (revision !== newIssueFormRevision || !isNewFormOpen() || editor !== newIssueDescriptionEditor) return;
  const title = controlValue('issuesNewTitle').trim();
  if (!title) {
    document.getElementById('issuesNewTitle')?.focus();
    return;
  }
  const description = getNewIssueDescription();
  const issue = addIssue({
    title,
    description,
    type: (controlValue('issuesNewType') as IssueType) || 'task',
    priority: (controlValue('issuesNewPriority') as IssuePriority) || 'none',
    labels: newIssueLabels,
    workspacePath: newIssueWorkspacePath(),
  }, undefined, { deferGithubAutoSync: expandInBackground });
  if (quickIssuePayload) {
    const links = capturePayloadToLinks(quickIssuePayload);
    appendIssueLinks(issue.id, {
      codeRefs: links.codeRefs, gitLinks: links.gitLinks,
      issueRefs: links.issueRefs.map((ref) => ({ ...ref, addedAt: Date.now() })),
    });
    for (const chatId of links.chatIds) appendIssueLinks(issue.id, { chatId });
  }
  editor?.attachImagesToIssue(issue.id);
  syncNewIssueDescriptionRefs(issue.id, description);
  quickIssueFormSession?.onCreate(issue);
  quickIssueFormSession = null;
  resetNewIssueDraft();
  setNewFormOpen(false);
  renderIssuesPanel();
  if (expandInBackground) {
    showToast(`Created ${issue.id}. Expanding in the background.`);
    void import('./issues-expand').then((m) => m.expandCreatedIssueInBackground(issue.id)).catch((error) => {
      releaseGithubSyncedFieldWrites(issue.id);
      showToast(error instanceof Error ? error.message : `Could not expand ${issue.id}`, 'error');
    });
  }
}

function onQuickCaptureKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  const title = controlValue('issuesQuickCapture').trim();
  if (!title) return;
  quickCaptureIssue(title, getWorkspacePath());
  setControlValue('issuesQuickCapture', '');
  renderIssuesPanel();
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function focusedIssue(): IssueCard | undefined {
  const id = focusedIssueId ?? visibleIssueOrder()[0]?.id;
  return id ? findIssueById(id) : undefined;
}

function moveFocus(delta: number): void {
  const ordered = visibleIssueOrder();
  if (ordered.length === 0) return;
  const activeRow = document.activeElement?.closest<HTMLElement>('.issues-row, .issues-card');
  const cursorId = activeRow?.dataset.issueId ?? focusedIssueId;
  const current = ordered.findIndex((issue) => issue.id === cursorId);
  const nextIndex = current < 0 ? 0 : Math.max(0, Math.min(ordered.length - 1, current + delta));
  focusedIssueId = ordered[nextIndex].id;
  renderIssuesPanel();
  const row = document.querySelector(
    `.issues-row[data-issue-id="${CSS.escape(focusedIssueId)}"], .issues-card[data-issue-id="${CSS.escape(focusedIssueId)}"]`,
  );
  if (row && 'focus' in row && typeof (row as { focus?: unknown }).focus === 'function') {
    (row as { focus: (opts?: { preventScroll?: boolean }) => void }).focus({ preventScroll: true });
  }
  row?.scrollIntoView({ block: 'nearest' });
}

function moveRank(delta: -1 | 1): void {
  const issue = focusedIssue();
  if (!issue) return;
  const ids = rankPeerIds(issue);
  const from = ids.indexOf(issue.id);
  if (from < 0) return;
  const to = Math.max(0, Math.min(ids.length - 1, from + delta));
  if (to === from) return;
  persistRanksAfterReorder(ids, [issue.id], to);
  renderIssuesPanel();
}

/** Rank peers: same board column, or the same list group (including nested children). */
function rankPeerIds(issue: IssueCard): string[] {
  if (viewMode === 'board') {
    return visibleIssueOrder()
      .filter((row) => row.status === issue.status)
      .map((row) => row.id);
  }
  for (const group of currentGroupedRows()) {
    const ids: string[] = [];
    for (const row of group.rows) {
      ids.push(row.issue.id, ...row.children.map((child) => child.id));
    }
    if (ids.includes(issue.id)) return ids;
  }
  return visibleIssueOrder().map((row) => row.id);
}

function moveBoardColumn(delta: -1 | 1): void {
  const issue = focusedIssue();
  if (!issue) return;
  const columns = getBoardStatusOptions();
  const index = columns.findIndex((col) => col.id === issue.status);
  if (index < 0) return;
  const next = columns[index + delta];
  if (!next) return;
  updateIssue(issue.id, { status: next.id });
  renderIssuesPanel();
}

function openMenuForFocused(
  opener: (anchor: Element, issue: IssueCard) => void,
): void {
  const issue = focusedIssue();
  if (!issue) return;
  const row = document.querySelector(
    `.issues-row[data-issue-id="${CSS.escape(issue.id)}"], .issues-card[data-issue-id="${CSS.escape(issue.id)}"]`,
  );
  if (!row) return;
  opener(row, issue);
}

function acceptFocusedTriage(): void {
  const issue = focusedIssue();
  if (!issue || !isUnreviewedTriageIssue(issue)) return;
  acceptTriageIssue(issue.id);
  renderIssuesPanel();
}

function declineFocusedTriage(): void {
  const issue = focusedIssue();
  if (!issue || !isUnreviewedTriageIssue(issue)) return;
  declineTriageIssue(issue.id);
  renderIssuesPanel();
}

/** Answer an agent's question from the row. */
async function openIssueAgentChat(issueId: string): Promise<void> {
  const issue = findIssueById(issueId);
  const chatId = issue?.agent?.chatId ?? issue?.boardChatId;
  if (!chatId) return;
  const { launchCodeWithChat } = await import('../os/chat-launch');
  await launchCodeWithChat(chatId);
}

/** List shortcuts move focus; an open detail panel turns plain arrows/j/k into issue browsing. Editors and menus retain their keyboard controls. */
function onIssuesKeydown(event: KeyboardEvent): void {
  if (!isIssuesPageOpen()) return;
  if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey) return;
  if (isContextMenuOpen() || isAppDialogOpen() || isNewFormOpen()) return;
  if (document.querySelector('.auxiliary-model-popover:not(.hidden)')) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('[role="menu"], [role="listbox"], [role="combobox"], .issues-labels-popover, .issues-labels-add-popover, .issues-labels-overflow, .issues-label-color-picker')) return;
  if (getSelectedIssueId() && event.key === 'Escape') {
    event.preventDefault();
    closeIssueDetail();
    setIssuesRouteHash('#/app/issues');
    renderIssuesPanel();
    return;
  }
  if (isTypingTarget(event.target)) return;
  if (getSelectedIssueId()) {
    if (!event.altKey && !event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'j' || event.key === 'k')) {
      event.preventDefault();
      navigateIssueDetail(event.key === 'ArrowUp' || event.key === 'k' ? -1 : 1);
    }
    return;
  }
  if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    event.preventDefault();
    moveRank(event.key === 'ArrowUp' ? -1 : 1);
    return;
  }
  if (event.altKey) return;
  if (event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    event.preventDefault();
    moveBoardColumn(event.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  if (event.key === 'j' || event.key === 'ArrowDown') {
    event.preventDefault();
    moveFocus(1);
    return;
  }
  if (event.key === 'k' || event.key === 'ArrowUp') {
    event.preventDefault();
    moveFocus(-1);
    return;
  }
  if (event.key === 'Enter') {
    if (target?.closest('button, a[href], [role="button"], [role="tab"], summary')) return;
    event.preventDefault();
    const issue = focusedIssue();
    if (issue) navigateToIssueDetail(issue.id);
    return;
  }
  if (event.key === 'Escape') {
    if (isNewFormOpen()) {
      event.preventDefault();
      setNewFormOpen(false);
      return;
    }
    if (selectedIssueIds.size > 0) {
      clearIssueSelection();
      renderIssuesPanel();
    }
    return;
  }
  if (event.key === 's') {
    event.preventDefault();
    const issue = focusedIssue();
    if (issue) openMenuForFocused(openStatusMenu);
    return;
  }
  if (event.key === 'p') {
    event.preventDefault();
    openMenuForFocused(openPriorityMenu);
    return;
  }
  if (event.key === 'u') {
    event.preventDefault();
    openMenuForFocused(openAssigneeMenu);
    return;
  }
  if (event.key === 'l') {
    event.preventDefault();
    openMenuForFocused(openLabelsMenu);
    return;
  }
  if (event.key === 'g') {
    event.preventDefault();
    openMenuForFocused(openProjectMenu);
    return;
  }
  if (event.key === 'Y' || event.key === 'y') {
    event.preventDefault();
    acceptFocusedTriage();
    return;
  }
  if (event.key === 'n' || event.key === 'N' || event.key === 'Backspace') {
    const issue = focusedIssue();
    if (issue && isUnreviewedTriageIssue(issue)) {
      event.preventDefault();
      declineFocusedTriage();
      return;
    }
    if (event.key === 'Backspace') return;
  }
  if (event.key === 'c' || event.key === 'C') {
    event.preventDefault();
    setNewFormOpen(true);
    return;
  }
  if (event.key === 'e' || event.key === 'E') {
    event.preventDefault();
    const issue = focusedIssue();
    if (issue) void startIssueExpandFromUi(issue.id);
    return;
  }
}

function openBulkMenu(
  kind: 'status' | 'priority' | 'assignee' | 'labels' | 'project',
  anchor: Element,
): void {
  const firstId = [...selectedIssueIds][0];
  const issue = firstId ? findIssueById(firstId) : undefined;
  if (!issue) return;
  if (kind === 'status') openStatusMenu(anchor, issue);
  else if (kind === 'priority') openPriorityMenu(anchor, issue);
  else if (kind === 'assignee') openAssigneeMenu(anchor, issue);
  else if (kind === 'labels') openLabelsMenu(anchor, issue);
  else openProjectMenu(anchor, issue);
}

function bindIssuesCommands(): void {
  unregisterIssuesCommands?.();
  unregisterIssuesCommands = registerCommandSource(
    'issues',
    () =>
      buildIssuesCommands({
        isOpen: () => isIssuesPageOpen(),
        newIssue: () => setNewFormOpen(true),
        setViewMode,
        setGroupBy,
        setActiveView,
        goToFocused: () => {
          const issue = focusedIssue();
          if (issue) navigateToIssueDetail(issue.id);
        },
        expandFocused: () => {
          const issue = focusedIssue();
          if (issue) void startIssueExpandFromUi(issue.id);
        },
        acceptTriage: acceptFocusedTriage,
        declineTriage: declineFocusedTriage,
        listUserViews: () =>
          listIssueViews()
            .filter((view) => !view.builtIn)
            .map((view) => ({ id: view.id, name: view.name })),
      }),
    { order: 20 },
  );
}

function unbindIssuesCommands(): void {
  unregisterIssuesCommands?.();
  unregisterIssuesCommands = null;
}

let staticBindingsDone = false;

function bindStaticControls(): void {
  setIssueDetailNavigation({ issueIds: () => visibleIssueOrder().map((issue) => issue.id), onNavigate: navigateToIssueDetail });
  const root = getRoot();
  if (!root || staticBindingsDone) return;
  staticBindingsDone = true;

  root.addEventListener('contextmenu', openBlankIssuesMenu);
  root.addEventListener('change', (event) => {
    const target = asElement(event.target);
    if (target?.id === 'issuesScope') {
      subWorkspaceByRoot.delete(getWorkspacePath());
      onFiltersChanged();
    }
  });
  root.addEventListener('input', (event) => {
    const target = asElement(event.target);
    if (target?.id === 'issuesSearch') onFiltersChanged();
  });
  root.addEventListener('click', (event) => {
    const target = asElement(event.target);
    if (!target) return;
    if (target.closest('#btnIssuesScreenIssues')) {
      setIssuesScreen('issues');
      return;
    }
    if (target.closest('#btnIssuesScreenProjects, #btnIssuesHeaderProjects')) {
      setIssuesScreen('projects');
      return;
    }
    if (target.closest('#issuesViewList, #issuesViewBoard')) {
      const mode = target.closest('#issuesViewList') ? 'list' : 'board';
      if (currentScreen === 'issues') setViewMode(mode);
      else {
        viewMode = mode;
        setIssuesScreen('issues');
      }
      return;
    }
    if (target.closest('#btnIssuesFilters, #btnIssuesSearch')) {
      const shell = target.closest('.issues-shell');
      const search = Boolean(target.closest('#btnIssuesSearch'));
      const open = search || !shell?.classList.contains('is-filter-open');
      shell?.classList.toggle('is-filter-open', open);
      document.getElementById('btnIssuesFilters')?.setAttribute('aria-expanded', String(open));
      if (search) document.getElementById('issuesSearch')?.focus();
      return;
    }
    const subWorkspaceButton = target.closest<HTMLButtonElement>('#btnIssuesSubWorkspace');
    if (subWorkspaceButton) {
      openIssuesContextMenu({
        anchor: subWorkspaceButton,
        restoreFocus: subWorkspaceButton,
        label: hasSeveralFolders() ? 'Filter by folder' : 'Filter by sub-workspace',
        items: subWorkspaceMenuItems(),
      });
      return;
    }
    if (target.closest('#btnIssuesNew')) {
      setNewFormOpen(!isNewFormOpen());
      return;
    }
    if (target.closest('#btnIssuesFiles')) {
      toggleIssuesFileDrawer();
      return;
    }
    if (target.closest('#btnIssuesSyncAll')) {
      void runIssuesGithubSyncAll(issuesGithubSyncScope());
      return;
    }
    if (target.closest('#btnIssuesGroupBy')) {
      const btn = document.getElementById('btnIssuesGroupBy');
      if (!btn) return;
      openIssuesContextMenu({
        anchor: btn,
        restoreFocus: btn,
        label: 'Group by',
        items: ISSUES_GROUP_BY_OPTIONS.map((option) => ({
          id: option.id,
          label: option.label,
          onSelect: () => setGroupBy(option.id),
        })),
      });
      return;
    }
    if (target.closest('#btnIssuesBulkChat')) {
      const ids = [...selectedIssueIds];
      void import('./issues-row-menu').then(({ sendSelectedIssuesToChat }) =>
        sendSelectedIssuesToChat(ids, renderIssuesPanel));
      return;
    }
    if (target.closest('#btnIssuesDeleteSelected')) {
      void confirmAndDeleteIssues([...selectedIssueIds]);
      return;
    }
    if (target.closest('#btnIssuesClearSelection')) {
      clearIssueSelection();
      renderIssuesPanel();
      return;
    }
    if (target.closest('#btnIssuesBulkStatus')) {
      openBulkMenu('status', target.closest('#btnIssuesBulkStatus') ?? target);
      return;
    }
    if (target.closest('#btnIssuesBulkPriority')) {
      openBulkMenu('priority', target.closest('#btnIssuesBulkPriority') ?? target);
      return;
    }
    if (target.closest('#btnIssuesBulkAssignee')) {
      openBulkMenu('assignee', target.closest('#btnIssuesBulkAssignee') ?? target);
      return;
    }
    if (target.closest('#btnIssuesBulkLabels')) {
      openBulkMenu('labels', target.closest('#btnIssuesBulkLabels') ?? target);
      return;
    }
    if (target.closest('#btnIssuesBulkProject')) {
      openBulkMenu('project', target.closest('#btnIssuesBulkProject') ?? target);
      return;
    }
    const sortBtn = target.closest('.issues-list-head__sort[data-sort-key]');
    if (sortBtn) {
      const key = sortBtn.getAttribute('data-sort-key');
      if (!key || !isIssuesSortKey(key)) return;
      listSort = cycleIssuesListSort(activeIssuesListSort(), key);
      renderIssuesPanel();
    }
  });
  bindNewIssueFormControls();
  document.getElementById('issuesQuickCapture')?.addEventListener('keydown', onQuickCaptureKeydown);

  if (!issuesKeyHandler) {
    issuesKeyHandler = onIssuesKeydown;
    document.addEventListener('keydown', issuesKeyHandler);
  }
}

/** Context-aware Issues entry point. */
export function openIssuesFromSidebar(): void {
  if (shouldEmbedIssuesFromCodeSidebar()) {
    toggleIssuesFromSidebar();
    return;
  }
  if (isOsShellEnabled()) {
    void import('../os/router').then((m) => m.launchApp('issues'));
    return;
  }
  void openIssues();
}

function syncIssuesFilesButton(): void {
  const btn = document.getElementById('btnIssuesFiles');
  if (!btn) return;
  const open = isIssuesFileDrawerOpen();
  btn.classList.toggle('is-active', open);
  btn.setAttribute('aria-pressed', open ? 'true' : 'false');
}

/** Wire listeners; safe to call on every boot. */
export function initIssuesPage(): void {
  if (initialized) return;
  initialized = true;
  const root = getRoot();
  if (root) ensureIssuesChrome(root);
  mountHeaderIcon();
  bindStaticControls();
  initIssuesFileDrawer();
  subscribeIssuesFileDrawer(syncIssuesFilesButton);
  ensureSubscriptions();
  window.addEventListener('hashchange', onHashChange);
  const hash = window.location.hash;
  if (hash === '#/app/issues' || hash.startsWith('#/app/issues/')) {
    void openIssues({ screen: hash === '#/app/issues/projects' ? 'projects' : 'issues' });
  }
}

export async function openIssues(options?: {
  issueId?: string;
  screen?: IssuesScreen;
  /** When true, skip OS hash navigation (Code #chatArea embed). */
  embedded?: boolean;
}): Promise<void> {
  const root = getRoot();
  if (!root) return;

  if (!options?.embedded && isIssuesEmbeddedInCode()) {
    teardownIssuesEmbedBeforeChatPaint();
  }

  pendingIssueId = options?.issueId;
  currentScreen = options?.screen ?? 'issues';
  if (currentScreen === 'projects') {
    closeIssueDetail();
    closeIssuesFileDrawer();
  }
  ensureIssuesChrome(root);
  root.classList.add('is-open');
  mountHeaderIcon();
  bindStaticControls();
  bindIssuesCommands();
  ensureSubscriptions();
  if (!isIssuesStoreLoaded()) {
    const { loadIssuesTaxonomyFromStorage } = await import('../state/issues-taxonomy-store');
    await loadIssuesTaxonomyFromStorage();
    const { loadIssuesFromStorage } = await import('../state/issues-store');
    await loadIssuesFromStorage();
  }
  ensureIssueViews();
  restoreIssuesUiState();
  syncIssuesFilterSelects();
  syncControlsFromState();
  void refreshSubWorkspaceRepos();
  try {
    renderIssuesPanel();
  } catch {
  }

  if (!options?.embedded && !isOsShellEnabled()) {
    const next = options?.issueId
      ? `#/app/issues/${options.issueId}`
      : currentScreen === 'projects'
        ? '#/app/issues/projects'
        : '#/app/issues';
    if (window.location.hash !== next) window.location.hash = next;
  }
}

export function closeIssues(options?: { skipNavigate?: boolean }): void {
  if (isIssuesEmbeddedInCode()) {
    closeIssuesEmbeddedInCode({ restoreChat: !options?.skipNavigate });
    return;
  }

  const root = getRoot();
  if (!root) return;
  closeIssuesFileDrawer();
  root.classList.remove('is-open');
  pendingIssueId = undefined;
  closeIssueDetail();
  clearIssueSelection();
  unbindIssuesCommands();
  setNewFormOpen(false);
  if (!isOsShellEnabled()) {
    if (!options?.skipNavigate && window.location.hash.startsWith('#/app/issues')) {
      window.location.hash = '#/';
    }
  } else if (!options?.skipNavigate) {
    navigateToDesktop();
  }
}

export function isIssuesPageOpen(): boolean {
  return getRoot()?.classList.contains('is-open') ?? false;
}

/** Consume deep-link issue id prepared by the router (Phase 2 opens detail). */
export function consumePendingIssueId(): string | undefined {
  const id = pendingIssueId;
  pendingIssueId = undefined;
  return id;
}

function onHashChange(): void {
  const hash = window.location.hash;
  if (isIssuesEmbeddedInCode()) return;
  if (hash === '#/app/issues' || hash.startsWith('#/app/issues/')) {
    const match = hash.match(/^#\/app\/issues\/([\w-]+)/);
    const segment = match?.[1];
    if (isIssuesPageOpen() && segment && segment === getSelectedIssueId()) return;
    void openIssues({
      issueId: segment && segment !== 'projects' ? segment : undefined,
      screen: segment === 'projects' ? 'projects' : 'issues',
    });
    return;
  }
  if (isOsShellEnabled() && isOsAppHash(hash)) return;
  if (isIssuesPageOpen()) {
    closeIssues({ skipNavigate: true });
  }
}

