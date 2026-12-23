import '../styles/issues.css';
import { mountIssuePlanPreview } from './issues-plan-preview';
import type { SavedIssuePlan } from '../issues/saved-plan';
import { createIssueChatActivity } from './issues-chat-activity';
import { mountIssueWorkspace, type IssueWorkspaceTab } from './issues-work-panel';
import { issueWorkChat } from '../issues/work-state';
import { runIssueWorkspaceChat } from '../chat/issues/workspace-chat';
import { createIssueExpansionActivity } from './issues-background-activity';
import { expandGitmojiShortcodes } from '../lib/gitmoji-shortcodes.mjs';
import { setAssistantBubbleContent } from '../markdown/renderer';
import {
  appendIssueLinks,
  findIssueById,
  findIssueProject,
  issueCodeRefsEqual,
  listIssues,
  scheduleSaveIssues,
  updateIssue,
} from '../state/issues-store';
import { parseIssueCodeRefPaste } from '../state/issue-code-ref-parse';
import { getWorkspacePath } from '../state/workspace';
import {
  canExpandIssueWithAgent,
} from '../chat/issues/expand-task';
import {
  createIssueExpandButton,
  createIssueExpandUndoButton,
} from './issues-expand-controls';
import {
  canRunIssueWorkflow,
  issueActivityChip,
  issueActivityTarget,
  openIssueActivity,
  runIssueExpandWithAgent,
  openIssuePlanInEditor,
} from '../chat/issues/pipeline';
import { ISSUE_CHAT_ACTIONS, type IssueForegroundChatMode } from '../chat/issues/workflow-seeds';
import { createIssuesWorkflowDropdown, closeIssuesWorkflowMenu } from './issues-workflow-menu';
import { promptIssueChatRunTarget, pickIssueLaunchModel, issueLaunchModelLabel, issueUsesWorktree, toggleIssueWorktree } from './issues-chat-run-target';
import { getChatMirrorBinding, type ChatRunTargetChoice } from '../state/chat-worktree';
import {
  createBranchFromIssue,
  createPrFromIssue,
  detectGhAvailable,
  issueGitRepositories,
  linkCommitToIssue,
  linkGitHubUrlToIssue,
  listIssueCommits,
  openExternalGitUrl,
  openIssueCommitInGitUi,
  resolveGitLinkOpenUrl,
  resolveIssuePrNumber,
} from '../chat/issues/git-actions';
import { listPrReviewsForIssue, subscribePrReviews } from '../state/pr-review-store';
import {
  applyPrReviewToIssue,
  mergeReviewedPr,
  sendPrReviewToBuilder,
} from '../chat/review/review-actions';
import { startPrReview } from '../chat/review/run-pr-review';
import { renderPrReviewPanel } from './pr-review-panel';
import { launchCodeWithChat } from '../os/chat-launch';
import { createCodeRefLinkButton } from './code-ref-link';
import { createIssueEditor, type IssueEditorHandle } from './issue-editor';
import {
  isIssueCommentComposerFocused,
  issueCommentCount,
  renderIssueComments,
} from './issues-comments-section';
import { collectInlineRefs } from '../issues/markdown-inline';
import { formatIssueForClipboard } from '../issues/clipboard';
import { codeRefsExcludingPlan, inferIssuePlanPath } from '../issues/plan-attach';
import { renderIssueAttachments } from './issues-attachments-section';
import { bindIssueDropTarget } from './issue-drop-target';
import {
  canIssueReceiveSubIssues,
  subIssueAddMenuItems,
  subIssueMenuItems,
  unparentIssueFromParent,
} from './issues-sub-issues';
import { listChildIssues } from '../issues/hierarchy';
import {
  fillIssueChatsSection,
  issueChatsMenuItems,
  issueChatsSummary,
} from './issues-chats-section';
import {
  bindGithubSyncButton,
  buildGithubIssueChip,
  clearGithubConflictHost,
  githubSyncEnabled,
  hasGithubSyncConflict,
  registerGithubConflictHost,
} from './issues-github-section';
import { githubLogins, gitLinkDuplicatesGithubIssue } from '../issues/github-sync-plan';
import { githubSyncCaption } from '../issues/github-sync-status';
import { getIssuesGithubMode } from '../state/issues-github';
import { createIssueGithubSyncBadge } from './issues-github-badge';
import { createIssuesLabelsField, isIssuesLabelsFieldFocused } from './issues-labels-field';
import { confirmAndDeleteIssues } from './issues-delete';
import { executeTool } from '../tools/client';
import {
  createIssuePriorityChip,
  createIssueStatusChip,
  createIssueTypeChip,
  resolveIssuePriorityIcon,
  resolveIssueStatusIcon,
  resolveIssueTypeIcon,
} from '../issues/type-icons';
import {
  isReviewStatus,
  sortedPriorities,
  sortedStatuses,
  sortedTypes,
} from '../issues/taxonomy';
import { getIssuesTaxonomySync } from '../state/issues-taxonomy-store';
import { isLocalServerAvailable } from '../tools/config';
import { createIcon } from './icon';
import { worktreeTitle } from '../lib/worktree-title';
import { isMacComposerPlatform } from './composer-shortcuts';
import { createBackToChatButton } from './back-to-chat';
import { returnToChat } from '../os/router';
import {
  createDetailIconButton,
  createDetailRow,
  createDetailTextButton,
  type DetailRowSummaryPart,
} from './issues-detail-section';
import {
  ensureIssuesPeekLayout,
  isIssueDetailSheetExpanded,
  refreshIssuesPeekLayoutChrome,
  resetIssueDetailSheetOnClose,
  setIssueDetailSheetExpanded,
} from './issues-detail-layout';
import { openIssuesContextMenu, type IssuesContextMenuItem } from './issues-context-menu';
import { lookupWorkspaceRepos, repoRemoteSlug } from '../state/workspace-repos';
import { hasSeveralFolders } from '../state/workspace-folders';
import { issueAddedFolder, issueFilePath, issueFolderLabel } from '../issues/workspace-scope';
import { issuePlanLocation } from '../issues/saved-plan';
import { repoDisplayLabel } from './issues-workspace-label';
import { hasShownChild, observeFlag } from './dom-write';
import { issueAssignedRepoIds, issueRepoIds, missingIssueRepoIds, repoQualifiedRef, toggleIssueRepo } from '../issues/repo-scope';
import type {
  IssueCard,
  IssueCodeRef,
  IssueGitLink,
  IssueIssueRef,
  IssuePriority,
  IssueStatus,
  IssueType,
} from '../types';

/** Issue ids currently expanding via issue-writer. */
const expandingIds = new Set<string>();

/** Issue ids with a workflow action in flight (Investigate / Plan / …). */
const workflowBusyIds = new Set<string>();

/** Issue ids with a Git action in flight (branch / PR / link). */
const gitBusyIds = new Set<string>();

/** Last Git error per issue (survives detail re-render). */
const gitErrorByIssueId = new Map<string, string>();

/**
 * Cached `gh` probe. The git menu is built synchronously when it opens, so it
 * reads this instead of awaiting; the first render primes it and repaints.
 */
let ghAvailable: boolean | null = null;

function ghAvailableSync(): boolean {
  return ghAvailable !== false;
}

function primeGhAvailable(): void {
  if (ghAvailable !== null || !isLocalServerAvailable()) return;
  void detectGhAvailable().then((ok) => {
    if (ghAvailable === ok) return;
    ghAvailable = ok;
  });
}

export interface IssueDetailMountOptions {
  host: HTMLElement;
  onClose: () => void;
  onNavigate: (issueId: string) => void;
  onOpenInIssues?: (issueId: string) => void;
  workspaceTabs?: boolean;
  onPlanChange?: (plan: SavedIssuePlan | null) => void;
}

export interface IssueDetailNavigation {
  issueIds: () => string[];
  onNavigate: (issueId: string) => void;
}

const mountedDetailRefreshes = new Set<() => void>();

/** Independent selection and editor lifecycle for each Issues surface. */
export function createIssueDetailController(options?: IssueDetailMountOptions) {
  let selectedIssueId: string | undefined;
  let detailHost: HTMLElement | null = null;
  /** Live peek editor; flushed before remount so innerHTML cannot drop the body. */
  let detailEditor: IssueEditorHandle | null = null;
  /** Guards flush → store emit → refresh from rebuilding the panel mid-paint. */
  let paintingDetail = false;
  const workspaceTabs = new Map<string, IssueWorkspaceTab>();
  const launchDrafts = new Map<string, string>();
  /** Inline launch feedback; failures stay visible beside the Start button. */
  const launchStatus = new Map<string, { text: string; error?: boolean }>();
  let planPreview: ReturnType<typeof mountIssuePlanPreview> | undefined;
  let workspacePanel: ReturnType<typeof mountIssueWorkspace> | undefined;
  let navigation: IssueDetailNavigation | undefined;

  function setIssueDetailNavigation(next: IssueDetailNavigation): void {
    navigation = next;
  }

  function navigateIssueDetail(delta: -1 | 1): boolean {
    if (!selectedIssueId || !navigation) return false;
    const ids = [...new Set(navigation.issueIds())];
    const index = ids.indexOf(selectedIssueId);
    const next = index >= 0 ? ids[index + delta] : undefined;
    if (!next) return false;
    const tab = workspaceTabs.get(selectedIssueId);
    if (tab) workspaceTabs.set(next, tab);
    navigation.onNavigate(next);
    const control = detailHost?.querySelector<HTMLButtonElement>(`[data-issue-step="${delta}"]`);
    if (control && !control.disabled) control.focus({ preventScroll: true });
    else detailHost?.focus({ preventScroll: true });
    return true;
  }

  const unsubscribeReviews = subscribePrReviews(() => {
    if (selectedIssueId) refreshIssueDetailIfOpen();
  });

  // ── Host ─────────────────────────────────────────────────────────────────────

  function showIssuesToast(message: string, kind: 'success' | 'error' = 'success'): void {
    void import('./toast').then((m) => m.showToast(message, kind));
  }

  /** Copy the whole card — fields, description, links, comments — as Markdown. */
  async function copyIssueDetailsToClipboard(issue: IssueCard): Promise<void> {
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) {
      showIssuesToast('Clipboard is not available here', 'error');
      return;
    }
    const text = formatIssueForClipboard(issue, {
      taxonomy: getIssuesTaxonomySync(),
      projectName: issue.projectId ? findIssueProject(issue.projectId)?.name : undefined,
      children: listChildIssues(issue.id, listIssues()),
    });
    try {
      await clipboard.writeText(text);
      showIssuesToast(`Copied ${issue.id}`, 'success');
    } catch {
      showIssuesToast('Could not copy the issue', 'error');
    }
  }

  function ensureDetailHost(): HTMLElement | null {
    if (options) {
      detailHost = options.host;
      return detailHost;
    }
    const body = document.querySelector('#issuesView .issues-body');
    if (!body) return null;
    let host = document.getElementById('issuesDetailHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'issuesDetailHost';
      host.className = 'issues-detail-host';
      host.setAttribute('aria-label', 'Issue detail');
      body.appendChild(host);
    }
    detailHost = host;
    ensureIssuesPeekLayout(host, () => {
      closeIssueDetail();
      void import('./issues-page').then((m) => m.setIssuesRouteHash('#/app/issues'));
    });
    return host;
  }

  /** Currently open detail issue id (if any). */
  function getSelectedIssueId(): string | undefined {
    return selectedIssueId;
  }

  /** True when focus is inside peek chrome that a remount would wipe. */
  function isIssuesDetailEditing(): boolean {
    const active = document.activeElement;
    if (!active || typeof (active as { closest?: unknown }).closest !== 'function') {
      return false;
    }
    if (!detailHost?.contains(active)) return false;
    if (isIssuesLabelsFieldFocused()) return true;
    if (isIssueCommentComposerFocused()) return true;
    const el = active as HTMLElement;
    return Boolean(
      el.closest('.issues-detail__title') ||
        el.closest('.issues-detail__github-owners') ||
        el.closest('.issues-detail__desc-wrap') ||
        el.closest('.mn-editor') ||
        el.closest('.issues-detail__add-code') ||
        el.closest('.issues-work-field') ||
        el.closest('.issues-work-chat__composer'),
    );
  }

  /** Whether an expand run is in flight for this issue. */
  function isIssueExpanding(issueId: string): boolean {
    return expandingIds.has(issueId);
  }

  function syncDetailLayoutClass(open: boolean): void {
    if (options) return;
    const root = document.getElementById('issuesView');
    root?.classList.toggle('has-detail', open);
    root?.querySelector('.issues-shell')?.classList.toggle('is-detail', open);
  }

  /** Flush and drop the peek editor while its DOM is still mounted. */
  function teardownDetailEditor(): void {
    planPreview?.dispose();
    planPreview = undefined;
    const editor = detailEditor;
    detailEditor = null;
    editor?.destroy();
  }

  /** Close the detail panel and clear selection. */
  function closeIssueDetail(): void {
    workspacePanel?.dispose();
    workspacePanel = undefined;
    const id = selectedIssueId;
    selectedIssueId = undefined;
    teardownDetailEditor();
    if (id) {
      void import('../state/issues-github-auto').then((mod) => {
        mod.flushIssueGithubAutoSync(id);
      });
      clearGithubConflictHost(id, detailHost ?? undefined);
    }
    const host = detailHost ?? (options ? options.host : document.getElementById('issuesDetailHost'));
    if (host) {
      host.classList.remove('is-open');
      host.querySelector('.issues-detail')?.remove();
    }
    if (!options) {
      resetIssueDetailSheetOnClose();
      refreshIssuesPeekLayoutChrome();
      syncDetailLayoutClass(false);
    }
  }

  /** Delete the open issue after confirmation. */
  async function deleteIssueFromDetail(issueId: string): Promise<void> {
    const { deletedIds } = await confirmAndDeleteIssues([issueId]);
    if (!deletedIds.includes(issueId)) return;
    closeIssueDetail();
    if (options) {
      options.onClose();
      return;
    }
    void import('./issues-page').then((m) => {
      m.setIssuesRouteHash('#/app/issues');
      m.renderIssuesPanel();
    });
  }

  /** Open (or refresh) the detail slide-over for an issue id. */
  function openIssueDetail(issueId: string): void {
    const issue = findIssueById(issueId);
    if (!issue) {
      closeIssueDetail();
      options?.onClose();
      return;
    }
    const wasOpen = Boolean(selectedIssueId);
    const sameIssue = selectedIssueId === issue.id;
    if (!sameIssue) teardownDetailEditor();
    selectedIssueId = issue.id;
    const host = ensureDetailHost();
    if (!host) return;
    syncDetailLayoutClass(true);
    host.classList.add('is-open');
    host.setAttribute('aria-label', `Issue ${issue.id}: ${issue.title}`);
    const scrollTop = sameIssue ? host.querySelector('.issues-detail__scroll:not([hidden])')?.scrollTop ?? 0 : 0;
    renderIssueDetail(host, issue);
    const scroll = host.querySelector('.issues-detail__scroll:not([hidden])');
    if (scroll) scroll.scrollTop = scrollTop;
    if (!options) refreshIssuesPeekLayoutChrome();
    if (!options && !wasOpen) host.focus({ preventScroll: true });
  }

  /** Re-render detail if the selected issue is still open. */
  function refreshIssueDetailIfOpen(): void {
    if (!selectedIssueId || paintingDetail) return;
    closeIssuesWorkflowMenu();
    openIssueDetail(selectedIssueId);
  }

  // ── Refs ─────────────────────────────────────────────────────────────────────

  /** Capture a short snippet for a code ref via read_file_range when possible. */
  async function captureSnippetForRef(ref: IssueCodeRef): Promise<string | undefined> {
    if (ref.snippet?.trim()) return ref.snippet;
    if (ref.startLine == null) return undefined;
    const start = ref.startLine;
    const end = ref.endLine ?? start;
    try {
      const raw = (
        await executeTool('read_file_range', {
          path: ref.path,
          start_line: start,
          end_line: Math.min(end, start + 40),
        })
      ).content;
      if (typeof raw !== 'string' || raw.startsWith('Error:')) return undefined;
      const body = raw
        .split('\n')
        .map((line) => line.replace(/^\s*\d+:\s?/, ''))
        .join('\n')
        .trim();
      return body.slice(0, 2000) || undefined;
    } catch {
      return undefined;
    }
  }

  async function addCodeRefFromPaste(issueId: string, paste: string): Promise<void> {
    const parsed = parseIssueCodeRefPaste(paste);
    if (parsed.ok === false) {
      void import('./toast').then((m) => m.showToast(parsed.error, 'error'));
      return;
    }
    const snippet = await captureSnippetForRef(parsed.ref);
    const ref: IssueCodeRef = snippet ? { ...parsed.ref, snippet } : parsed.ref;
    appendIssueLinks(issueId, { codeRefs: [ref] });
    scheduleSaveIssues();
    refreshIssueDetailIfOpen();
  }

  function removeCodeRefFromIssue(issueId: string, ref: IssueCodeRef): void {
    const issue = findIssueById(issueId);
    if (!issue?.codeRefs?.length) return;
    const next = issue.codeRefs.filter((entry) => !issueCodeRefsEqual(entry, ref));
    if (next.length === issue.codeRefs.length) return;
    updateIssue(issueId, { codeRefs: next });
    scheduleSaveIssues();
    refreshIssueDetailIfOpen();
  }

  /** Unlink a plan markdown path from the issue (does not delete the file). */
  function removePlanFromIssue(issueId: string, planPath: string): void {
    const issue = findIssueById(issueId);
    if (!issue) return;
    const hadExplicitPlan = Boolean(issue.planPath?.trim());
    const nextCodeRefs = codeRefsExcludingPlan(issue.codeRefs ?? [], planPath);
    const codeRefsChanged = nextCodeRefs.length !== (issue.codeRefs?.length ?? 0);
    if (!hadExplicitPlan && !codeRefsChanged) return;
    const patch: Parameters<typeof updateIssue>[1] = {};
    if (hadExplicitPlan) patch.planPath = '';
    if (codeRefsChanged) patch.codeRefs = nextCodeRefs;
    updateIssue(issueId, patch);
    scheduleSaveIssues();
    refreshIssueDetailIfOpen();
  }

  // ── Chrome ───────────────────────────────────────────────────────────────────

  function formatTs(ts: number): string {
    try {
      return new Date(ts).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  }

  /**
   * Headless section for the two blocks that carry no label: the description
   * (it is the page) and the meta footer (it is a caption). Everything else
   * uses the rail vocabulary in `issues-detail-section.ts`.
   */
  function section(variant: 'document' | 'meta'): { section: HTMLElement; body: HTMLElement } {
    const sectionEl = document.createElement('section');
    sectionEl.className = `issues-detail__section issues-detail__section--${variant}`;
    const body = document.createElement('div');
    body.className = 'issues-detail__section-body';
    sectionEl.appendChild(body);
    return { section: sectionEl, body };
  }

  /** Icon button used for Close and the more menu — 28px visual, 44px on coarse pointers. */
  function detailIconButton(
    label: string,
    iconName: 'close' | 'more' | 'expand' | 'arrowUp' | 'arrowDown' | 'edit' | 'externalLink',
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'issues-detail__icon-btn';
    btn.setAttribute('aria-label', label);
    btn.title = label;
    if (iconName === 'arrowUp' || iconName === 'arrowDown') {
      const arrow = document.createElement('span');
      arrow.className = 'issues-detail__step-arrow';
      if (iconName === 'arrowDown') arrow.classList.add('is-next');
      arrow.setAttribute('aria-hidden', 'true');
      btn.appendChild(arrow);
    } else {
      btn.appendChild(createIcon(iconName, { size: 16 }));
    }
    return btn;
  }

  /** Make a list-style chip a keyboard-openable property control. */
  function bindPropertyChip(
    chip: HTMLElement,
    ariaLabel: string,
    open: (anchor: HTMLElement) => void,
  ): void {
    chip.classList.add('issues-detail__prop');
    chip.setAttribute('role', 'button');
    chip.setAttribute('tabindex', '0');
    chip.setAttribute('aria-haspopup', 'menu');
    chip.setAttribute('aria-label', ariaLabel);
    chip.appendChild(
      createIcon('chevronDown', { size: 10, className: 'issues-detail__prop-chevron' }),
    );
    const show = (): void => open(chip);
    chip.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      show();
    });
    chip.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      show();
    });
  }

  function openDetailPropertyMenu(
    anchor: HTMLElement,
    label: string,
    items: Array<{ id: string; label: string; iconClass?: string }>,
    onPick: (id: string) => void,
  ): void {
    openIssuesContextMenu({
      anchor,
      restoreFocus: anchor,
      label,
      items: items.map((item) => ({
        id: item.id,
        label: item.label,
        iconClass: item.iconClass,
        onSelect: () => onPick(item.id),
      })),
    });
  }

  function createDetailStatusChip(status: IssueStatus): HTMLElement {
    const taxonomy = getIssuesTaxonomySync();
    const item = taxonomy.statuses.find((entry) => entry.id === status);
    return createIssueStatusChip(status, item);
  }

  function createDetailPriorityChip(priority: IssuePriority): HTMLElement {
    const taxonomy = getIssuesTaxonomySync();
    const item = taxonomy.priorities.find((entry) => entry.id === priority);
    return createIssuePriorityChip(priority, item);
  }

  /** Input + submit used by code links and git paste rows. */
  function buildAddRow(
    input: HTMLInputElement,
    button: HTMLButtonElement,
    extraClass?: string,
  ): HTMLElement {
    const addRow = document.createElement('div');
    addRow.className = extraClass
      ? `issues-detail__add-code ${extraClass}`
      : 'issues-detail__add-code';
    addRow.append(input, button);
    return addRow;
  }

  // ── Description ──────────────────────────────────────────────────────────────

  /** Description: the WYSIWYG editor over canonical markdown. */
  function buildDescriptionSection(issue: IssueCard): HTMLElement {
    const descSection = section('document');
    const heading = document.createElement('div');
    heading.className = 'issues-detail__zone-head';
    const caption = document.createElement('h3');
    caption.className = 'issues-detail__section-title';
    caption.textContent = 'Description';
    const edit = detailIconButton('Edit description', 'edit');
    edit.addEventListener('click', () => host.querySelector<HTMLElement>('[contenteditable="true"]')?.focus());
    heading.append(caption, edit);
    descSection.section.prepend(heading);
    const host = document.createElement('div');
    host.className = 'issues-detail__desc-wrap';

    let lastCommitted = findIssueById(issue.id)?.description ?? issue.description;

    detailEditor = createIssueEditor(host, {
      value: lastCommitted,
      issueId: issue.id,
      placeholder: 'Describe the problem. / for blocks, # for issues, @ for files.',
      onChange: (markdown) => {
        if (markdown === lastCommitted) return;
        lastCommitted = markdown;
        updateIssue(issue.id, { description: markdown });
        syncDescriptionRefs(issue.id, markdown);
        scheduleSaveIssues();
      },
    });

    descSection.body.appendChild(host);
    return descSection.section;
  }

  /** Turn `#KEY-12` and `@path:12-34` in the body into real links. */
  function syncDescriptionRefs(issueId: string, markdown: string): void {
    const refs = collectInlineRefs(markdown);
    if (refs.issueIds.length === 0 && refs.codeRefs.length === 0) return;

    appendIssueLinks(issueId, {
      issueRefs: refs.issueIds
        .filter((id) => id !== issueId && findIssueById(id))
        .map((id) => ({ issueId: id, kind: 'related' as const, addedAt: Date.now() })),
      codeRefs: refs.codeRefs,
    });
  }

  /** Build the detail panel DOM for one issue. */
  function renderIssueDetail(host: HTMLElement, issue: IssueCard): void {
    if (paintingDetail) return;
    paintingDetail = true;
    try {
      workspacePanel?.dispose();
      workspacePanel = undefined;
      teardownDetailEditor();
      host.querySelector('.issues-detail')?.remove();

    const panel = document.createElement('div');
    panel.className = 'issues-detail';
    panel.dataset.issueId = issue.id;

    const sticky = document.createElement('div');
    sticky.className = 'issues-detail__sticky';

    const header = document.createElement('header');
    header.className = 'issues-detail__header';
    if (!options) {
      const back = createBackToChatButton(() => {
        closeIssueDetail();
        void returnToChat();
      });
      back.classList.add('issues-detail__back-to-chat');
      header.append(back);
    }

    // The id is the thing people paste into a commit or a chat; make it one click.
    const idEl = document.createElement('button');
    idEl.type = 'button';
    idEl.className = 'issues-detail__id';
    idEl.textContent = issue.id;
    idEl.title = `Copy ${issue.id}`;
    idEl.setAttribute('aria-label', `Copy issue id ${issue.id}`);
    idEl.appendChild(createIcon('copy', { size: 11, className: 'issues-detail__id-copy' }));
    idEl.addEventListener('click', () => {
      const clipboard = navigator.clipboard;
      if (!clipboard?.writeText) return;
      void clipboard.writeText(issue.id).then(
        () => showIssuesToast(`Copied ${issue.id}`, 'success'),
        () => showIssuesToast('Could not copy the issue id', 'error'),
      );
    });

    const headerActions = document.createElement('div');
    headerActions.className = 'issues-detail__header-actions';

    const moreBtn = detailIconButton('Issue actions', 'more');
    moreBtn.classList.add('issues-detail__more');
    moreBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      openIssuesContextMenu({
        anchor: moreBtn,
        restoreFocus: moreBtn,
        label: 'Issue actions',
        items: [
          {
            id: 'copy-issue',
            label: 'Copy issue',
            hint: 'Copy every field, link, and comment as Markdown',
            onSelect: () => {
              void copyIssueDetailsToClipboard(issue);
            },
          },
          ...subIssueMenuItems(issue).map((item, index) =>
            index === 0 ? { ...item, separatorBefore: true } : item,
          ),
          ...(options?.workspaceTabs === false ? [] : (['Work', 'Chat', 'Activity'] as const).map((tab, index) => ({
            id: `issue-view-${tab.toLowerCase()}`,
            label: `View ${tab.toLowerCase()}`,
            separatorBefore: index === 0,
            onSelect: () => workspacePanel?.select(tab),
          }))),
          {
            id: 'delete',
            label: 'Delete issue',
            danger: true,
            separatorBefore: true,
            onSelect: () => {
              void deleteIssueFromDetail(issue.id);
            },
          },
        ],
      });
    });

    const layoutBtn = detailIconButton('Maximize issue panel', 'expand');
    layoutBtn.classList.add('issues-detail__layout-expand');
    layoutBtn.setAttribute('aria-pressed', isIssueDetailSheetExpanded() ? 'true' : 'false');
    layoutBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      setIssueDetailSheetExpanded(!isIssueDetailSheetExpanded());
    });

    const closeBtn = detailIconButton('Close issue detail', 'close');
    closeBtn.classList.add('issues-detail__close');
    closeBtn.addEventListener('click', () => {
      closeIssueDetail();
      if (options) options.onClose();
      else void import('./issues-page').then((m) => m.setIssuesRouteHash('#/app/issues'));
    });

    if (!options) {
      const nav = document.createElement('nav');
      nav.className = 'issues-detail__navigation';
      nav.setAttribute('aria-label', 'Browse issues');
      const ids = [...new Set(navigation?.issueIds() ?? [])];
      const index = ids.indexOf(issue.id);
      const position = document.createElement('span');
      position.className = 'issues-detail__position';
      position.setAttribute('role', 'status');
      position.setAttribute('aria-label', index < 0 ? 'Issue outside the current list' : `Issue ${index + 1} of ${ids.length}`);
      position.textContent = index < 0 ? '' : `${index + 1} / ${ids.length}`;
      nav.appendChild(position);
      for (const delta of [-1, 1] as const) {
        const button = detailIconButton(delta < 0 ? 'Previous issue (↑)' : 'Next issue (↓)', delta < 0 ? 'arrowUp' : 'arrowDown');
        button.dataset.issueStep = String(delta);
        button.setAttribute('aria-keyshortcuts', delta < 0 ? 'ArrowUp' : 'ArrowDown');
        button.disabled = index < 0 || !ids[index + delta];
        button.addEventListener('click', () => navigateIssueDetail(delta));
        nav.appendChild(button);
      }
      headerActions.appendChild(nav);
    }
    headerActions.append(createIssueExpandUndoButton(issue), createIssueExpandButton(issue, 'peek'), moreBtn);
    if (options?.onOpenInIssues) {
      const openButton = detailIconButton('Open in Issues', 'externalLink');
      openButton.addEventListener('click', () => options.onOpenInIssues?.(issue.id));
      headerActions.append(openButton);
    }
    if (!options) headerActions.append(layoutBtn);
    headerActions.append(closeBtn);
    const breadcrumb = document.createElement('span');
    breadcrumb.className = 'issues-detail__breadcrumb';
    breadcrumb.append(createIcon('appIssues', { size: 16 }), document.createTextNode('Issues /'));
    const identity = document.createElement('div');
    identity.className = 'issues-detail__identity';
    identity.appendChild(idEl);
    header.append(breadcrumb, identity);
    const githubBadge = createIssueGithubSyncBadge(
      issue, getIssuesGithubMode() === 'mirror', hasGithubSyncConflict(issue.id),
    );
    if (githubBadge) identity.appendChild(githubBadge);
    header.appendChild(headerActions);
    sticky.appendChild(header);

    const titleInput = document.createElement('textarea');
    titleInput.rows = 1;
    titleInput.className = 'issues-detail__title';
    titleInput.value = issue.title;
    titleInput.setAttribute('aria-label', 'Issue title');
    titleInput.addEventListener('change', () => {
      const next = titleInput.value.replace(/\s*\r?\n\s*/g, ' ').trim();
      if (next && next !== issue.title) updateIssue(issue.id, { title: next });
      else titleInput.value = issue.title;
    });
    titleInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        titleInput.blur();
      }
    });
    const titleHeading = document.createElement('h2');
    titleHeading.className = 'visually-hidden';
    titleHeading.textContent = issue.title;
    sticky.append(titleHeading, titleInput);

    const props = document.createElement('div');
    props.className = 'issues-detail__props';
    const taxonomy = getIssuesTaxonomySync();

    const typeChip = createIssueTypeChip(
      issue.type,
      taxonomy.types.find((entry) => entry.id === issue.type),
      { labeled: true },
    );
    bindPropertyChip(typeChip, `Type: ${typeChip.title || issue.type}`, (anchor) => {
      openDetailPropertyMenu(
        anchor,
        'Type',
        sortedTypes(taxonomy).map((entry) => ({
          id: entry.id,
          label: entry.label,
          iconClass: resolveIssueTypeIcon(entry.id, entry),
        })),
        (id) => updateIssue(issue.id, { type: id as IssueType }),
      );
    });

    const statusChip = createDetailStatusChip(issue.status);
    bindPropertyChip(statusChip, `Status: ${statusChip.title || issue.status}`, (anchor) => {
      openDetailPropertyMenu(
        anchor,
        'Status',
        sortedStatuses(taxonomy).map((entry) => ({
          id: entry.id,
          label: entry.label,
          iconClass: resolveIssueStatusIcon(entry.id, entry),
        })),
        (id) => updateIssue(issue.id, { status: id as IssueStatus }),
      );
    });

    const priorityChip = createDetailPriorityChip(issue.priority);
    bindPropertyChip(
      priorityChip,
      `Priority: ${priorityChip.textContent || issue.priority}`,
      (anchor) => {
        openDetailPropertyMenu(
          anchor,
          'Priority',
          sortedPriorities(taxonomy).map((entry) => ({
            id: entry.id,
            label: entry.label,
            iconClass: resolveIssuePriorityIcon(entry.id, entry),
          })),
          (id) => updateIssue(issue.id, { priority: id as IssuePriority }),
        );
      },
    );

    for (const [label, chip] of [
      ['Status', statusChip],
      ['Type', typeChip],
      ['Priority', priorityChip],
    ] as const) {
      const property = document.createElement('div');
      property.className = 'issues-detail__property';
      const caption = document.createElement('span');
      caption.className = 'issues-detail__property-label';
      caption.textContent = label;
      property.append(caption, chip);
      props.appendChild(property);
    }

    if (issue.github || getIssuesGithubMode() === 'mirror') {
      const row = document.createElement('label');
      row.className = 'issues-detail__property';
      const caption = document.createElement('span');
      caption.className = 'issues-detail__property-label';
      caption.textContent = 'GitHub assignees';
      const owners = document.createElement('input');
      owners.className = 'issues-detail__prop issues-detail__github-owners';
      owners.setAttribute('aria-label', 'GitHub assignees');
      owners.placeholder = '@username';
      owners.spellcheck = false;
      owners.autocomplete = 'off';
      const original = (issue.githubAssignees ?? []).map(name => '@' + name).join(', ');
      owners.value = original;
      owners.title = (original ? original + ' · ' : '') + 'Separate GitHub usernames with commas. Clear to unassign on sync.';
      owners.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === 'Escape') owners.value = original;
        owners.blur();
      });
      owners.addEventListener('blur', () => {
        if (owners.value === original) return;
        try {
          const names = githubLogins(owners.value);
          updateIssue(issue.id, { githubAssignees: names });
          refreshIssueDetailIfOpen();
        } catch (error) {
          owners.value = original;
          showIssuesToast(error instanceof Error ? error.message : 'Invalid GitHub username', 'error');
        }
      });
      row.append(caption, owners);
      props.append(row);
    }

    const labelsField = createIssuesLabelsField({
      issueId: issue.id,
      labels: issue.labels,
      severity: issue.severity,
      variant: 'detail',
      onChange: (labels) => {
        updateIssue(issue.id, { labels });
      },
      onBlur: () => refreshIssueDetailIfOpen(),
    });
    const footer = document.createElement('div');
    footer.className = 'issues-detail__footer';
    const activity = document.createElement('div');
    activity.className = 'issues-detail__run-state';
    activity.append(createIssueExpansionActivity(issue.id, issue.workspacePath), createIssueChatActivity(issue));
    // Issue CSS hides the run state, and an otherwise empty footer, until an activity in it shows.
    observeFlag(activity, 'data-shown', hasShownChild);
    footer.appendChild(activity);
    sticky.appendChild(footer);
    panel.appendChild(sticky);

    const scroll = document.createElement('div');
    // `--doc` tells this scroll from the work panel's for CSS without a `:not()` inside `:has()`.
    scroll.className = 'issues-detail__scroll issues-detail__scroll--doc';

    // The action and property rail sits beside the document on wide panels;
    // narrow surfaces keep the same controls in the stacked detail view.
    const doc = document.createElement('div');
    doc.className = 'issues-detail__doc';

    const parentLine = buildParentLine(issue);
    if (parentLine) doc.appendChild(parentLine);
    doc.appendChild(buildDescriptionSection(issue));
    planPreview = mountIssuePlanPreview(doc, options?.onPlanChange);
    planPreview.update(issue);

    const rail = document.createElement('div');
    rail.className = 'issues-detail__rail';
    const railHeading = (label: string): HTMLElement => {
      const heading = document.createElement('h3');
      heading.className = 'issues-detail__rail-heading';
      heading.textContent = label;
      return heading;
    };
    const properties = document.createElement('section');
    properties.className = 'issues-detail__properties';
    properties.setAttribute('aria-label', 'Issue properties');
    const labelsCaption = document.createElement('span');
    labelsCaption.className = 'issues-detail__property-label';
    labelsCaption.textContent = 'Labels';
    properties.append(railHeading('Properties'), props, labelsCaption, labelsField);
    rail.append(buildWorkflowToolbar(issue), properties, railHeading('Resources'));

    const planPath = inferIssuePlanPath(issue);
    if (planPath) rail.appendChild(buildPlanSection(issue, planPath));
    rail.appendChild(buildCodeLinksSection(issue, planPath));
    rail.appendChild(buildAttachmentsSection(issue));
    const folderRow = buildFolderSection(issue);
    if (folderRow) rail.appendChild(folderRow);
    rail.appendChild(buildReposSection(issue));
    rail.appendChild(buildGitSection(issue));

    const reviewSection = buildIssueReviewSection(issue);
    if (reviewSection) rail.appendChild(reviewSection);

    const subIssues = buildSubIssuesSection(issue);
    if (subIssues) rail.appendChild(subIssues);

    const related = buildRelatedIssuesSection(issue);
    if (related) rail.appendChild(related);

    rail.appendChild(buildChatsSection(issue));
    const workChat = issueWorkChat(issue);
    const worktreePath = workChat?.worktreeRoot;
    if (worktreePath) {
      const worktree = document.createElement('details');
      worktree.className = 'issues-detail__worktree';
      const summary = document.createElement('summary');
      const title = worktreeTitle({ path: worktreePath, branch: workChat?.gitBranch });
      summary.append(createIcon('gitWorktree', { size: 14 }), document.createTextNode(title === 'Worktree' ? 'Worktree' : `Worktree · ${title}`));
      const path = document.createElement('p');
      path.className = 'issues-work-path';
      path.textContent = worktreePath;
      if (workChat?.gitBranch) path.title = `Branch ${workChat.gitBranch}`;
      worktree.append(summary, path);
      rail.appendChild(worktree);
    }

    const talk = document.createElement('div');
    talk.className = 'issues-detail__talk';
    talk.appendChild(buildCommentsSection(issue));
    talk.appendChild(buildActivityFooter(issue));

    scroll.append(doc, rail, talk);

    panel.appendChild(scroll);
    host.appendChild(panel);
    if (options?.workspaceTabs !== false) workspacePanel = mountIssueWorkspace({
      panel, sticky, document: doc, issueBody: scroll, issue, summaryInHeader: true,
      tab: workspaceTabs.get(issue.id) ?? 'Issue',
      onTab: (tab) => workspaceTabs.set(issue.id, tab),
      onOpenPlan: (path, workspaceRoot) => planPreview?.open(findIssueById(issue.id) ?? issue, path, workspaceRoot),
      onStartChat: () => {
        workspacePanel?.select('Issue');
        const prompt = panel.querySelector<HTMLTextAreaElement>('.issues-detail__compact-launch textarea');
        if (prompt) {
          prompt.scrollIntoView({ block: 'nearest' });
          prompt.focus({ preventScroll: true });
          return;
        }
        const trigger = panel.querySelector<HTMLButtonElement>('.issues-workflow-menu__trigger');
        trigger?.scrollIntoView({ block: 'nearest' });
        trigger?.click();
      },
    });
    bindIssueDropTarget(panel, issue.id, () => refreshIssueDetailIfOpen());
    } finally {
      paintingDetail = false;
    }
  }

  // ── Links ────────────────────────────────────────────────────────────────────

  function buildCodeAddRow(issueId: string, onAdded: () => void): HTMLElement {
    const pasteInput = document.createElement('input');
    pasteInput.type = 'text';
    pasteInput.className = 'issues-search';
    pasteInput.placeholder = 'path/to/file.ts:12-34';
    pasteInput.setAttribute('aria-label', 'Paste code link');
    const addBtn = createDetailTextButton({
      label: 'Add',
      icon: 'plus',
      onClick: () => submitPaste(),
    });
    const submitPaste = (): void => {
      const value = pasteInput.value.trim();
      if (!value) return;
      void addCodeRefFromPaste(issueId, value).then(() => {
        pasteInput.value = '';
        onAdded();
      });
    };
    pasteInput.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      submitPaste();
    });
    return buildAddRow(pasteInput, addBtn);
  }

  /** Trailing remove control shared by code, sub-issue, and chat rows. */
  function buildRowRemove(label: string, onRemove: () => void): HTMLButtonElement {
    return createDetailIconButton({
      label,
      icon: 'close',
      danger: true,
      onClick: onRemove,
      className: 'issues-detail__row-remove',
    });
  }

  /** Last path segment — enough to recognise a file without eating the row. */
  function baseName(path: string): string {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? path;
  }

  /** "one thing" reads as the thing; "many things" reads as a count. */
  function countSummary(items: readonly string[], plural: string): DetailRowSummaryPart[] {
    if (items.length === 0) return [];
    if (items.length === 1) return [{ text: items[0]!, mono: true }];
    return [{ text: `${items.length} ${plural}` }];
  }

  function buildCodeLinksSection(issue: IssueCard, planPath: string | undefined): HTMLElement {
    const refs = codeRefsExcludingPlan(issue.codeRefs ?? [], planPath);
    let addRow: HTMLElement | null = null;

    const sec = createDetailRow({
      key: 'code',
      icon: 'appCode',
      label: 'Code',
      summary: countSummary(refs.map((ref) => baseName(ref.path)), 'files'),
      expandable: refs.length > 0,
      addLabel: 'Add code link',
      onAdd: () => {
        sec.expand();
        if (!addRow) {
          addRow = buildCodeAddRow(issue.id, () => refreshIssueDetailIfOpen());
          sec.body.appendChild(addRow);
        }
        addRow.hidden = false;
        sec.body.hidden = false;
        addRow.querySelector('input')?.focus();
      },
    });

    if (refs.length > 0) {
      const list = document.createElement('div');
      list.className = 'issues-detail__code-list';
      for (const ref of refs) {
        const row = document.createElement('div');
        row.className = 'issues-detail__code-row';

        const main = document.createElement('div');
        main.className = 'issues-detail__code-row-main';
        main.appendChild(
          createCodeRefLinkButton({
            workspacePath: issueFilePath(issue, ref.path),
            startLine: ref.startLine ?? 1,
            endLine: ref.endLine ?? ref.startLine ?? 1,
          }),
        );
        if (ref.snippet?.trim()) {
          const snip = document.createElement('pre');
          snip.className = 'issues-detail__snippet';
          snip.textContent = ref.snippet.slice(0, 500);
          main.appendChild(snip);
        }
        row.appendChild(main);
        row.appendChild(
          buildRowRemove(`Remove link to ${ref.path}`, () => removeCodeRefFromIssue(issue.id, ref)),
        );
        list.appendChild(row);
      }
      sec.body.insertBefore(list, sec.body.firstChild);
    }

    return sec.section;
  }

  /** Attachments: the picker lives in the body, its control on the row. */
  function buildAttachmentsSection(issue: IssueCard): HTMLElement {
    const attachments = issue.attachments ?? [];
    let openPicker = (): void => {};

    const sec = createDetailRow({
      key: 'attachments',
      icon: 'attach',
      label: 'Attachments',
      summary: countSummary(attachments.map((file) => file.name), 'files'),
      expandable: attachments.length > 0,
      addLabel: 'Attach files',
      onAdd: () => {
        sec.expand();
        openPicker();
      },
    });

    openPicker = renderIssueAttachments(sec.body, issue, () => refreshIssueDetailIfOpen()).openPicker;
    return sec.section;
  }

  function buildPlanSection(issue: IssueCard, planPath: string): HTMLElement {
    const workflowOk = canRunIssueWorkflow(issue);
    const workflowBusy = workflowBusyIds.has(issue.id) || expandingIds.has(issue.id);
    const openPlan = (): void => {
      const location = issuePlanLocation(issue, planPath);
      void openIssuePlanInEditor(location.path, location.workspacePath);
    };

    const sec = createDetailRow({
      key: 'plan',
      icon: 'modePlan',
      label: 'Plan',
      summary: [{ text: baseName(planPath), mono: true }],
      addLabel: 'Plan actions',
      addIcon: 'more',
      onAdd: (anchor) => {
        openIssuesContextMenu({
          anchor,
          restoreFocus: anchor,
          label: 'Plan actions',
          items: [
            {
              id: 'open-plan',
              label: 'Open plan',
              hint: planPath,
              iconClass: 'fi-rr-arrow-up-right-from-square',
              onSelect: () => {
                openPlan();
              },
            },
            {
              id: 'plan-unlink',
              label: 'Unlink plan',
              hint: 'The file stays on disk',
              danger: true,
              separatorBefore: true,
              onSelect: () => removePlanFromIssue(issue.id, planPath),
            },
          ],
        });
      },
    });

    // The row itself opens the plan; the menu carries everything else.
    sec.row.addEventListener('click', () => {
      openPlan();
    });
    sec.row.title = `Open ${planPath}`;
    return sec.section;
  }

  /**
   * Comments + activity: the only place an agent's reply is readable.
   *
   * This is a zone, not a property row — it owns a composer, so it keeps a real
   * heading and stays open.
   */
  function buildCommentsSection(issue: IssueCard): HTMLElement {
    const count = issueCommentCount(issue);
    const sectionEl = document.createElement('section');
    sectionEl.className = 'issues-detail__section issues-detail__section--comments';
    sectionEl.dataset.section = 'comments';

    const head = document.createElement('div');
    head.className = 'issues-detail__zone-head';
    head.appendChild(createIcon('comment', { size: 14, className: 'issues-detail__row-icon' }));
    const title = document.createElement('h3');
    title.className = 'issues-detail__section-title';
    title.textContent = count > 0 ? 'Comments' : 'Activity';
    head.appendChild(title);
    if (count > 0) {
      const countEl = document.createElement('span');
      countEl.className = 'issues-detail__row-value';
      const part = document.createElement('span');
      part.className = 'issues-detail__row-value-part is-mono';
      part.textContent = String(count);
      countEl.appendChild(part);
      head.appendChild(countEl);
    }
    const viewAll = createDetailTextButton({ label: 'View all', icon: 'clock', onClick: () => workspacePanel?.select('Activity') });
    viewAll.classList.add('issues-detail__view-activity');
    head.appendChild(viewAll);
    sectionEl.appendChild(head);

    const body = document.createElement('div');
    body.className = 'issues-detail__section-body';
    renderIssueComments(body, issue, () => refreshIssueDetailIfOpen());
    sectionEl.appendChild(body);
    return sectionEl;
  }

  function buildActivityFooter(issue: IssueCard): HTMLElement {
    const activitySection = section('meta');
    const ws = issue.workspacePath || getWorkspacePath();

    const metaLine = (
      icon: Parameters<typeof createIcon>[0],
      text: string,
      title?: string,
    ): HTMLElement => {
      const row = document.createElement('p');
      row.className = 'issues-detail__meta-line';
      row.appendChild(createIcon(icon, { size: 12 }));
      const value = document.createElement('span');
      value.textContent = text;
      row.appendChild(value);
      if (title) row.title = title;
      return row;
    };

    activitySection.body.appendChild(
      metaLine('clock', `Created ${formatTs(issue.createdAt)} \u00b7 Updated ${formatTs(issue.updatedAt)}`),
    );
    if (ws) activitySection.body.appendChild(metaLine('folder', ws, ws));

    const chatBits: string[] = [];
    if (issue.investigateRunId) chatBits.push(`run ${issue.investigateRunId.slice(0, 8)}\u2026`);
    if (issue.planRunId) chatBits.push(`plan ${issue.planRunId.slice(0, 8)}\u2026`);
    if (chatBits.length) {
      activitySection.body.appendChild(metaLine('appAgentActivity', chatBits.join(' \u00b7 ')));
    }

    if (issue.notes?.trim()) {
      const notes = document.createElement('div');
      notes.className = 'issues-detail__notes';
      notes.textContent = issue.notes;
      activitySection.body.appendChild(notes);
    }
    return activitySection.section;
  }

  /** Shared review panel when this issue has a persisted PR review. */
  function buildIssueReviewSection(issue: IssueCard): HTMLElement | null {
    const records = listPrReviewsForIssue(issue.id);
    if (!records.length) return null;
    const record = [...records].sort((a, b) => b.startedAt - a.startedAt)[0]!;
    const reviewSection = createDetailRow({
      key: 'review',
      icon: 'pullRequest',
      label: 'Review',
      summary: [
        { text: `#${record.number}`, mono: true },
        {
          text:
            record.status === 'running' ? 'Running' : record.status === 'failed' ? 'Failed' : 'Done',
          tone:
            record.status === 'running'
              ? 'accent'
              : record.status === 'failed'
                ? 'danger'
                : 'success',
        },
      ],
      expandable: true,
    });
    renderPrReviewPanel(reviewSection.body, record, {
      showUpdateIssue: true,
      onMerge: () => {
        void mergeReviewedPr(record, issue.workspacePath || getWorkspacePath()).then((outcome) => {
          if (outcome.cancelled) return;
          if (!outcome.ok) {
            showIssuesToast(outcome.error ?? 'Could not merge the pull request', 'error');
            return;
          }
          showIssuesToast(`Merged #${record.number}`, 'success');
        });
      },
      onFix: () => {
        void sendPrReviewToBuilder(record);
      },
      onUpdateIssue: () => {
        if (applyPrReviewToIssue(record, issue.id)) {
          showIssuesToast('Issue updated with the review', 'success');
          refreshIssueDetailIfOpen();
        }
      },
      onOpenChat: () => {
        if (record.chatId) void launchCodeWithChat(record.chatId);
      },
      onRetry: () => {
        void runGitAction(issue.id, 'review');
      },
    });
    return reviewSection.section;
  }

  // ── Repositories ─────────────────────────────────────────────────────────────

  /** The folder the issue is stored in, when the workspace has several. Its number belongs to that folder. */
  function buildFolderSection(issue: IssueCard): HTMLElement | null {
    const name = issueFolderLabel(issue);
    if (!name) return null;
    const row = createDetailRow({ key: 'folder', icon: 'folder', label: 'Folder', summary: [{ text: name }] });
    row.section.title = issue.workspacePath;
    return row.section;
  }

  /**
   * Which repos the issue targets — only in a workspace that holds several, or
   * when a targeted one has left it. The repo list loads async, so this starts as an empty placeholder
   * and swaps itself for the row once the workspace turns out to be multi-repo.
   */
  function buildReposSection(issue: IssueCard): HTMLElement {
    const placeholder = document.createElement('div');
    placeholder.hidden = true;
    void lookupWorkspaceRepos({ workspacePath: issue.workspacePath }).then((repos) => {
      if (!repos || !placeholder.isConnected) return;
      const selected = issue.repos ?? [];
      const missing = repos.length ? missingIssueRepoIds(issue, repos) : [];
      if (!missing.length && !repos.some((repo) => !repo.isRoot)) return;
      const implicit = issue.github
        ? issueAssignedRepoIds(issue, issue.workspacePath, repos)
        : issueRepoIds(issue, repos);
      const order = [...repos.map((repo) => repo.id), ...missing];
      const name = (id: string): string => repoDisplayLabel(id, issueAddedFolder(issue)?.id);
      const row = createDetailRow({
        key: 'repos',
        icon: 'folder',
        label: 'Repositories',
        summary: selected.length
          ? [
            ...selected.map((id): DetailRowSummaryPart => missing.includes(id)
              ? { text: `${name(id)} is not in this workspace`, tone: 'warning' }
              : { text: name(id), mono: true }),
            ...(missing.length && issue.github ? [{ text: 'Sync paused', tone: 'warning' as const }] : []),
          ]
          : implicit.map((id) => ({
            text: `${id === '.' && !hasSeveralFolders() ? 'Workspace' : name(id)} (${issue.github ? 'linked' : 'default'})`,
          })),
        addLabel: 'Choose repositories',
        addIcon: selected.length ? 'more' : 'plus',
        onAdd: (anchor) => {
          openIssuesContextMenu({
            anchor,
            restoreFocus: anchor,
            label: 'Repositories',
            items: [...repos, ...missing.map((id) => ({ id, remote: null }))].map((repo) => ({
              id: `repo:${repo.id}`,
              label: `${name(repo.id)}${missing.includes(repo.id) ? ' (not in this workspace)' : ''}`,
              hint: repo.remote?.owner && repo.remote.name ? `${repo.remote.owner}/${repo.remote.name}` : undefined,
              checked: selected.includes(repo.id),
              onSelect: () => {
                updateIssue(issue.id, { repos: toggleIssueRepo(selected, repo.id, order) });
                scheduleSaveIssues();
                refreshIssueDetailIfOpen();
              },
            })),
          });
        },
      });
      placeholder.replaceWith(row.section);
    });
    return placeholder;
  }

  // ── Git ──────────────────────────────────────────────────────────────────────

  /**
   * Git as one row.
   *
   * The old block put Create branch / Create PR / Review PR on screen as three
   * filled buttons, which made the least important actions the heaviest thing
   * in the panel. They are all "git, for this issue", so they belong in one
   * menu; the row itself carries the state that actually matters — the linked
   * GitHub issue and whether it needs pushing.
   */
  function buildGitSection(issue: IssueCard): HTMLElement {
    const canSync = githubSyncEnabled();
    const github = issue.github;
    // Same-number GH chips are the GitHub row; keep other git links (PRs, other issues).
    const gitLinks = (issue.gitLinks ?? []).filter((link) => !gitLinkDuplicatesGithubIssue(link, issue));
    const showPush = canSync && !github;
    const busy = gitBusyIds.has(issue.id);
    const reviewing = listPrReviewsForIssue(issue.id).some((row) => row.status === 'running');
    const onGithubChanged = (): void => refreshIssueDetailIfOpen();
    const storedErr = gitErrorByIssueId.get(issue.id);

    const summary: DetailRowSummaryPart[] = [];
    if (github) {
      summary.push({ text: `#${github.number}`, mono: true });
      const caption = githubSyncCaption(issue);
      if (caption) {
        summary.push({ text: caption, tone: caption === 'Needs push' ? 'warning' : undefined });
      }
    }
    if (gitLinks.length > 0) {
      summary.push({ text: gitLinks.length === 1 ? '1 link' : `${gitLinks.length} links` });
    }
    if (storedErr) summary.push({ text: 'Failed', tone: 'danger' });

    const sec = createDetailRow({
      key: 'git',
      defaultExpanded: true,
      icon: 'gitBranch',
      label: 'Git',
      summary,
      expandable: summary.length > 0,
      addLabel: 'Git actions',
      addIcon: 'more',
      onAdd: (anchor) => {
        openIssuesContextMenu({
          anchor,
          restoreFocus: anchor,
          label: 'Git actions',
          items: gitMenuItems(issue, {
            busy,
            reviewing,
            showPush,
            canSync,
            conflictHost,
            onGithubChanged,
            anchor,
            onLink: () => {
              sec.expand();
              linkFields.hidden = false;
              shaInput.focus();
            },
          }),
        });
      },
    });
    const body = sec.body;

    const conflictHost = document.createElement('div');
    conflictHost.className = 'issues-detail__git-conflict';

    if (storedErr) {
      const errEl = document.createElement('p');
      errEl.className = 'issues-detail__git-error';
      errEl.setAttribute('role', 'alert');
      errEl.appendChild(createIcon('statusFail', { size: 13 }));
      const errText = document.createElement('span');
      errText.textContent = storedErr;
      errEl.appendChild(errText);
      body.appendChild(errEl);
    }

    if (github || gitLinks.length > 0) {
      const chipList = document.createElement('ul');
      chipList.className = 'issues-detail__git-list';
      if (github) {
        chipList.appendChild(
          buildGithubIssueChip(issue, { canSync, conflictHost, onChanged: onGithubChanged }),
        );
      }
      for (const link of gitLinks) {
        chipList.appendChild(buildGitLinkRow(link));
      }
      body.appendChild(chipList);
    }
    body.appendChild(conflictHost);
    registerGithubConflictHost(issue.id, conflictHost, onGithubChanged);

    const commitsHost = document.createElement('div');
    commitsHost.className = 'issues-detail__git-commits';
    commitsHost.hidden = true;
    body.appendChild(commitsHost);

    const shaInput = document.createElement('input');
    shaInput.type = 'text';
    shaInput.className = 'issues-search';
    shaInput.placeholder = 'Commit sha…';
    shaInput.setAttribute('aria-label', 'Commit sha');
    const submitSha = (): void => {
      const value = shaInput.value;
      shaInput.value = '';
      void runGitAction(issue.id, 'link-commit', value);
    };
    const shaBtn = createDetailTextButton({
      label: 'Link commit',
      icon: 'gitCommit',
      disabled: busy,
      onClick: () => submitSha(),
    });
    shaInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitSha();
      }
    });

    const urlInput = document.createElement('input');
    urlInput.type = 'url';
    urlInput.className = 'issues-search';
    urlInput.placeholder = 'GitHub issue or PR URL…';
    urlInput.setAttribute('aria-label', 'GitHub issue or PR URL');
    const submitUrl = (): void => {
      const value = urlInput.value;
      urlInput.value = '';
      void runGitAction(issue.id, 'link-url', value);
    };
    const urlBtn = createDetailTextButton({
      label: 'Link URL',
      icon: 'link',
      disabled: busy,
      onClick: () => submitUrl(),
    });
    urlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitUrl();
      }
    });

    const linkFields = document.createElement('div');
    linkFields.id = `issues-git-link-fields-${issue.id}`;
    linkFields.className = 'issues-detail__git-link-fields';
    linkFields.hidden = true;
    linkFields.append(buildAddRow(shaInput, shaBtn), buildAddRow(urlInput, urlBtn));
    body.appendChild(linkFields);

    if (!isLocalServerAvailable()) return sec.section;
    primeGhAvailable();

    void (async () => {
      const listed = await listIssueCommits(issue);
      if (selectedIssueId !== issue.id) return;
      commitsHost.replaceChildren();
      if (!listed.ok || listed.commits.length === 0) {
        commitsHost.hidden = true;
        return;
      }
      commitsHost.hidden = false;
      const ul = document.createElement('ul');
      ul.className = 'issues-detail__git-list';
      for (const c of listed.commits) {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'issues-detail__git-commit-btn';
        btn.title = 'Open in git panel';
        btn.appendChild(createIcon('gitCommit', { size: 12 }));
        const shaSpan = document.createElement('span');
        shaSpan.className = 'issues-detail__git-sha';
        shaSpan.textContent = c.sha.slice(0, 7);
        const subSpan = document.createElement('span');
        subSpan.className = 'issues-detail__git-subject';
        subSpan.textContent = expandGitmojiShortcodes(c.subject);
        btn.append(shaSpan, subSpan);
        btn.addEventListener('click', () => {
          void openIssueCommitInGitUi(c.sha, expandGitmojiShortcodes(c.subject));
        });
        li.appendChild(btn);
        ul.appendChild(li);
      }
      commitsHost.appendChild(ul);
    })();

    return sec.section;
  }

  interface GitMenuContext {
    busy: boolean;
    reviewing: boolean;
    showPush: boolean;
    canSync: boolean;
    conflictHost: HTMLElement;
    onGithubChanged: () => void;
    onLink: () => void;
    anchor: HTMLElement;
  }

  async function pickGitRepository(issueId: string, action: 'branch' | 'pr', anchor: HTMLElement): Promise<void> {
    const issue = findIssueById(issueId);
    if (!issue || gitBusyIds.has(issueId)) return;
    try {
      const repos = await issueGitRepositories(issue);
      if (!anchor.isConnected) return;
      if (repos.length === 1) {
        await runGitAction(issueId, action, repos[0].id);
        return;
      }
      openIssuesContextMenu({
        anchor,
        restoreFocus: anchor,
        label: action === 'branch' ? 'Choose repository for branch' : 'Choose repository for pull request',
        items: repos.map((repo) => ({
          id: repo.id,
          label: repo.isRoot && !hasSeveralFolders() ? 'Workspace root' : repoDisplayLabel(repo.id, issueAddedFolder(issue)?.id),
          hint: repoRemoteSlug(repo) || undefined,
          onSelect: () => runGitAction(issueId, action, repo.id),
        })),
      });
    } catch (error) {
      gitErrorByIssueId.set(issueId, error instanceof Error ? error.message : String(error));
      refreshIssueDetailIfOpen();
    }
  }

  /** Everything git can do to this issue, in one menu. */
  function gitMenuItems(issue: IssueCard, ctx: GitMenuContext): IssuesContextMenuItem[] {
    const mirror = getChatMirrorBinding(issueWorkChat(issue));
    const items: IssuesContextMenuItem[] = [
      {
        id: 'git-branch',
        label: mirror ? 'Link worktree branch' : 'Create branch',
        hint: mirror ? 'Links the chat’s branch in the selected repository' : 'Creates and checks out the issue branch',
        disabled: ctx.busy,
        iconClass: 'fi-sr-code-branch',
        onSelect: () => pickGitRepository(issue.id, 'branch', ctx.anchor),
      },
      {
        id: 'git-pr',
        label: 'Create pull request',
        hint: 'Opens a GitHub PR from the issue branch',
        disabled: ctx.busy,
        iconClass: 'fi-rr-code-pull-request',
        onSelect: () => pickGitRepository(issue.id, 'pr', ctx.anchor),
      },
      {
        id: 'git-review',
        label: ctx.reviewing ? 'Reviewing…' : 'Review pull request',
        hint: 'Review the linked PR in its own chat',
        disabled: ctx.busy || ctx.reviewing || !ghAvailableSync(),
        iconClass: 'fi-rr-search',
        onSelect: () => {
          void runGitAction(issue.id, 'review');
        },
      },
      {
        id: 'git-link',
        label: 'Link a commit or URL',
        separatorBefore: true,
        iconClass: 'fi-rr-link-alt',
        onSelect: () => ctx.onLink(),
      },
    ];

    if (ctx.showPush) {
      items.push({
        id: 'git-push',
        label: 'Push to GitHub',
        hint: 'Create this issue on GitHub',
        disabled: ctx.busy,
        iconClass: 'fi-rr-cloud-upload',
        onSelect: () => {
          void pushIssueToGithub(issue, ctx.conflictHost, ctx.onGithubChanged);
        },
      });
    }
    return items;
  }

  /** Push without a live button: the menu item is the trigger. */
  async function pushIssueToGithub(
    issue: IssueCard,
    conflictHost: HTMLElement,
    onChanged: () => void,
  ): Promise<void> {
    const proxy = document.createElement('button');
    proxy.type = 'button';
    bindGithubSyncButton(proxy, issue, {
      idleLabel: 'Push to GitHub',
      conflictHost,
      onChanged,
    });
    proxy.click();
  }

  const ISSUE_RELATION_LABELS: Record<IssueIssueRef['kind'], string> = {
    related: 'Related',
    blocks: 'Blocks',
    'blocked-by': 'Blocked by',
    'duplicate-of': 'Duplicate of',
    parent: 'Parent',
    'sub-issue': 'Sub-issue',
  };

  /** Parent chip at the top of a child peek. */
  function buildParentLine(issue: IssueCard): HTMLElement | null {
    const parentId = issue.parentId?.trim();
    if (!parentId) return null;
    const parent = findIssueById(parentId);
    const titleBit = parent?.title?.trim() ? ` · ${parent.title.trim()}` : '';

    const wrap = document.createElement('div');
    wrap.className = 'issues-detail__parent-line';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'issues-detail__parent-line-btn';
    btn.textContent = `Parent · ${parentId}${titleBit}`;
    btn.title = `Open ${parentId}`;
    btn.addEventListener('click', () => {
      if (options) options.onNavigate(parentId);
      else {
        openIssueDetail(parentId);
        void import('./issues-page').then((m) => m.setIssuesRouteHash(`#/app/issues/${parentId}`));
      }
    });
    wrap.appendChild(btn);
    return wrap;
  }

  /** Parent peek: children rows plus a + menu. Hidden on children (one level). */
  function buildSubIssuesSection(issue: IssueCard): HTMLElement | null {
    const receive = canIssueReceiveSubIssues(issue.id);
    if (!receive.ok) return null;

    const children = listChildIssues(issue.id, listIssues());
    const done = children.filter((child) => child.status === 'done' || child.status === 'canceled');
    const summary: DetailRowSummaryPart[] =
      children.length === 0
        ? []
        : [
            { text: `${done.length}/${children.length}`, mono: true },
            ...(done.length === children.length
              ? [{ text: 'done', tone: 'success' as const }]
              : []),
          ];

    const sec = createDetailRow({
      key: 'sub-issues',
      icon: 'subIssues',
      label: 'Sub-issues',
      summary,
      expandable: children.length > 0,
      addLabel: 'Add a sub-issue',
      onAdd: (anchor) => {
        sec.expand();
        openIssuesContextMenu({
          anchor,
          restoreFocus: anchor,
          label: 'Add a sub-issue',
          items: subIssueAddMenuItems(issue.id),
        });
      },
    });

    if (children.length > 0) {
      const list = document.createElement('ul');
      list.className = 'issues-detail__sub-issues-list';
      for (const child of children) {
        list.appendChild(buildSubIssueRow(child));
      }
      sec.body.appendChild(list);
    }
    return sec.section;
  }

  /** One child row: open the card, or unparent it. */
  function buildSubIssueRow(child: IssueCard): HTMLLIElement {
    const li = document.createElement('li');
    li.className = 'issues-detail__sub-issue';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'issues-detail__sub-issue-open';
    openBtn.title = `Open ${child.id}`;

    const taxonomy = getIssuesTaxonomySync();
    openBtn.appendChild(
      createIssueTypeChip(
        child.type,
        taxonomy.types.find((entry) => entry.id === child.type),
      ),
    );

    const idEl = document.createElement('span');
    idEl.className = 'issues-detail__sub-issue-id';
    idEl.textContent = child.id;

    const titleEl = document.createElement('span');
    titleEl.className = 'issues-detail__sub-issue-title';
    titleEl.textContent = child.title.trim() || 'Untitled';

    const statusChip = createDetailStatusChip(child.status);
    statusChip.classList.add('issues-detail__sub-issue-status');

    openBtn.append(idEl, titleEl, statusChip);
    openBtn.addEventListener('click', () => {
      if (options) options.onNavigate(child.id);
      else {
        openIssueDetail(child.id);
        void import('./issues-page').then((m) => m.setIssuesRouteHash(`#/app/issues/${child.id}`));
      }
    });

    li.append(
      openBtn,
      buildRowRemove(`Remove ${child.id} from parent`, () => unparentIssueFromParent(child.id)),
    );
    return li;
  }

  /** Linked sessions and boards, with a + menu for new or existing chats. */
  function buildChatsSection(issue: IssueCard): HTMLElement {
    const stats = issueChatsSummary(issue);
    const summary: DetailRowSummaryPart[] =
      stats.total === 0
        ? []
        : [
            { text: String(stats.total), mono: true },
            ...(stats.running > 0
              ? [{ text: `${stats.running} running`, tone: 'accent' as const }]
              : []),
          ];

    const sec = createDetailRow({
      key: 'chats',
      defaultExpanded: true,
      icon: 'appChat',
      label: 'Chats',
      summary,
      expandable: stats.total > 0,
      addLabel: 'Add a chat',
      onAdd: (anchor) => {
        sec.expand();
        openIssuesContextMenu({
          anchor,
          restoreFocus: anchor,
          label: 'Add a chat',
          items: issueChatsMenuItems(issue),
        });
      },
    });
    fillIssueChatsSection(issue, sec.body);
    return sec.section;
  }

  /** Related issue chips with deep links to other cards. */
  function buildRelatedIssuesSection(issue: IssueCard): HTMLElement | null {
    const refs = issue.issueRefs ?? [];
    if (refs.length === 0) return null;

    const sec = createDetailRow({
      key: 'related',
      defaultExpanded: true,
      icon: 'link',
      label: 'Related',
      summary: [{ text: String(refs.length), mono: true }],
      expandable: true,
    });
    const list = document.createElement('ul');
    list.className = 'issues-detail__related-list';
    for (const ref of refs) {
      list.appendChild(buildRelatedIssueChip(ref));
    }
    sec.body.appendChild(list);
    return sec.section;
  }

  /** One clickable related-issue chip. */
  function buildRelatedIssueChip(ref: IssueIssueRef): HTMLLIElement {
    const li = document.createElement('li');
    li.className = 'issues-detail__related-chip';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'issues-detail__related-chip-btn';
    const target = findIssueById(ref.issueId);
    const kindLabel = ISSUE_RELATION_LABELS[ref.kind] ?? ref.kind;

    const kindEl = document.createElement('span');
    kindEl.className = 'issues-detail__related-kind';
    kindEl.textContent = kindLabel;

    const idEl = document.createElement('span');
    idEl.className = 'issues-detail__related-id';
    idEl.textContent = ref.issueId;

    btn.append(kindEl, idEl);
    const title = target?.title?.trim();
    if (title) {
      const titleEl = document.createElement('span');
      titleEl.className = 'issues-detail__related-title';
      titleEl.textContent = title;
      btn.appendChild(titleEl);
    }
    btn.title = `Open ${ref.issueId}`;
    btn.addEventListener('click', () => {
      if (options) options.onNavigate(ref.issueId);
      else {
        openIssueDetail(ref.issueId);
        void import('./issues-page').then((m) => m.setIssuesRouteHash(`#/app/issues/${ref.issueId}`));
      }
    });
    li.appendChild(btn);
    return li;
  }

  /** One git link chip row with optional Open on GitHub. */
  function buildGitLinkRow(link: IssueGitLink): HTMLLIElement {
    const li = document.createElement('li');
    li.className = 'issues-detail__git-chip';

    const label = document.createElement('span');
    label.className = 'issues-detail__git-chip-label';
    const kindLabel =
      link.kind === 'github-issue' ? 'GH issue' : link.kind === 'pr' ? 'PR' : link.kind;
    const ref = link.kind === 'pr' && /^\d+$/.test(link.ref) ? `#${link.ref}` : link.ref;
    label.textContent = link.title?.trim() || `${kindLabel}: ${repoQualifiedRef(ref, link.repo)}`;
    if (link.repo && link.repo !== '.') label.title = `In repository ${link.repo}`;
    li.appendChild(label);

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'issues-btn issues-detail__git-open';
    openBtn.textContent = link.kind === 'commit' ? 'Open' : 'Open on GitHub';
    openBtn.addEventListener('click', () => {
      void (async () => {
        if (link.kind === 'commit') {
          await openIssueCommitInGitUi(link.ref, link.title);
          return;
        }
        const url = await resolveGitLinkOpenUrl(link);
        if (!url) {
          showIssuesToast('No web URL for this link', 'error');
          return;
        }
        openExternalGitUrl(url);
      })();
    });
    li.appendChild(openBtn);
    return li;
  }

  type GitUiAction = 'branch' | 'pr' | 'review' | 'link-commit' | 'link-url';

  /** Persist error or toast success from a Git action result. */
  function applyGitActionResult(
    issueId: string,
    result: { ok: boolean; message?: string; error?: string },
    fallbackOk: string,
  ): void {
    if (result.ok === false) {
      // A dismissed checkout prompt is not a failure.
      if (result.error !== 'cancelled') gitErrorByIssueId.set(issueId, result.error || 'Git action failed');
      return;
    }
    showIssuesToast(result.message || fallbackOk, 'success');
  }

  async function runGitAction(
    issueId: string,
    action: GitUiAction,
    input?: string,
  ): Promise<void> {
    if (gitBusyIds.has(issueId)) return;
    const issue = findIssueById(issueId);
    if (!issue) {
      gitErrorByIssueId.set(issueId, 'Issue not found');
      refreshIssueDetailIfOpen();
      return;
    }
    gitBusyIds.add(issueId);
    gitErrorByIssueId.delete(issueId);
    refreshIssueDetailIfOpen();
    try {
      if (action === 'branch') {
        const result = await createBranchFromIssue(issue, input);
        applyGitActionResult(issueId, result, 'Branch ready');
        return;
      }
      if (action === 'pr') {
        const result = await createPrFromIssue(issue, input);
        applyGitActionResult(issueId, result, 'PR created');
        return;
      }
      if (action === 'review') {
        const resolved = await resolveIssuePrNumber(issue);
        if (!resolved) {
          applyGitActionResult(issueId, { ok: false, error: 'No pull request to review' }, '');
          return;
        }
        const started = await startPrReview({
          cwd: issue.workspacePath || getWorkspacePath(),
          repo: resolved.repo,
          number: resolved.number,
          issueId: issue.id,
        });
        applyGitActionResult(
          issueId,
          started.ok
            ? { ok: true, message: `Reviewing #${resolved.number}` }
            : { ok: false, error: started.error },
          'Review started',
        );
        return;
      }
      if (action === 'link-commit') {
        const result = await linkCommitToIssue(issueId, input ?? '');
        applyGitActionResult(issueId, result, 'Commit linked');
        return;
      }
      const result = await linkGitHubUrlToIssue(issueId, input ?? '');
      applyGitActionResult(issueId, result, 'URL linked');
    } finally {
      gitBusyIds.delete(issueId);
      refreshIssueDetailIfOpen();
    }
  }

  // ── Workflow ─────────────────────────────────────────────────────────────────

  /** Group the launch controls at the top of the action rail. */
  function buildWorkflowToolbar(issue: IssueCard): HTMLElement {
    const row = document.createElement('section');
    row.className = 'issues-detail__workflow';
    row.setAttribute('aria-label', 'Issue workflow');
    const header = document.createElement('div');
    header.className = 'issues-detail__workflow-header';
    const heading = document.createElement('h3');
    heading.className = 'issues-detail__workflow-heading';
    heading.textContent = 'Work on this';
    header.appendChild(heading);
    row.appendChild(header);

    const busy = workflowBusyIds.has(issue.id) || expandingIds.has(issue.id);
    const workflowOk = canRunIssueWorkflow(issue);
    const activity = issueActivityChip(issue);
    const activityTarget = issueActivityTarget(issue);

    const primary = document.createElement('div');
    primary.className = 'issues-detail__workflow-primary';

    if (activity && activityTarget) {
      const chip = document.createElement(
        activityTarget ? 'button' : 'span',
      ) as HTMLButtonElement | HTMLSpanElement;
      chip.className = 'issues-detail__activity-chip';
      if (activityTarget) {
        chip.classList.add('issues-detail__activity-chip--interactive');
        if (chip instanceof HTMLButtonElement) {
          chip.type = 'button';
          chip.title =
            activityTarget.kind === 'chat'
              ? 'Open linked chat'
              : 'View sub-agent chat';
          chip.addEventListener('click', () => {
            void openIssueActivity(issue).then((ok) => {
              if (!ok) showIssuesToast('Could not open activity', 'error');
            });
          });
        }
      }
      chip.appendChild(
        createIcon(activityTarget ? 'statusRunning' : 'statusPending', {
          size: 11,
          className: 'issues-detail__activity-chip-icon',
        }),
      );
      const activityText = document.createElement('span');
      activityText.textContent = activity;
      chip.appendChild(activityText);
      primary.appendChild(chip);
    }

    if (canExpandIssueWithAgent(issue)) {
      const busyExpand = expandingIds.has(issue.id);
      const expandBtn = createDetailTextButton({
        label: busyExpand ? 'Researching…' : 'Research with agent',
        icon: 'sparkles',
        primary: true,
        disabled: busyExpand,
        title: 'Research the workspace and fill this triage note with the issue-writer agent',
        onClick: () => {
          void startExpand(issue.id);
        },
      });
      primary.appendChild(expandBtn);
    }

    if (primary.childElementCount) row.appendChild(primary);

    const secondary = document.createElement('div');
    secondary.className = 'issues-detail__workflow-secondary';
    const worktreeOn = issueUsesWorktree(issue.id);
    const useWorktree = createDetailTextButton({
      label: 'New worktree',
      icon: 'gitWorktree',
      disabled: !workflowOk || busy,
      title: worktreeOn
        ? 'On: the chat prepares its own checkout before its first step. Click to work in the current checkout.'
        : 'Off: the chat works in the current checkout. Click to give it its own worktree.',
      onClick: () => { toggleIssueWorktree(issue.id); refreshIssueDetailIfOpen(); },
    });
    useWorktree.setAttribute('aria-pressed', String(worktreeOn));
    useWorktree.classList.add('issues-detail__use-worktree');
    const modelLabel = issueLaunchModelLabel(issue.id);
    const modelButton = createDetailTextButton({
      label: modelLabel, icon: 'appModels', disabled: !workflowOk || busy,
      title: `Model for a new issue chat: ${modelLabel}`,
      onClick: (anchor) => pickIssueLaunchModel(issue.id, anchor, () => {
        const label = issueLaunchModelLabel(issue.id);
        if (modelText) modelText.textContent = label;
        anchor.title = `Model for a new issue chat: ${label}`;
      }),
    });
    const modelText = modelButton.lastElementChild;
    modelButton.classList.add('issues-detail__model');
    modelButton.appendChild(createIcon('chevronDown', { size: 10 }));
    if (options) secondary.append(modelButton, useWorktree);

    if (options) {
      const foregroundItems = ISSUE_CHAT_ACTIONS.map(({ modeId, label, hint }) => ({
        id: modeId,
        label,
        hint,
        disabled: !workflowOk || busy,
        onSelect: (ctx?: { trigger: HTMLButtonElement; clientX: number; clientY: number }) => {
          promptIssueChatRunTarget({
            issueId: issue.id,
            anchor: ctx?.trigger,
            clientX: ctx?.clientX,
            clientY: ctx?.clientY,
            onPick: (choice) =>
              void runWorkflowAction(issue.id, 'foreground', modeId, choice),
          });
        },
      }));
      secondary.appendChild(createIssuesWorkflowDropdown({
        label: 'Send to chat',
        ariaLabel: 'Send issue to chat',
        icon: 'appChat',
        disabled: !workflowOk || busy,
        primary: !issue.chatIds?.length,
        items: foregroundItems,
      }));
    }
    if (issue.chatIds?.length || issue.agent) {
      const reviewing = isReviewStatus(getIssuesTaxonomySync(), issue.status);
      const workButton = createDetailTextButton({
        label: reviewing ? 'Review work' : 'View work',
        icon: options ? 'gitWorktree' : 'chevronRight',
        primary: Boolean(options),
        title: 'Open the Work tab for this issue',
        onClick: () => workspacePanel?.select('Work'),
      });
      // The compact launcher owns the one primary action; work review is a quiet header link.
      if (options) secondary.append(workButton);
      else {
        workButton.classList.add('issues-detail__workflow-review');
        if (reviewing) workButton.classList.add('is-review');
        header.append(workButton);
      }
    }

    row.appendChild(secondary);
    if (!options) {
      const launch = document.createElement('div');
      launch.className = 'issues-detail__compact-launch';
      const prompt = document.createElement('textarea');
      prompt.setAttribute('aria-label', 'Extra instructions for the chat (optional)');
      prompt.placeholder = 'Add instructions, or start with just the issue';
      prompt.rows = 2;
      prompt.value = launchDrafts.get(issue.id) ?? '';
      prompt.disabled = !workflowOk || busy;
      prompt.addEventListener('input', () => launchDrafts.set(issue.id, prompt.value));
      const actions = document.createElement('div');
      actions.className = 'issues-detail__compact-actions';
      const starting = workflowBusyIds.has(issue.id);
      const shortcut = isMacComposerPlatform() ? '⌘↵' : 'Ctrl+↵';
      const start = createDetailTextButton({
        label: starting ? 'Starting…' : 'Start chat', icon: 'arrowUp', primary: true, disabled: !workflowOk || busy,
        title: `Start a chat to work on this issue (${shortcut}). You stay on this issue.`,
        onClick: () => {
          const instruction = prompt.value.trim();
          void runWorkflowAction(issue.id, 'foreground', 'build',
            { kind: issueUsesWorktree(issue.id) ? 'automatic' : 'local' }, instruction || undefined);
        },
      });
      start.setAttribute('aria-busy', String(starting));
      prompt.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || (!event.metaKey && !event.ctrlKey) || event.isComposing) return;
        event.preventDefault();
        start.click();
      });
      secondary.hidden = !secondary.childElementCount;
      start.classList.add('issues-detail__start');
      const hint = document.createElement('kbd');
      hint.className = 'issues-detail__start-hint';
      hint.setAttribute('aria-hidden', 'true');
      hint.textContent = shortcut;
      const spacer = document.createElement('span');
      spacer.className = 'issues-detail__compact-spacer';
      actions.append(modelButton, useWorktree, spacer, hint, start);
      // The whole box reads as one field: a click on its padding lands in the prompt.
      launch.addEventListener('mousedown', (event) => {
        if (event.target !== launch && event.target !== actions && event.target !== spacer) return;
        if (prompt.disabled) return;
        event.preventDefault();
        prompt.focus();
      });
      launch.append(prompt, actions);
      row.insertBefore(launch, secondary);
    }
    const status = launchStatus.get(issue.id);
    if (status) {
      const line = document.createElement('p');
      line.className = 'issues-detail__launch-status';
      if (status.error) line.classList.add('is-error');
      line.setAttribute('role', status.error ? 'alert' : 'status');
      if (!status.error) line.appendChild(createIcon('statusRunning', { size: 11 }));
      const span = document.createElement('span');
      span.textContent = status.text;
      line.appendChild(span);
      row.appendChild(line);
    }
    return row;
  }

  type WorkflowAction = { kind: 'foreground'; modeId: IssueForegroundChatMode };

  async function runWorkflowAction(
    issueId: string,
    action: WorkflowAction['kind'],
    modeId?: IssueForegroundChatMode,
    runTarget?: ChatRunTargetChoice,
    instruction?: string,
  ): Promise<void> {
    if (workflowBusyIds.has(issueId)) return;
    workflowBusyIds.add(issueId);
    if (action === 'foreground') launchStatus.set(issueId, { text: 'Starting chat…' });
    else launchStatus.delete(issueId);
    refreshIssueDetailIfOpen();
    try {
      if (action === 'foreground' && modeId) {
        const result = await runIssueWorkspaceChat(
          issueId,
          modeId as IssueForegroundChatMode,
          runTarget,
          undefined,
          instruction,
        );
        if (!result.ok) {
          const error = result.error || 'Could not start the chat';
          launchStatus.set(issueId, { text: error, error: true });
          showIssuesToast(error, 'error');
          return;
        }
        launchStatus.delete(issueId);
        launchDrafts.delete(issueId);
        // Stay on the issue and follow the new chat in its Chat tab.
        workspaceTabs.set(issueId, 'Chat');
        if (modeId === 'plan') {
          showIssuesToast(
            result.planPath ? `Plan chat started · ${result.planPath}` : 'Plan chat started',
            'success',
          );
        } else {
          showIssuesToast('Chat started', 'success');
        }
        return;
      }
    } finally {
      workflowBusyIds.delete(issueId);
      refreshIssueDetailIfOpen();
    }
  }

  async function startExpand(issueId: string): Promise<void> {
    if (expandingIds.has(issueId)) return;
    expandingIds.add(issueId);
    refreshIssueDetailIfOpen();
    try {
      const result = await runIssueExpandWithAgent(issueId);
      if (!result.ok) {
        showIssuesToast(result.error || 'Expand failed', 'error');
      } else {
        showIssuesToast('Issue expanded', 'success');
      }
    } finally {
      expandingIds.delete(issueId);
      refreshIssueDetailIfOpen();
    }
  }

  /** Research with agent from list/board row actions (shared with detail). */
  async function expandIssueFromUi(issueId: string): Promise<void> {
    await startExpand(issueId);
  }

  const refreshMountedDetail = (): void => {
    if (!isIssuesDetailEditing()) refreshIssueDetailIfOpen();
  };
  mountedDetailRefreshes.add(refreshMountedDetail);

  return {
    openIssueDetail, closeIssueDetail, refreshIssueDetailIfOpen,
    openPlan: (path: string, workspaceRoot: string) => {
      const issue = selectedIssueId && findIssueById(selectedIssueId);
      if (issue) planPreview?.open(issue, path, workspaceRoot);
    },
    setIssueDetailNavigation, navigateIssueDetail,
    getSelectedIssueId, isIssuesDetailEditing, isIssueExpanding, expandIssueFromUi,
    dispose: () => {
      closeIssueDetail();
      unsubscribeReviews();
      mountedDetailRefreshes.delete(refreshMountedDetail);
    },
  };
}

const defaultDetail = createIssueDetailController();
export const {
  openIssueDetail, closeIssueDetail,
  getSelectedIssueId, isIssuesDetailEditing, isIssueExpanding, expandIssueFromUi,
  setIssueDetailNavigation, navigateIssueDetail,
} = defaultDetail;

/** Shared actions such as Expand update every mounted detail surface. */
export function refreshIssueDetailIfOpen(): void {
  for (const refresh of mountedDetailRefreshes) refresh();
}
