import { filesFromDataTransfer, hasExternalFileDrag, isLikelyDirectoryDrop } from '../attachments/external-file-drop';
import { MAX_ATTACHMENT_BYTES, formatAttachmentSize, uploadIssueAttachment } from '../state/issue-attachments-api';
import { createIssueChatActivity } from './issues-chat-activity';
import { createIssueExpansionActivity } from './issues-background-activity';
import '../styles/issues.css';
import '../styles/issues-sidebar.css';
import { sidebarIssues, sidebarWorkspaceKey, splitQuickIssue, type SidebarIssueFilter, type SidebarIssueProperties } from '../issues/sidebar-model';
import { issueInSubWorkspace } from '../issues/repo-scope';
import { workspacePathsEqual } from '../lib/normalize-workspace-path';
import { createIssueTypeChip, createIssueStatusChip, createIssuePriorityChip } from '../issues/type-icons';
import { sortedStatuses, sortedTypes, sortedPriorities } from '../issues/taxonomy';
import { createIssuesLabelsField, isIssuesLabelsFieldFocused } from './issues-labels-field';
import { deferUntilIssueLabelPopoverClosed } from './issues-label-chip';
import { createIcon } from './icon';
import type { createIssueDetailController } from './issues-detail';
import { addIssueAttachment, addIssue, findIssueById, isIssuesStoreLoaded, isIssuesStoreRecovering, listIssues, listIssueProjects, loadIssuesFromStorage, saveIssuesNow, updateIssue, type AddIssueInput } from '../state/issues-store';
import { releaseGithubSyncedFieldWrites } from '../state/issues-github-notify';
import { getIssuesTaxonomySync, loadIssuesTaxonomyFromStorage } from '../state/issues-taxonomy-store';
import { subscribeIssuesChanges } from '../state/issues-events';
import { subscribeIssuesTaxonomyChanges } from '../state/issues-taxonomy-events';
import { getMainFolderLabel, getWorkspaceLabel, getWorkspacePath } from '../state/workspace';
import { hasSeveralFolders, subscribeWorkspaceFolders } from '../state/workspace-folders';
import { fetchWorkspaceRepos, type WorkspaceRepo } from '../state/workspace-repos';
import { patchFilePanelState } from '../state/file-panel';
import { applyFileSidebarVisuals, isMobileLayout, openMobileFileSidebar } from './file-layout';
import { isIssuesSidebarActive, setIssuesSidebarActive } from './file-sidebar-view';
import { closeGitSidePanel } from './git-panel';
import { openIssuesContextMenu, type IssuesContextMenuItem } from './issues-context-menu';
import { sortIssuesForList, type IssuesSortDirection } from './issues-list-sort';
import {
  createIssueWorkspaceLabel, issueFilterStillApplies, issueFolderFilters, issueWorkspaceTargets, issueWorkspaceSortLabel, repoDisplayLabel,
  type IssueWorkspaceContext, type IssueWorkspaceFilter,
} from './issues-workspace-label';
import { rememberIssueMenuAnchor } from './issues-chat-run-target';
import { deferUntilContextMenuClosed } from './context-menu';
import { showToast } from './toast';
import { requestGraphiteSurface } from './surfaces/surface-bridge';

interface SidebarState {
  draft: AddIssueInput;
  files: File[];
  filter: SidebarIssueFilter;
  properties: SidebarIssueProperties;
  workspaceFilter?: IssueWorkspaceFilter;
  workspaceSort?: IssuesSortDirection;
  query: string;
  selectedId?: string;
  scrollTop: number;
  pendingId?: string;
}

const states = new Map<string, SidebarState>();
const STORAGE_KEY = 'minnow.issues.sidebarDrafts';
let currentWorkspace = '';
let repoSnapshot = { workspace: '', repos: [] as WorkspaceRepo[] };
let root: HTMLElement | null = null;
let input: HTMLTextAreaElement;
let createButton: HTMLButtonElement;
let expandButton: HTMLButtonElement;
let list: HTMLElement;
let detail: HTMLElement;
let detailController: ReturnType<typeof createIssueDetailController> | null = null;
let mountedDetailId: string | undefined;
let feedback: HTMLElement;
let count: HTMLElement;
let busy = false;
let loading: Promise<void> | null = null;
let subscribed = false;

function isIssuesViewActive(): boolean {
  if (root?.classList.contains('graphite-issues-panel')) return root.isConnected && !root.hidden;
  return isIssuesSidebarActive();
}

function state(): SidebarState {
  let value = states.get(currentWorkspace);
  if (!value) {
    let draft: AddIssueInput = { title: '' };
    let pendingId: string | undefined;
    try {
      const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')[currentWorkspace];
      if (typeof stored?.pendingId === 'string') pendingId = stored.pendingId;
      if (stored && typeof stored.title === 'string') draft = {
        title: stored.title,
        description: typeof stored.description === 'string' ? stored.description : '',
        type: typeof stored.type === 'string' ? stored.type : undefined,
        priority: typeof stored.priority === 'string' ? stored.priority : undefined,
        labels: Array.isArray(stored.labels) ? stored.labels.filter((label: unknown) => typeof label === 'string') : [],
      };
    } catch {}
    value = { draft, files: [], filter: 'open', properties: {}, query: '', scrollTop: 0, pendingId };
    states.set(currentWorkspace, value);
  }
  return value;
}

function saveDraft(value = state(), workspace = currentWorkspace): void {
  try {
    const drafts = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (value.draft.title.trim() || value.draft.description?.trim()) drafts[workspace] = { ...value.draft, pendingId: value.pendingId };
    else delete drafts[workspace];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(drafts));
  } catch {}
}

function draftText(draft: AddIssueInput): string {
  return [draft.title, draft.description].filter(Boolean).join('\n');
}

function syncCapture(): void {
  const disabled = busy || !isIssuesStoreLoaded() || isIssuesStoreRecovering() || !input.value.trim();
  input.disabled = busy || Boolean(state().pendingId);
  createButton.disabled = disabled;
  expandButton.disabled = disabled || Boolean(state().pendingId);
  createButton.textContent = busy ? 'Creating…' : state().pendingId ? 'Retry save' : 'Create';
  renderDraftFiles();
}

function renderDraftFiles(): void {
  const host = root!.querySelector<HTMLElement>('[data-draft-files]')!;
  const value = state();
  host.replaceChildren(...value.files.map((file) => {
    const row = document.createElement('div');
    row.className = 'issues-sidebar__file';
    const name = document.createElement('span');
    name.textContent = [file.name, formatAttachmentSize(file.size)].filter(Boolean).join(' · ');
    const remove = button('×', () => {
      value.files.splice(value.files.indexOf(file), 1);
      syncCapture();
    });
    remove.setAttribute('aria-label', `Remove ${file.name}`);
    remove.disabled = busy;
    row.append(name, remove);
    return row;
  }));
  host.hidden = value.files.length === 0;
}

function queueCaptureFiles(files: File[]): void {
  const rejected: string[] = [];
  for (const file of files) {
    if (isLikelyDirectoryDrop(file)) {
      rejected.push(`${file.name}: folders are not supported.`);
    } else if (file.size > MAX_ATTACHMENT_BYTES) {
      rejected.push(`${file.name}: attachment exceeds 12 MB.`);
    } else {
      state().files.push(file);
    }
  }
  feedback.textContent = rejected.join(' ');
  syncCapture();
  input.focus();
}

function bindCaptureFileDrop(form: HTMLFormElement): void {
  const dragOver = (event: DragEvent): void => {
    if (!hasExternalFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    const allowed = !busy && !state().pendingId;
    if (event.dataTransfer) event.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
    form.classList.toggle('is-drop-target', allowed);
  };
  form.addEventListener('dragenter', dragOver);
  form.addEventListener('dragover', dragOver);
  form.addEventListener('dragleave', (event) => {
    if (event.relatedTarget instanceof Node && form.contains(event.relatedTarget)) return;
    form.classList.remove('is-drop-target');
  });
  form.addEventListener('drop', (event) => {
    form.classList.remove('is-drop-target');
    if (!hasExternalFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (busy || state().pendingId) return;
    queueCaptureFiles(filesFromDataTransfer(event.dataTransfer!));
  });
}

function button(text: string, onClick: () => void, className = 'issues-sidebar__button'): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = className;
  node.textContent = text;
  node.addEventListener('click', onClick);
  return node;
}

async function editIssue(id: string): Promise<void> {
  detailController?.closeIssueDetail();
  mountedDetailId = undefined;
  window.location.hash = `#/app/issues/${encodeURIComponent(id)}`;
}

async function showMenu(id: string, anchor: HTMLElement, point?: { x: number; y: number }): Promise<void> {
  const { buildIssueRowMenuItems } = await import('./issues-page');
  const issue = findIssueById(id);
  if (!issue || !anchor.isConnected) return;
  const rect = anchor.getBoundingClientRect();
  rememberIssueMenuAnchor(point?.x ?? rect.left, point?.y ?? rect.bottom, anchor);
  const items = await buildIssueRowMenuItems(issue, [id], {
    view: () => viewIssue(id), edit: () => { void editIssue(id); },
  });
  if (!anchor.isConnected || !isIssuesViewActive()) return;
  openIssuesContextMenu({
    anchor: point ? undefined : anchor, clientX: point?.x, clientY: point?.y,
    restoreFocus: anchor,
    items,
  });
}

function bindMenu(node: HTMLElement, id: string): void {
  node.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    void showMenu(id, node, { x: event.clientX, y: event.clientY });
  });
  node.addEventListener('keydown', (event) => {
    if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') {
      event.preventDefault();
      event.stopPropagation();
      void showMenu(id, node);
    }
  });
}

function viewIssue(id: string): void {
  if (!state().selectedId) state().scrollTop = list.scrollTop;
  state().selectedId = id;
  render();
  detail.querySelector<HTMLButtonElement>('button')?.focus();
}

function backToList(): void {
  const id = state().selectedId;
  state().selectedId = undefined;
  detailController?.closeIssueDetail();
  mountedDetailId = undefined;
  render();
  list.scrollTop = state().scrollTop;
  const row = [...list.querySelectorAll<HTMLButtonElement>('[data-issue-id]')].find((node) => node.dataset.issueId === id);
  row?.focus();
}

function filterOptions() {
  const taxonomy = getIssuesTaxonomySync();
  return [
    { key: 'type', label: 'Type', items: sortedTypes(taxonomy) },
    { key: 'status', label: 'Status', items: sortedStatuses(taxonomy) },
    { key: 'priority', label: 'Priority', items: sortedPriorities(taxonomy) },
    { key: 'projectId', label: 'Project', items: [
      { id: null, label: 'No project' },
      ...listIssueProjects().map((project) => ({ id: project.id, label: project.name })),
    ] },
  ] as const;
}

function workspaceContext(): IssueWorkspaceContext {
  return {
    workspacePath: getWorkspacePath(),
    workspaceLabel: getMainFolderLabel(),
    repos: repoSnapshot.workspace === currentWorkspace ? repoSnapshot.repos : [],
  };
}

function setWorkspaceFilter(value: SidebarState, filter?: IssueWorkspaceFilter): void {
  value.workspaceFilter = filter;
  list.scrollTop = 0;
  render();
}

function openFilterMenu(anchor: HTMLElement): void {
  const value = state();
  const { repos, workspaceLabel } = workspaceContext();
  const items: IssuesContextMenuItem[] = filterOptions().map(({ key, label, items }) => ({
    id: key, label,
    submenu: () => items.map((item) => ({
      id: item.id ?? 'no-project', label: item.label,
      onSelect: () => {
        value.properties = { ...value.properties, [key]: item.id };
        render();
      },
    })),
  }));
  const folders = issueFolderFilters();
  if (folders.length || repos.length > 1) {
    items.unshift({
      id: 'workspace', label: folders.length ? 'Folder' : 'Workspace',
      submenu: [
        { id: 'whole-workspace', label: folders.length ? 'All folders' : 'Whole workspace', checked: !value.workspaceFilter, onSelect: () => setWorkspaceFilter(value) },
        ...folders.map((filter) => ({
          id: `folder:${filter.path}`, label: filter.label,
          checked: Boolean(value.workspaceFilter && workspacePathsEqual(value.workspaceFilter.path, filter.path)),
          onSelect: () => setWorkspaceFilter(value, filter),
        })),
        // With several folders, a folder's own repo is the folder itself.
        ...repos.filter((repo) => !folders.some((folder) => workspacePathsEqual(folder.path, repo.absPath))).map((repo) => {
          const filter = { path: repo.absPath, label: repo.isRoot ? workspaceLabel || 'Workspace root' : repoDisplayLabel(repo.id), exact: true };
          return {
            id: `repo:${repo.id}`, label: filter.label,
            checked: Boolean(value.workspaceFilter && workspacePathsEqual(value.workspaceFilter.path, filter.path)),
            onSelect: () => setWorkspaceFilter(value, filter),
          };
        }),
      ],
    });
  }
  openIssuesContextMenu({ anchor, restoreFocus: anchor, label: 'Filters', items });
}

function renderFilterChips(): void {
  const host = root!.querySelector<HTMLElement>('[data-filter-chips]')!;
  const restoreFocus = host.contains(document.activeElement);
  const value = state();
  const chips: HTMLButtonElement[] = [];
  for (const { key, label, items } of filterOptions()) {
    const selected = value.properties[key];
    if (selected === undefined) continue;
    const name = items.find((item) => item.id === selected)?.label
      ?? (key === 'projectId' ? listIssueProjects({ includeArchived: true }).find((project) => project.id === selected)?.name : undefined)
      ?? selected;
    const chip = button(`${label}: ${name} ×`, () => {
      delete value.properties[key];
      render();
    }, 'issues-filter-chip');
    chip.dataset.chipId = key;
    chip.setAttribute('aria-label', `Remove ${label.toLowerCase()} filter: ${name}`);
    chips.push(chip);
  }
  if (value.workspaceFilter) {
    const chip = button(`${value.workspaceFilter.label} ×`, () => setWorkspaceFilter(value), 'issues-filter-chip');
    chip.dataset.chipId = 'workspace';
    chip.setAttribute('aria-label', `Remove workspace filter: ${value.workspaceFilter.label}`);
    chips.push(chip);
  }
  host.replaceChildren(...chips);
  host.hidden = chips.length === 0;
  if (restoreFocus) root!.querySelector<HTMLButtonElement>('[data-add-filter]')!.focus();
}

function render(): void {
  if (!root || !isIssuesViewActive() || currentWorkspace !== sidebarWorkspaceKey(getWorkspacePath()) || !isIssuesStoreLoaded()) return;
  if (deferUntilContextMenuClosed(render) || deferUntilIssueLabelPopoverClosed(render)) return;
  const value = state();
  const selected = value.selectedId ? findIssueById(value.selectedId) : undefined;
  if (value.selectedId && !selected) value.selectedId = undefined;
  const showDetail = Boolean(selected);
  root.querySelector<HTMLElement>('.issues-sidebar__list-view')!.hidden = showDetail;
  detail.hidden = !showDetail;
  if (selected) {
    if (mountedDetailId !== selected.id || !detailController?.isIssuesDetailEditing()) {
      detailController?.openIssueDetail(selected.id);
      mountedDetailId = selected.id;
    }
    return;
  }
  if (mountedDetailId) {
    detailController?.closeIssueDetail();
    mountedDetailId = undefined;
  }
  if (isIssuesLabelsFieldFocused()) return;
  const taxonomy = getIssuesTaxonomySync();
  const context = workspaceContext();
  const showRepoControls = context.repos.length > 1 || hasSeveralFolders();
  if (!issueFilterStillApplies(value.workspaceFilter)) value.workspaceFilter = undefined;
  const sortControl = root.querySelector<HTMLSelectElement>('[data-workspace-sort]')!;
  sortControl.hidden = !showRepoControls;
  sortControl.value = value.workspaceSort ?? 'newest';
  renderFilterChips();
  let issues = sidebarIssues(listIssues(), context.workspacePath, taxonomy, value.filter, value.query, value.properties);
  if (value.workspaceFilter) {
    const filter = { ...value.workspaceFilter, repoWorkspacePath: context.workspacePath, repos: context.repos };
    issues = issues.filter((issue) => issueInSubWorkspace(issue, filter));
  }
  if (showRepoControls && value.workspaceSort) {
    issues = sortIssuesForList(issues, { key: 'workspace', direction: value.workspaceSort }, taxonomy,
      (issue) => issueWorkspaceSortLabel(issue, context));
  }
  count.textContent = `${issues.length} ${issues.length === 1 ? 'issue' : 'issues'}`;
  const scroll = list.scrollTop;
  const active = document.activeElement as HTMLElement | null;
  const focusId = list.contains(active) ? active?.closest<HTMLElement>('[data-issue-id]')?.dataset.issueId : undefined;
  const rows = issues.map((issue) => {
    const row = document.createElement('div');
    row.className = 'issues-sidebar__row';
    const view = button('', () => viewIssue(issue.id), 'issues-sidebar__issue');
    view.dataset.issueId = issue.id;
    const status = taxonomy.statuses.find((entry) => entry.id === issue.status);
    const icon = createIssueTypeChip(issue.type, taxonomy.types.find((entry) => entry.id === issue.type));
    const content = document.createElement('span');
    content.className = 'issues-sidebar__content';
    const title = document.createElement('span');
    title.className = 'issues-sidebar__title';
    title.textContent = issue.title;
    title.title = issue.title;
    title.prepend(createIssueExpansionActivity(issue.id, issue.workspacePath), createIssueChatActivity(issue));
    const meta = document.createElement('span');
    meta.className = 'issues-sidebar__meta';
    const id = document.createElement('span');
    id.className = 'issues-sidebar__id';
    id.textContent = issue.id;
    meta.append(id, createIssueStatusChip(issue.status, status), createIssuePriorityChip(issue.priority, taxonomy.priorities.find((entry) => entry.id === issue.priority)));
    content.append(title, meta);
    view.append(icon, content);
    bindMenu(view, issue.id);
    const more = button('', () => { void showMenu(issue.id, more); }, 'issues-sidebar__more');
    more.appendChild(createIcon('more', { size: 16 }));
    more.setAttribute('aria-label', `Actions for ${issue.id}`);
    const labels = createIssuesLabelsField({
      issueId: issue.id, labels: issue.labels, severity: issue.severity, variant: 'row',
      onChange: (labels) => { updateIssue(issue.id, { labels }); },
      onBlur: render,
    });
    row.append(view, more);
    if (showRepoControls) {
      row.append(createIssueWorkspaceLabel(issueWorkspaceTargets(issue, context), 'issues-sidebar__workspace', value.workspaceFilter, (filter) => {
        setWorkspaceFilter(value, filter);
        root?.querySelector<HTMLButtonElement>('[data-add-filter]')?.focus();
      }));
    }
    row.append(labels);
    row.dataset.status = issue.status;
    return row;
  });
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'issues-sidebar__empty';
    empty.textContent = value.query.trim() || value.workspaceFilter || Object.keys(value.properties).length ? 'No matching issues. Remove a filter or change your search.' : value.filter === 'closed' ? 'No closed issues in this workspace.' : value.filter === 'all' ? 'No issues yet. Capture one above.' : 'No open issues. Capture one above.';
    list.replaceChildren(empty);
  } else {
    const groups: HTMLElement[] = [];
    const statuses = [...new Set([...sortedStatuses(taxonomy).map((entry) => entry.id), ...issues.map((issue) => issue.status)])];
    for (const statusId of statuses) {
      const members = rows.filter((row) => row.dataset.status === statusId);
      if (!members.length) continue;
      const heading = document.createElement('h3');
      heading.className = 'issues-sidebar__group';
      heading.textContent = taxonomy.statuses.find((entry) => entry.id === statusId)?.label ?? statusId;
      const total = document.createElement('span');
      total.textContent = String(members.length);
      heading.appendChild(total);
      groups.push(heading, ...members);
    }
    list.replaceChildren(...groups);
  }
  list.scrollTop = scroll;
  if (focusId) [...list.querySelectorAll<HTMLButtonElement>('[data-issue-id]')].find((node) => node.dataset.issueId === focusId)?.focus();
}

async function createIssue(expandInBackground = false): Promise<void> {
  if (busy || !state().draft.title.trim()) return;
  const value = state();
  const workspace = currentWorkspace;
  const workspacePath = getWorkspacePath();
  busy = true;
  feedback.textContent = '';
  syncCapture();
  try {
    if (!isIssuesStoreLoaded() || isIssuesStoreRecovering()) throw new Error('Issues are still loading');
    if (value.pendingId && !findIssueById(value.pendingId)) value.pendingId = undefined;
    if (!value.pendingId) {
      value.pendingId = addIssue(
        { ...value.draft, workspacePath, source: 'user' },
        undefined,
        { deferGithubAutoSync: expandInBackground },
      ).id;
    }
    saveDraft(value, workspace);
    await saveIssuesNow();
    const id = value.pendingId;
    while (value.files.length) {
      const stored = await uploadIssueAttachment(id, value.files[0]);
      if (!stored) throw new Error('Attachments need the local server.');
      if (!addIssueAttachment(id, stored)) throw new Error('Could not attach file to this issue.');
      value.files.shift();
      if (currentWorkspace === workspace) renderDraftFiles();
      await saveIssuesNow();
    }
    value.pendingId = undefined;
    value.draft = { title: '' };
    saveDraft(value, workspace);
    if (currentWorkspace === workspace) {
      input.value = '';
      feedback.textContent = expandInBackground ? `Created ${id}. Expanding in the background.` : `Created ${id}`;
      render();
    }
    if (expandInBackground) {
      void import('./issues-expand').then((m) => m.expandCreatedIssueInBackground(id)).catch((error) => {
        releaseGithubSyncedFieldWrites(id);
        showToast(error instanceof Error ? error.message : `Could not expand ${id}`, 'error');
      });
    }
  } catch (error) {
    // Saving failed before expansion started: let the card sync as usual.
    if (value.pendingId) releaseGithubSyncedFieldWrites(value.pendingId);
    if (currentWorkspace === workspace) {
      feedback.textContent = `${error instanceof Error ? error.message : 'Could not save this issue.'} Retry save to keep it without creating a duplicate.`;
    }
  } finally {
    busy = false;
    syncCapture();
    if (currentWorkspace === workspace) input.focus();
  }
}

function mount(host: HTMLElement): void {
  if (root === host && host.childElementCount) return;
  detailController?.dispose();
  detailController = null;
  mountedDetailId = undefined;
  if (root !== host) root?.replaceChildren();
  root = host;
  root.innerHTML = `<div class="issues-sidebar__list-view">
    <form class="issues-sidebar__capture">
      <label for="issuesSidebarDraft">New issue</label>
      <textarea id="issuesSidebarDraft" rows="3" placeholder="Describe the issue…" aria-describedby="issuesSidebarDropHint issuesSidebarFeedback"></textarea>
      <p id="issuesSidebarDropHint" class="issues-sidebar__drop-hint">Drop or paste images and files · up to 12 MB each</p>
      <div data-draft-files aria-label="Pending attachments" hidden></div>
      <div class="issues-sidebar__actions"><button type="button" data-expand>Expand</button><button type="submit" data-create>Create</button></div>
      <p id="issuesSidebarFeedback" class="issues-sidebar__feedback" role="status" aria-live="polite"></p>
    </form>
    <div class="issues-sidebar__filters"><select aria-label="Filter issues"><option value="open">Open</option><option value="all">All</option><option value="closed">Closed</option></select><button type="button" data-add-filter class="issues-filter-chip issues-filter-chip--add" aria-haspopup="menu">Filter</button>
      <select aria-label="Sort issues" data-workspace-sort hidden><option value="newest">Newest first</option><option value="asc">Workspace A–Z</option><option value="desc">Workspace Z–A</option></select><span data-count class="issues-sidebar__meta" role="status"></span>
      <div data-filter-chips class="issues-sidebar__filter-chips" aria-label="Active issue filters" hidden></div>
      <input type="search" placeholder="Search issues…" aria-label="Search issues by title or ID">
    </div>
    <div class="issues-sidebar__list" aria-label="Issues"></div>
    <button type="button" class="issues-sidebar__all">View all issues →</button>
  </div><div class="issues-sidebar__detail" hidden>
    <div class="issues-sidebar__detail-toolbar"></div>
    <div class="issues-sidebar__detail-host" aria-label="Issue detail"></div>
  </div>`;
  input = root.querySelector('textarea')!;
  createButton = root.querySelector('[data-create]')!;
  expandButton = root.querySelector('[data-expand]')!;
  expandButton.title = 'Create the issue and expand it in the background';
  list = root.querySelector('.issues-sidebar__list')!;
  detail = root.querySelector('.issues-sidebar__detail')!;
  const toolbar = detail.querySelector('.issues-sidebar__detail-toolbar')!;
  toolbar.append(button('‹ Back', backToList), button('Open in Issues', () => {
    const id = state().selectedId;
    if (id) void editIssue(id);
  }));
  detail.addEventListener('focusout', () => {
    setTimeout(() => { if (isIssuesViewActive() && state().selectedId) render(); }, 0);
  });
  feedback = root.querySelector('.issues-sidebar__feedback')!;
  count = root.querySelector('[data-count]')!;
  const addFilter = root.querySelector<HTMLButtonElement>('[data-add-filter]')!;
  addFilter.addEventListener('click', () => openFilterMenu(addFilter));
  bindCaptureFileDrop(root.querySelector('form')!);
  input.addEventListener('paste', (event) => {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files = Array.from(clipboard.files);
    if (!files.length) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    if (busy || state().pendingId) return;
    queueCaptureFiles(files);
  });
  root.querySelector('form')!.addEventListener('submit', (event) => { event.preventDefault(); void createIssue(); });
  expandButton.addEventListener('click', () => { void createIssue(true); });
  input.addEventListener('input', () => {
    state().draft = { ...state().draft, ...splitQuickIssue(input.value) };
    saveDraft();
    syncCapture();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      void createIssue();
    }
  });
  root.querySelector('select')!.addEventListener('change', (event) => {
    state().filter = (event.target as HTMLSelectElement).value as SidebarIssueFilter;
    render();
  });
  root.querySelector('[data-workspace-sort]')!.addEventListener('change', (event) => {
    const direction = (event.target as HTMLSelectElement).value;
    state().workspaceSort = direction === 'asc' || direction === 'desc' ? direction : undefined;
    list.scrollTop = 0;
    render();
  });
  root.querySelector('input')!.addEventListener('input', (event) => {
    state().query = (event.target as HTMLInputElement).value;
    render();
  });
  root.querySelector('.issues-sidebar__all')!.addEventListener('click', () => {
    void import('../os/router').then((m) => m.launchApp('issues'));
  });
  if (!subscribed) {
    subscribed = true;
    const refresh = () => { if (isIssuesViewActive()) render(); };
    subscribeIssuesChanges(refresh);
    subscribeIssuesTaxonomyChanges(refresh);
    subscribeWorkspaceFolders(() => {
      refresh();
      const workspacePath = getWorkspacePath();
      if (workspacePath && isIssuesViewActive() && currentWorkspace === sidebarWorkspaceKey(workspacePath)) void loadRepos(workspacePath);
    });
  }
}

export async function openIssuesSidebar(): Promise<void> {
  if (requestGraphiteSurface('issues', 'show')) return;
  closeGitSidePanel();
  setIssuesSidebarActive(true);
  patchFilePanelState({ fileSidebarCollapsed: false });
  if (isMobileLayout()) openMobileFileSidebar();
  applyFileSidebarVisuals();
  const host = document.getElementById('issuesSidebarRoot');
  if (host) await showIssues(host);
}

export function showWorkspaceIssues(host: HTMLElement, resetList = false): Promise<void> {
  return showIssues(host, resetList || root !== host || currentWorkspace !== sidebarWorkspaceKey(getWorkspacePath()));
}

async function showIssues(host: HTMLElement, showAll = false): Promise<void> {
  const workspacePath = getWorkspacePath();
  const workspace = sidebarWorkspaceKey(workspacePath);
  const switchedWorkspace = workspace !== currentWorkspace;
  if (switchedWorkspace) {
    detailController?.closeIssueDetail();
    mountedDetailId = undefined;
  }
  currentWorkspace = workspace;
  mount(host);
  const value = state();
  if (showAll) {
    value.filter = 'all';
    value.properties = {};
    value.workspaceFilter = undefined;
    value.query = '';
    value.selectedId = undefined;
    value.scrollTop = list.scrollTop = 0;
    detailController?.closeIssueDetail();
    mountedDetailId = undefined;
  }
  if (switchedWorkspace || showAll) {
    host.querySelector<HTMLElement>('.issues-sidebar__list-view')!.hidden = false;
    detail.hidden = true;
    list.replaceChildren();
    count.textContent = '';
  }
  const isCurrent = () => root === host && !host.hidden && currentWorkspace === workspace &&
    sidebarWorkspaceKey(getWorkspacePath()) === workspace;
  if (!detailController) {
    const { createIssueDetailController } = await import('./issues-detail');
    if (!isCurrent()) return;
    detailController ??= createIssueDetailController({
      host: detail.querySelector<HTMLElement>('.issues-sidebar__detail-host')!,
      onClose: backToList,
      onNavigate: viewIssue,
    });
  }
  input.value = draftText(value.draft);
  host.querySelector('select')!.value = value.filter;
  host.querySelector('input')!.value = value.query;
  syncCapture();
  if (!isIssuesStoreLoaded() || isIssuesStoreRecovering()) {
    feedback.textContent = 'Loading issues…';
    createButton.disabled = expandButton.disabled = true;
    loading ??= (async () => {
      await loadIssuesTaxonomyFromStorage();
      await loadIssuesFromStorage();
      if (isIssuesStoreRecovering()) throw new Error('Could not load issues');
    })().finally(() => { loading = null; });
    try { await loading; }
    catch {
      if (isCurrent()) feedback.textContent = 'Could not load issues. Reopen Issues to retry.';
      return;
    }
  }
  if (!isCurrent()) return;
  if (feedback.textContent === 'Loading issues…' || feedback.textContent === 'Could not load issues. Reopen Issues to retry.') {
    feedback.textContent = '';
    syncCapture();
  }
  render();
  if (!workspacePath) return;
  await loadRepos(workspacePath, isCurrent);
}

async function loadRepos(workspacePath: string, isCurrent = () => currentWorkspace === sidebarWorkspaceKey(getWorkspacePath())): Promise<void> {
  const workspace = sidebarWorkspaceKey(workspacePath);
  const repos = await fetchWorkspaceRepos({ workspacePath });
  if (!isCurrent() || currentWorkspace !== workspace || (repoSnapshot.workspace === workspace && repoSnapshot.repos === repos)) return;
  repoSnapshot = { workspace, repos };
  render();
}
