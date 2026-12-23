import { mountSharedChatHost } from './shared-chat-host';
import type { Chat, IssueCard } from '../types';
import { notifyAskQuestionDisplayContextChanged } from '../chat/ask-question-display';
import { subscribeIssueChatQuestions } from '../chat/issue-chat-host';
import { linkedIssueChats, issueWorkChat, issueAgentCaption, issueDelivery } from '../issues/work-state';
import { issueAssignedRepoIds } from '../issues/repo-scope';
import { statusIdForRole } from '../issues/taxonomy';
import { getIssuesTaxonomySync } from '../state/issues-taxonomy-store';
import { appendIssueActivity, appendIssueLinks, findIssueById, updateIssue } from '../state/issues-store';
import { findChatById, scheduleSaveSessions, sessionState, touchChat } from '../state/sessions';
import { worktreePathsEqual } from '../lib/worktree-list-parse';
import { resetRegisteredWorktreePathCache } from '../lib/worktree-allowlist-client';
import { issueWorkOperation, type IssueWorkRequest, type IssueWorkSnapshot } from '../state/git-api';
import { getChatMirrorBinding } from '../state/chat-worktree';
import { getWorkspacePath } from '../state/workspace';
import { hasSeveralFolders } from '../state/workspace-folders';
import { issueAddedFolder, issueRunWorkspacePath } from '../issues/workspace-scope';
import { repoIdInFolder } from '../lib/issue-folder-repos.mjs';
import { workspacePathsEqual } from '../lib/normalize-workspace-path';
import { repoDisplayLabel } from './issues-workspace-label';
import { lookupWorkspaceRepos } from '../state/workspace-repos';
import { getChatRunActivity, subscribeChatRunActivity } from '../state/chat-run-activity';
import { isChatStreaming, subscribeChatStreamEnd } from '../chat/streaming-state';
import { getForegroundAppId, subscribeInstances } from '../os/instances';
import { createIcon } from './icon';
import { createDetailTextButton } from './issues-detail-section';
import { showToast } from './toast';
import '../styles/issues-work.css';

export type IssueWorkspaceTab = 'Issue' | 'Work' | 'Chat' | 'Activity';
interface MountOptions {
  panel: HTMLElement;
  sticky: HTMLElement;
  document: HTMLElement;
  issueBody: HTMLElement;
  issue: IssueCard;
  tab: IssueWorkspaceTab;
  onTab: (tab: IssueWorkspaceTab) => void;
  onStartChat: () => void;
  onOpenPlan?: (path: string, workspaceRoot: string) => void;
  summaryInHeader?: boolean;
}

const operations = new Set<string>();
const planApprovals = new Set<string>();
const commitDrafts = new Map<string, string>();
/** `together`: one of several checkouts the chat uses, so merging it never removes it. */
interface RepoChoice { id: string; label: string; request: IssueWorkRequest; together?: boolean }
let mountSequence = 0;
const text = (tag: string, value: string, className = ''): HTMLElement => {
  const node = document.createElement(tag);
  node.textContent = value;
  node.className = className;
  return node;
};
/** Tabs wrap the existing editor and property rail; none of its features are replaced. */
export function mountIssueWorkspace(options: MountOptions): { dispose: () => void; select: (tab: IssueWorkspaceTab) => void } {
  const { panel, sticky, document: issueDocument, issueBody } = options;
  const id = options.issue.id;
  const key = `issue-workspace-${++mountSequence}`;
  let disposed = false;
  let tab = options.tab;
  let selectedChat = issueWorkChat(options.issue)?.id;
  let reviewed: IssueWorkSnapshot | undefined;
  let inspectedPath = '';
  let selectedRepoId = '';
  let repoChoices: RepoChoice[] = [];
  let loading = false;
  let generation = 0;
  let error = '';
  let confirming = false;
  let cleanup = false;
  let approvalError = '';
  const current = () => findIssueById(id) ?? options.issue;
  const chat = () => (selectedChat ? findChatById(selectedChat) : undefined) ?? issueWorkChat(current());
  const busy = () => operations.has(id);
  /** Where the linked chat works. It runs in this workspace for an added folder's issue. */
  const workRoot = () => chat()?.worktreeRoot ||
    (issueAddedFolder(current()) && chat()?.workspacePath) || current().workspacePath;
  const sourceRunning = () => (sessionState?.chats ?? []).some((entry) => {
    const source = entry.worktreeRoot || entry.workspacePath;
    return source && worktreePathsEqual(source, workRoot()) && getChatRunActivity(entry.id, entry) === 'running';
  });

  const summary = document.createElement('section');
  summary.className = 'issues-work-summary';
  summary.setAttribute('aria-label', 'Agent work');
  issueDocument.prepend(summary);
  const tablist = document.createElement('div');
  tablist.className = 'issues-work-tabs';
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', 'Issue detail');
  const content = document.createElement('div');
  content.className = 'issues-detail__scroll issues-work-content';
  const footer = document.createElement('footer');
  footer.className = 'issues-work-footer';
  let sharedChat: ReturnType<typeof mountSharedChatHost> | undefined;

  function canBorrowComposer(): boolean {
    const app = getForegroundAppId();
    if (panel.closest('#mainColumn')) return app === 'code' || app === null;
    if (panel.closest('#issuesView')) return app === 'issues';
    return true;
  }

  function action(label: string, icon: 'appChat' | 'gitMerge' | 'gitCommit' | 'refresh' | 'arrowUp' | 'close' | 'gitWorktree', handler: () => void, primary = false, disabled = false): HTMLButtonElement {
    return createDetailTextButton({ label, icon, onClick: handler, primary, disabled });
  }
  const selectedRepo = () => repoChoices.find(row => row.id === selectedRepoId);
  function request(): IssueWorkRequest {
    const issue = current();
    const linked = chat();
    const repo = selectedRepo();
    return { ...(repo?.request ?? { cwd: issue.workspacePath, worktreePath: linked?.worktreeRoot || issue.workspacePath }),
      sourceHead: reviewed?.sourceHead, targetHead: reviewed?.targetHead, sourceBranch: reviewed?.sourceBranch,
      targetBranch: reviewed?.targetBranch, fingerprint: reviewed?.fingerprint };
  }
  /**
   * With several folders a worktree chat has its own checkout of some and shares
   * the rest. Pair each repository with where the chat changes it. Null when the
   * chat does not run in this workspace.
   */
  async function loadFolderChoices(issue: IssueCard, linked: Chat | undefined): Promise<RepoChoice[] | null> {
    const main = getWorkspacePath();
    const folder = issueAddedFolder(issue);
    const home = linked?.workspacePath ?? issue.workspacePath;
    if (!hasSeveralFolders() || !workspacePathsEqual(issueRunWorkspacePath(issue), main) ||
        !workspacePathsEqual(home, main) && !(folder && !linked)) return null;
    const live = await lookupWorkspaceRepos({ checkoutPath: main });
    const used = linked?.worktreeRoot ? await lookupWorkspaceRepos({ checkoutPath: linked.worktreeRoot, refresh: true }) : live;
    if (!live || !used) return [];
    const rows = live.flatMap((repo) => {
      const at = used.find((row) => row.id === repo.id);
      return at ? [{ repo, at, own: !worktreePathsEqual(at.absPath, repo.absPath) }] : [];
    });
    const together = rows.filter((row) => row.own).length > 1;
    const assigned = folder ? [] : issueAssignedRepoIds(issue, main, live);
    return rows.filter(({ repo }) => folder ? repo.folderId === folder.id : !assigned.length || assigned.includes(repo.id))
      .map(({ repo, at }) => ({ id: repo.id, label: repoDisplayLabel(repo.id), together,
        request: { cwd: repo.absPath, worktreePath: at.absPath } }));
  }
  async function loadRepoChoices(): Promise<RepoChoice[]> {
    const issue = current();
    const linked = chat();
    const inFolders = await loadFolderChoices(issue, linked);
    if (inFolders) return inFolders;
    const mirror = getChatMirrorBinding(linked);
    if (!mirror && linked?.worktreeRoot) return [];
    const workspace = mirror && linked?.workspacePath ? linked.workspacePath : issue.workspacePath;
    const repos = await lookupWorkspaceRepos({ checkoutPath: workspace });
    if (mirror && linked) {
      const child = mirror.repos.find(row => repos?.some(repo => repo.id === row.id && worktreePathsEqual(repo.absPath, issue.workspacePath)));
      const ids = child ? [child.id] : issueAssignedRepoIds(issue, workspace, repos ?? []);
      return mirror.repos.filter(row => !ids.length || ids.includes(row.id)).map(row => ({ id: row.id, label: repoDisplayLabel(row.id),
        request: { cwd: workspace, worktreePath: mirror.path, mirror: { chatId: linked.id, repoId: row.id } } }));
    }
    if (!repos?.some(repo => !repo.isRoot)) return [];
    const ids = issueAssignedRepoIds(issue, workspace, repos);
    return repos.filter(repo => !ids.length || ids.includes(repo.id)).map(repo => ({ id: repo.id, label: repoDisplayLabel(repo.id),
      request: { cwd: repo.absPath, worktreePath: repo.absPath } }));
  }
  function paintSummary(): void {
    const issue = current();
    const state = issueAgentCaption(issue);
    summary.hidden = Boolean(options.summaryInHeader) || !chat() && !issue.agent && !issueDelivery(issue);
    summary.replaceChildren();
    const heading = document.createElement('div');
    heading.className = 'issues-work-summary__heading';
    heading.append(createIcon('appAgentActivity', { size: 14 }), text('strong', state.text));
    heading.append(action('View work', 'arrowUp', () => select('Work')));
    summary.append(heading);
    const caption = state.status === 'running' ? 'Agent activity is live. Completed implementation turns return to Review.'
      : state.status === 'completed' ? 'Agent turn completed. Review the changes and verification in the linked chat.'
      : 'The linked chat, worktree, and delivery record stay with this issue.';
    summary.append(text('p', caption));
    if (chat()?.worktreeRoot) summary.append(text('div', chat()!.worktreeRoot!, 'issues-work-path'));
  }
  function paintError(host: HTMLElement): void {
    if (error) {
      const note = text('p', error, 'issues-work-error');
      note.setAttribute('role', 'alert');
      host.append(note);
    }
  }
  async function inspect(): Promise<void> {
    const token = ++generation;
    loading = true;
    error = '';
    paintWork();
    paintFooter();
    const choices = await loadRepoChoices();
    if (disposed || token !== generation) return;
    repoChoices = choices;
    if (!choices.some(row => row.id === selectedRepoId)) selectedRepoId = choices[0]?.id ?? '';
    const input = request();
    const result = await issueWorkOperation('Inspect', input);
    if (disposed || token !== generation) return;
    loading = false;
    reviewed = result.ok ? result : undefined;
    inspectedPath = chat()?.worktreeRoot || current().workspacePath;
    if (!result.ok) error = result.error || 'Could not load the issue worktree';
    paintWork();
    paintFooter();
  }
  async function recordDelivery(result: IssueWorkSnapshot, operationInput: IssueWorkRequest, chatId: string,
    siblings: readonly IssueWorkRequest[], repoId: string | undefined): Promise<void> {
    const issue = current();
    if (!result.merged) return;
    if (result.worktreeRemoved) detachLinkedChats(operationInput.worktreePath || '');
    appendIssueLinks(id, { gitLinks: [{ kind: 'commit', ref: result.sha!, title: `[${id}] ${issue.title}`, repo: result.repoId ?? repoId }] });
    const remaining = await Promise.all(siblings.map(request => issueWorkOperation('Inspect', request)));
    const complete = remaining.every(repo => repo.ok && !repo.dirty && !repo.ahead);
    appendIssueActivity(id, { kind: 'work-merged', actorKind: 'user', data: {
      chatId, sha: result.sha || '', mergeSha: result.mergeSha || '', sourceBranch: result.sourceBranch || '', targetBranch: result.targetBranch || '', worktreePath: operationInput.worktreePath || '',
      repoId: result.repoId || repoId || '', worktreeRemoved: Boolean(result.worktreeRemoved), branchRemoved: Boolean(result.branchRemoved),
      cleanupRequested: operationInput.cleanup === true, cleanupError: result.cleanupError || '', complete,
    } });
    if (!complete) return;
    const done = statusIdForRole(getIssuesTaxonomySync(), 'done');
    if (done) updateIssue(id, { status: done });
  }
  function detachLinkedChats(path: string): void {
    resetRegisteredWorktreePathCache();
    for (const linked of sessionState?.chats ?? []) {
      if (!linked.worktreeRoot || !worktreePathsEqual(linked.worktreeRoot, path)) continue;
      delete linked.worktreeRoot;
      delete linked.chatWorktreeManaged;
      delete linked.gitBranch;
      touchChat(linked);
    }
    scheduleSaveSessions();
  }
  async function perform(kind: 'Commit' | 'Merge'): Promise<void> {
    if (busy() || loading || !reviewed?.ok || sourceRunning()) return;
    const operationChatId = chat()?.id || '';
    const target = request();
    const choice = selectedRepo();
    const together = Boolean(target.mirror || choice?.together);
    // A folder the chat shares has changes of its own and does not hold the issue open.
    const siblings = together ? repoChoices.filter(row => row.id !== selectedRepoId &&
      (row.request.mirror || !worktreePathsEqual(row.request.cwd, row.request.worktreePath ?? ''))).map(row => row.request) : [];
    // Links are stored relative to the issue's own folder.
    const repoId = choice && hasSeveralFolders() ? repoIdInFolder(issueAddedFolder(current())?.id, choice.id) : target.mirror?.repoId;
    const input = { ...target, message: commitDrafts.get(id) ?? `[${id}] ${current().title}`, cleanup: cleanup && !together };
    if (reviewed.dirty && !input.message.trim()) { error = 'Enter a commit message'; paintFooter(); return; }
    operations.add(id);
    error = '';
    paintFooter();
    const result = await issueWorkOperation(kind, input);
    if (result.ok && kind === 'Merge') await recordDelivery(result, input, operationChatId, siblings, repoId);
    operations.delete(id);
    if (result.ok && kind === 'Commit' && result.sha) {
      appendIssueLinks(id, { gitLinks: [{ kind: 'commit', ref: result.sha, title: input.message, repo: repoId }] });
      appendIssueActivity(id, { kind: 'work-committed', actorKind: 'user', data: { sha: result.sha, chatId: operationChatId } });
    }
    confirming = false;
    if (disposed) return;
    if (!result.ok) error = result.error || `${kind} failed. The worktree is preserved.`;
    else if (result.cleanupError) error = `Merged successfully. Cleanup needs attention: ${result.cleanupError}`;
    reviewed = undefined;
    paintSummary();
    if (result.merged && !together) { paintWork(); paintFooter(); }
    else {
      const message = error;
      await inspect();
      if (!disposed && message) { error = message; paintWork(); paintFooter(); }
    }
  }
  async function retryCleanup(): Promise<void> {
    const delivery = issueDelivery(current());
    const data = delivery?.data;
    if (!data || busy() || sourceRunning()) return;
    operations.add(id);
    paintFooter();
    const result = await issueWorkOperation('Cleanup', { cwd: current().workspacePath, worktreePath: String(data.worktreePath), sourceBranch: String(data.sourceBranch), sha: String(data.sha) });
    operations.delete(id);
    if (result.ok && result.worktreeRemoved) {
      detachLinkedChats(String(data.worktreePath));
      appendIssueActivity(id, { kind: 'work-merged', actorKind: 'user', data: { ...data, worktreeRemoved: true, branchRemoved: Boolean(result.branchRemoved), cleanupError: result.cleanupError || '' } });
    }
    error = result.error || result.cleanupError || '';
    if (!disposed) { paintWork(); paintFooter(); }
  }
  function paintWork(): void {
    if (tab !== 'Work') return;
    content.replaceChildren();
    const issue = current();
    const plan = issue.agent?.home;
    if (plan?.mode === 'plan' && plan.state === 'planned') {
      const pending = planApprovals.has(plan.groupId);
      const section = document.createElement('section');
      section.className = 'issues-work-plan-approval';
      section.append(text('h3', 'Plan ready for review'));
      if (issue.planPath) section.append(text('p', issue.planPath, 'issues-work-path'));
      const controls = document.createElement('div');
      controls.className = 'issues-work-actions';
      if (issue.planPath && options.onOpenPlan) controls.append(action('Review plan', 'appChat', () => options.onOpenPlan?.(issue.planPath!, workRoot())));
      controls.append(action(pending ? 'Approving…' : 'Approve plan', 'arrowUp', () => {
        if (planApprovals.has(plan.groupId)) return;
        planApprovals.add(plan.groupId);
        approvalError = '';
        paintWork();
        void import('../home/flow-actions').then(({ approveHomePlan }) => approveHomePlan(current())).catch((failure: unknown) => {
          approvalError = failure instanceof Error ? failure.message : String(failure);
          if (disposed) showToast(approvalError, 'error');
        }).finally(() => {
          planApprovals.delete(plan.groupId);
          if (!disposed) paintWork();
        });
      }, true, pending));
      section.append(controls);
      if (approvalError) {
        const message = text('p', approvalError, 'issues-work-error');
        message.setAttribute('role', 'alert');
        section.append(message);
      }
      content.append(section);
    }
    const delivery = issueDelivery(issue);
    const linked = chat();
    if (delivery && (!linked || delivery.data?.chatId === linked.id) && !linked?.worktreeRoot) {
      content.append(text('h3', 'Merged into ' + String(delivery.data?.targetBranch || 'the workspace')));
      content.append(text('p', `Commit ${String(delivery.data?.sha || '').slice(0, 12)}`));
      content.append(text('p', delivery.data?.worktreeRemoved ? 'Worktree removed. The linked chat and merge history are retained.' : 'The worktree was kept.'));
      paintError(content);
      return;
    }
    const heading = document.createElement('div');
    heading.className = 'issues-work-actions';
    heading.append(text('h3', 'Changes'), action(loading ? 'Refreshing…' : 'Refresh', 'refresh', () => void inspect(), false, loading || busy()));
    content.append(heading);
    if (repoChoices.length) {
      const label = document.createElement('label');
      label.className = 'issues-work-field';
      label.append(text('span', 'Repository'));
      const picker = document.createElement('select');
      picker.className = 'issues-filter';
      picker.disabled = loading || busy();
      for (const repo of repoChoices) {
        const option = document.createElement('option');
        option.value = repo.id;
        option.textContent = repo.label;
        option.selected = repo.id === selectedRepoId;
        picker.append(option);
      }
      picker.addEventListener('change', () => {
        selectedRepoId = picker.value;
        reviewed = undefined;
        confirming = false;
        void inspect();
      });
      label.append(picker);
      content.append(label);
    }
    if (loading) { content.append(text('p', 'Reading the worktree and destination branch…', 'issues-work-note')); return; }
    paintError(content);
    if (!reviewed) {
      if (!error) content.append(text('p', 'Start a linked chat or refresh to inspect workspace changes.', 'issues-work-note'));
      return;
    }
    content.append(text('p', `${reviewed.sourceBranch} → ${reviewed.targetBranch}${reviewed.isolated ? '' : ' · local workspace'}`, 'issues-work-path'));
    if (reviewed.sourceBranch === 'HEAD' || reviewed.targetBranch === 'HEAD') content.append(text('p', 'Detached HEAD: check out a branch in Source Control before committing or merging.', 'issues-work-note'));
    content.append(text('p', `${reviewed.files?.length || 0} changed files · ${reviewed.ahead || 0} unmerged commits${reviewed.dirty ? ' · uncommitted changes' : ''}`));
    if (reviewed.conflict) content.append(text('p', `Merge conflict: ${(reviewed.conflictedFiles || []).join(', ')}. Resolve with the agent before merging.`, 'issues-work-error'));
    content.append(text('p', 'Verification results are in the linked Chat. Turn completion does not certify that tests passed.', 'issues-work-note'));
    for (const file of reviewed.files || []) content.append(text('div', file, 'issues-work-file'));
    if (reviewed.patch) {
      const details = document.createElement('details');
      details.open = true;
      details.append(text('summary', 'Review diff'));
      const pre = document.createElement('pre');
      for (const line of reviewed.patch.split('\n')) pre.append(text('span', line + '\n', line.startsWith('+') ? 'issues-work-diff-add' : line.startsWith('-') ? 'issues-work-diff-remove' : ''));
      details.append(pre);
      content.append(details);
    }
    if (reviewed.truncated) content.append(text('p', 'Diff truncated at 512 KB. Open Code to inspect the remaining changes.', 'issues-work-note'));
  }
  async function paintChat(): Promise<void> {
    const linked = chat();
    sharedChat?.dispose();
    sharedChat = undefined;
    content.replaceChildren();
    const picker = document.createElement('select');
    picker.className = 'issues-filter';
    picker.setAttribute('aria-label', 'Linked issue chat');
    for (const entry of linkedIssueChats(current())) {
      const option = document.createElement('option');
      option.value = entry.id;
      option.textContent = entry.name || entry.id;
      option.selected = entry.id === linked?.id;
      picker.append(option);
    }
    picker.addEventListener('change', () => { selectedChat = picker.value; reviewed = undefined; generation++; loading = false; void paintChat(); paintFooter(); });
    const tools = document.createElement('div');
    tools.className = 'issues-work-actions';
    if (linked) tools.append(picker, action('Open in Code', 'appChat', () => {
      void import('../os/code-window-command').then(async ({ routeCodeWindowCommand }) => {
        if (await routeCodeWindowCommand({ kind: 'chat', chatId: linked.id, workspacePath: issueAddedFolder(current()) && linked.workspacePath || current().workspacePath })) return;
        const { launchCodeWithChat } = await import('../os/chat-launch');
        await launchCodeWithChat(linked.id);
      });
    }));
    else tools.append(text('p', 'No chat attached yet.'), action('Set up a chat', 'appChat', options.onStartChat, true));
    content.append(tools);
    if (linked && !disposed && tab === 'Chat' && canBorrowComposer()) sharedChat = mountSharedChatHost(content, linked, 'issues', {
      openPlan: options.onOpenPlan ? path => { select('Issue'); options.onOpenPlan?.(path, linked.worktreeRoot || linked.workspacePath); } : undefined,
    });
  }
  function paintActivity(): void {
    content.replaceChildren(text('h3', 'Activity'));
    for (const entry of [...(current().activity ?? [])].reverse()) {
      const row = document.createElement('div');
      row.className = 'issues-work-event';
      row.append(text('strong', entry.kind.replace(/-/g, ' ')), text('time', new Date(entry.at).toLocaleString(), 'issues-work-note'));
      if (entry.actor || entry.actorKind === 'agent') {
        row.append(text('span', [entry.actorKind === 'agent' ? 'Minnow agent' : '', entry.actor].filter(Boolean).join(' · '), 'issues-work-note'));
      }
      if (entry.data) row.append(text('p', Object.entries(entry.data).map(([name, value]) => `${name}: ${value}`).join(' · ')));
      content.append(row);
    }
    if (!current().activity?.length) content.append(text('p', 'No recorded work events yet.', 'issues-work-note'));
  }
  function paintFooter(): void {
    footer.hidden = Boolean(options.summaryInHeader) && tab !== 'Work';
    footer.replaceChildren();
    const issue = current();
    const linked = chat();
    const delivery = issueDelivery(issue);
    const row = document.createElement('div');
    row.className = 'issues-work-actions';
    footer.append(row);
    paintError(footer);
    if (delivery && delivery.data?.chatId === linked?.id && (!delivery.data?.repoId || delivery.data.repoId === selectedRepoId)) {
      row.append(text('strong', `Merged to ${String(delivery.data?.targetBranch || 'workspace')}`));
      if (delivery.data?.cleanupRequested && (!delivery.data?.worktreeRemoved || !delivery.data?.branchRemoved)) row.append(action('Retry cleanup', 'gitWorktree', () => void retryCleanup(), false, busy()));
      if (delivery.data?.cleanupError) footer.append(text('p', String(delivery.data.cleanupError), 'issues-work-error'));
      if (!linked?.worktreeRoot) return;
    }
    if (!linked) { row.append(text('span', 'Send this issue to chat to start work.', 'issues-work-note')); return; }
    if (sourceRunning()) {
      row.append(text('span', 'A chat is working in this checkout. Wait for it to finish before delivering changes.', 'issues-work-note'));
      if (getChatRunActivity(linked.id, linked) === 'running') row.append(action('Stop', 'close', () => { void import('../chat/stop-generation').then((m) => m.stopGeneration(linked.id)); }));
      return;
    }
    if (busy()) { row.append(text('span', 'Applying reviewed work…', 'issues-work-note')); return; }
    if (loading) return;
    if (!reviewed?.ok) { row.append(action('Review work', 'gitWorktree', () => select('Work'))); return; }
    row.append(text('span', `${reviewed.sourceBranch} → ${reviewed.targetBranch}`, 'issues-work-path'));
    if (!confirming) {
      row.append(action('Refresh', 'refresh', () => void inspect(), false, loading));
      if (reviewed.dirty) row.append(action('Commit', 'gitCommit', () => { confirming = true; select('Work'); paintFooter(); }, false, reviewed.sourceBranch === 'HEAD'));
      if (reviewed.isolated) row.append(action(reviewed.dirty ? 'Commit & merge' : 'Merge', 'gitMerge', () => { confirming = true; select('Work'); paintFooter(); }, true, loading || reviewed.sourceBranch === 'HEAD' || reviewed.targetBranch === 'HEAD' || Boolean(reviewed.conflict) || !reviewed.dirty && !reviewed.ahead));
      if (reviewed.conflict) row.append(action('Resolve in chat', 'appChat', () => { select('Chat'); sharedChat?.focus(`Resolve the merge conflicts with ${reviewed?.targetBranch} in this issue worktree, rerun verification, and return the work for review. Do not merge or remove the worktree.`); }));
      return;
    }
    const label = document.createElement('label');
    label.className = 'issues-work-field';
    label.append(text('span', 'Commit message'));
    const input = document.createElement('input');
    input.value = commitDrafts.get(id) ?? `[${id}] ${issue.title}`;
    input.addEventListener('input', () => commitDrafts.set(id, input.value));
    label.append(input);
    if (reviewed.dirty) footer.append(label, text('p', 'Commits all changes listed in this checkout, including staged and untracked files.', 'issues-work-note'));
    const choices = document.createElement('div');
    choices.className = 'issues-work-actions';
    if (reviewed.isolated && !request().mirror && !selectedRepo()?.together) {
      const cleanupLabel = document.createElement('label');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = cleanup;
      checkbox.addEventListener('change', () => { cleanup = checkbox.checked; });
      cleanupLabel.append(checkbox, text('span', 'Remove worktree and branch after merge'));
      choices.append(cleanupLabel);
    }
    footer.append(choices);
    const confirm = document.createElement('div');
    confirm.className = 'issues-work-actions';
    confirm.append(action('Cancel', 'close', () => { confirming = false; paintFooter(); }));
    if (reviewed.dirty) confirm.append(action('Commit only', 'gitCommit', () => void perform('Commit')));
    if (reviewed.isolated) confirm.append(action(`Merge into ${reviewed.targetBranch}`, 'gitMerge', () => void perform('Merge'), true));
    footer.append(confirm);
  }
  function select(next: IssueWorkspaceTab): void {
    if (next !== 'Chat') { sharedChat?.dispose(); sharedChat = undefined; }
    tab = next;
    options.onTab(next);
    issueBody.hidden = next !== 'Issue';
    content.hidden = next === 'Issue';
    for (const button of tablist.querySelectorAll<HTMLButtonElement>('button')) {
      button.setAttribute('aria-selected', String(button.dataset.tab === next));
      button.tabIndex = button.dataset.tab === next ? 0 : -1;
    }
    issueBody.setAttribute('aria-labelledby', `${key}-Issue`);
    content.setAttribute('aria-labelledby', `${key}-${next}`);
    if (next === 'Work') { paintWork(); if (!loading && (!reviewed || inspectedPath !== (chat()?.worktreeRoot || current().workspacePath))) void inspect(); }
    else if (next === 'Chat') void paintChat();
    else if (next === 'Activity') paintActivity();
    paintFooter();
    queueMicrotask(notifyAskQuestionDisplayContextChanged);
  }
  for (const name of ['Issue', 'Work', 'Chat', 'Activity'] as const) {
    const button = document.createElement('button');
    button.type = 'button';
    button.id = `${key}-${name}`;
    button.dataset.tab = name;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', name === 'Issue' ? `${key}-issue` : `${key}-work`);
    button.textContent = name;
    button.addEventListener('click', () => select(name));
    tablist.append(button);
  }
  tablist.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...tablist.querySelectorAll<HTMLButtonElement>('button')];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    event.preventDefault();
    buttons[next].focus();
    select(buttons[next].dataset.tab as IssueWorkspaceTab);
  });
  issueBody.id = `${key}-issue`;
  content.id = `${key}-work`;
  issueBody.setAttribute('role', 'tabpanel');
  content.setAttribute('role', 'tabpanel');
  sticky.append(tablist);
  panel.append(content, footer);
  const unsubscribe = subscribeChatRunActivity(() => {
    if (disposed) return;
    paintSummary();
    if (tab === 'Work' && !isChatStreaming(chat()?.id ?? '')) { reviewed = undefined; void inspect(); }
    paintFooter();
  });
  const unsubscribeQuestions = subscribeIssueChatQuestions(paintSummary);
  const unsubscribeForeground = subscribeInstances(() => {
    if (disposed || tab !== 'Chat') return;
    if (canBorrowComposer()) {
      if (!sharedChat) void paintChat();
    } else {
      sharedChat?.dispose();
      sharedChat = undefined;
    }
  });
  const unsubscribeEnd = subscribeChatStreamEnd((chatId) => {
    if (chatId !== chat()?.id) return;
    queueMicrotask(() => {
      if (disposed) return;
      paintSummary();
        if (tab === 'Work') { reviewed = undefined; void inspect(); }
      paintFooter();
    });
  });
  cleanup = chat()?.chatWorktreeManaged === true;
  paintSummary();
  select(tab);
  return { select, dispose: () => { disposed = true; generation++; sharedChat?.dispose(); queueMicrotask(notifyAskQuestionDisplayContextChanged); unsubscribe(); unsubscribeEnd(); unsubscribeQuestions(); unsubscribeForeground(); } };
}
