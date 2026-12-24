import { showToast } from './toast';
import { reportBackgroundError } from '../boot/report-background-error';
import { isChatStreaming } from '../chat/streaming-state';
import { gitCommit, gitDiff, gitStage } from '../state/git-api';
import { isWorkspaceGitRepo } from '../state/git-workspace';
import { getActiveChat, saveSessionsNow, sessionState, touchChat } from '../state/sessions';
import { getWorkspacePath } from '../state/workspace';
import { resolveEffectiveChatModelBinding } from '../models/selection';
import type { Chat } from '../types';
import { getPerFileChangeSummary, type FileChangeSummary } from '../usage/code-change-ledger';
import { forgeStatus } from '../state/forge-api';
import { setStatus } from './status';
import { runSettingsAction } from './settings-controls';
import { findPrimaryTurnChangesCard } from './chat-turn-changes';
import { fetchGitCommitMessage } from './git-commit-message-client';
import { commitTargetsFor, type CommitTarget } from './code-change-commit-targets';
import { readRepoStatus } from './scc-repo-status';
import { chatShipFacts, getLiveCheckoutBranch, refreshSidebarGitFacts, subscribeSidebarGitState } from './sidebar-git-state';
import { createIcon } from './icon';
import { setAttributeIfChanged } from './dom-write';
import {
  deriveShipState,
  describePullRequestState,
  findCreatedPullRequest,
  type ShipPullRequest,
  type ShipState,
} from './code-change-ship-state';

const CREATE_PR_SKILL_ID = 'create-pr';
const ACTIONS_HOST_ID = 'codeChangeStripActions';
const BTN_COMMIT_ID = 'btnCodeChangeCommit';
const BTN_PR_ID = 'btnCodeChangeCreatePr';
const SHIP_STATUS_ID = 'codeChangeShipStatus';
const GIT_CACHE_MS = 8_000;
const FORGE_CACHE_MS = 60_000;
const COMMIT_TITLE = 'Stage and commit files changed in this chat';

let actionsHost: HTMLElement | null = null;
let commitBtn: HTMLButtonElement | null = null;
let prBtn: HTMLButtonElement | null = null;
let initialized = false;
let busy = false;
let gitCache: { path: string; isRepo: boolean; at: number } | null = null;
const forgeCache = new Map<string, { at: number; supported: boolean; reason: string }>();
let syncGen = 0;

/** Git cwd for the active chat (worktree when set). */
function gitCwdForChat(chat: Chat): string | undefined {
  const worktree = chat.worktreeRoot?.trim();
  if (worktree) return worktree;
  const workspace = getWorkspacePath().trim();
  return workspace || undefined;
}

async function workspaceHasGitRepo(chat: Chat): Promise<boolean> {
  const path = gitCwdForChat(chat) ?? '';
  const now = Date.now();
  if (gitCache && gitCache.path === path && now - gitCache.at < GIT_CACHE_MS) {
    return gitCache.isRepo;
  }
  const isRepo = await isWorkspaceGitRepo(path || undefined);
  gitCache = { path, isRepo, at: now };
  return isRepo;
}

export function invalidateCodeChangeStripActionsGitCache(): void {
  gitCache = null;
  forgeCache.clear();
}

/** Create PR needs a forge the gh CLI can reach; the reason is shown when it cannot. */
async function forgeSupport(cwd: string | undefined): Promise<{ supported: boolean; reason: string }> {
  const key = cwd ?? '';
  const known = forgeCache.get(key);
  if (known && Date.now() - known.at < FORGE_CACHE_MS) return known;
  let next: { at: number; supported: boolean; reason: string };
  try {
    const status = await forgeStatus(cwd);
    next = { at: Date.now(), supported: status.supported, reason: status.reason };
  } catch (error) {
    next = { at: Date.now(), supported: false, reason: error instanceof Error ? error.message : 'GitHub is not reachable' };
  }
  forgeCache.set(key, next);
  return next;
}

/** The chat's changed files and where they stand in Git right now. */
function shipStateFor(chat: Chat): { rows: FileChangeSummary[]; state: ShipState; cwd: string | undefined } {
  const rows = getPerFileChangeSummary(chat);
  const cwd = gitCwdForChat(chat);
  const facts = cwd && rows.length ? chatShipFacts(chat, cwd, rows, true) : null;
  return { rows, cwd, state: deriveShipState({ chat, rows, cwd: cwd ?? '', facts }) };
}

/** Keep the pull request `gh pr create` printed, whether the card or the agent ran it. */
function rememberCreatedPullRequest(chat: Chat, fromIndex = 0): boolean {
  if (chat.historyLoaded === false) return false;
  const created = findCreatedPullRequest(chat.history.slice(fromIndex));
  if (!created) return false;
  const stored = chat.codeChangePullRequest;
  if (stored?.number === created.number && stored.url === created.url) return true;
  chat.codeChangePullRequest = created;
  touchChat(chat);
  saveSessionsNow();
  return true;
}

async function openPullRequestInBrowser(url: string): Promise<void> {
  const { openExternalGitUrl } = await import('../chat/issues/git-actions');
  openExternalGitUrl(url);
}

/** `PR #42 · Open`: open and draft PRs open in Source Control; the arrow always opens the browser. */
function paintShipStatus(host: HTMLElement, state: ShipState, cwd: string | undefined, unavailable?: string): void {
  const pr: ShipPullRequest | undefined = state.kind === 'pr' || state.kind === 'uncommitted' ? state.pr : undefined;
  if (pr) {
    const status = describePullRequestState(pr.state);
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'chat-turn-changes__action chat-turn-changes__pr';
    link.dataset.prState = pr.state;
    link.append(createIcon(pr.state === 'merged' ? 'gitMerge' : pr.state === 'closed' ? 'gitPullRequestClosed' : pr.state === 'draft' ? 'gitPullRequestDraft' : 'gitPullRequest', { size: 13 }),
      `PR #${pr.number}${status ? ` · ${status}` : ''}`);
    const inApp = pr.state === 'open' || pr.state === 'draft';
    link.title = inApp ? `Open pull request #${pr.number} in Source Control` : `Open pull request #${pr.number} in the browser`;
    link.addEventListener('click', () => {
      if (inApp) void import('./source-control-center').then((m) => m.openSourceControlCenter({ section: 'pulls', cwd, pr: pr.number }));
      else void openPullRequestInBrowser(pr.url);
    });
    const external = document.createElement('button');
    external.type = 'button';
    external.className = 'chat-turn-changes__action chat-turn-changes__pr-external';
    external.append(createIcon('externalLink', { size: 12 }));
    external.title = `Open pull request #${pr.number} in the browser`;
    external.setAttribute('aria-label', external.title);
    external.addEventListener('click', () => void openPullRequestInBrowser(pr.url));
    host.replaceChildren(link, external);
    host.hidden = false;
    return;
  }
  if (state.kind === 'committed') {
    const label = document.createElement('span');
    label.className = 'chat-turn-changes__committed';
    label.append(createIcon('check', { size: 13 }), state.branch ? `Committed to ${state.branch}` : 'Committed');
    if (unavailable) label.title = unavailable;
    host.replaceChildren(label);
    host.hidden = false;
    return;
  }
  host.replaceChildren();
  host.hidden = true;
}

function gitWritesAllowed(chat: Chat): boolean {
  const modeId = chat.modeId ?? 'build';
  return modeId !== 'plan' && modeId !== 'super-plan';
}

function ensureActionButtons(): {
  host: HTMLElement | null;
  commit: HTMLButtonElement | null;
  pr: HTMLButtonElement | null;
  ship: HTMLElement | null;
} {
  const card = findPrimaryTurnChangesCard();
  if (!card) {
    actionsHost = null;
    commitBtn = null;
    prBtn = null;
    return { host: null, commit: null, pr: null, ship: null };
  }

  const existingHost = card.querySelector(`#${ACTIONS_HOST_ID}`) as HTMLElement | null;
  const existingCommit = card.querySelector(`#${BTN_COMMIT_ID}`) as HTMLButtonElement | null;
  const existingPr = card.querySelector(`#${BTN_PR_ID}`) as HTMLButtonElement | null;
  if (existingHost && existingCommit && existingPr) {
    actionsHost = existingHost;
    commitBtn = existingCommit;
    prBtn = existingPr;
    return { host: actionsHost, commit: commitBtn, pr: prBtn, ship: card.querySelector<HTMLElement>(`#${SHIP_STATUS_ID}`) };
  }

  return { host: null, commit: null, pr: null, ship: null };
}

function setButtonsBusy(on: boolean): void {
  busy = on;
  if (commitBtn) {
    commitBtn.disabled = on;
    commitBtn.setAttribute('aria-disabled', on ? 'true' : 'false');
    commitBtn.setAttribute('aria-busy', on ? 'true' : 'false');
  }
  if (prBtn) {
    prBtn.disabled = on;
    prBtn.setAttribute('aria-disabled', on ? 'true' : 'false');
    prBtn.setAttribute('aria-busy', on ? 'true' : 'false');
  }
}

function markShipHandled(chat: Chat): void {
  chat.codeChangeShipHandled = true;
  touchChat(chat);
  saveSessionsNow();
  syncCodeChangeStripActionsVisibility();
}

async function runSkillTurn(
  chat: Chat,
  skillId: string,
  userText: string,
): Promise<{ ok: boolean; historyStart: number }> {
  const historyStart = chat.history.length;
  const { sendProgrammaticChatText } = await import('../chat/messaging');
  await sendProgrammaticChatText(chat, userText, {
    requiredSkillId: skillId, clearComposerOnSend: false, requireCompletedTurn: true, titleSeed: userText,
  });
  return { ok: true, historyStart };
}

async function onCommitClick(control: HTMLButtonElement): Promise<void> {
  const chat = getActiveChat();
  if (busy || isChatStreaming(chat.id)) {
    showToast('Wait for the current turn to finish');
    return;
  }
  if (!gitWritesAllowed(chat)) {
    setStatus('err', 'Commit is not available in Plan mode');
    return;
  }
  // Only files Git still shows as changed; all of them while that is unknown.
  const { rows, state } = shipStateFor(chat);
  const changed = state.kind === 'uncommitted' ? state.pending : rows;
  if (changed.length === 0) {
    setStatus('err', 'No file paths recorded for this chat');
    return;
  }

  const cwd = gitCwdForChat(chat);
  const workspace = getWorkspacePath();
  const historyLength = chat.history.length;
  const chatBinding = resolveEffectiveChatModelBinding(chat);
  const controller = new AbortController();
  const progress = (text: string) => { if (control.lastChild) control.lastChild.textContent = text; };
  setButtonsBusy(true);
  try {
    if (!cwd || !(await isWorkspaceGitRepo(cwd))) {
      setStatus('err', 'This workspace is not a git repository');
      return;
    }
    const targets = await commitTargetsFor(changed, cwd);
    if (!targets.length) {
      setStatus('err', 'No files from this chat are in a git repository of this workspace');
      return;
    }
    const committed: CommitTarget[] = [];
    const failed: string[] = [];
    const empty: string[] = [];
    // A repository that fails never stops the others or hides their result.
    for (const target of targets) {
      const result = await commitTarget(target, chat, chatBinding, controller.signal, progress)
        .catch((err: unknown): CommitOutcome => ({ error: err instanceof Error ? err.message : 'Commit failed' }));
      if ('committed' in result) committed.push(target);
      else (result.empty ? empty : failed).push(targets.length > 1 ? `${target.label}: ${result.error}` : result.error);
    }
    const problems = committed.length ? failed : [...failed, ...empty];
    if (committed.length) {
      if (!failed.length && chat.history.length === historyLength && !isChatStreaming(chat.id)) markShipHandled(chat);
      const names = committed.map((target) => target.label);
      if (failed.length) problems.unshift(`Committed to ${names.join(', ')}`);
      else showToast(names.length > 1 ? `Committed chat changes to ${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : 'Committed chat changes');
      // The card judges each file by its own repository, so read those again too.
      await Promise.all(committed.filter((target) => target.cwd !== cwd).map((target) => readRepoStatus({ absPath: target.cwd }).catch(() => undefined)));
      refreshSidebarGitFacts(workspace, true);
      if (cwd !== workspace) refreshSidebarGitFacts(cwd, true, false);
      void import('./git-panel').then((panel) => panel.refreshGitPanel())
        .catch((error) => reportBackgroundError('chat-commit-refresh', error));
    }
    if (problems.length) setStatus('err', problems.join('. '));
  } catch (err) {
    setStatus('err', err instanceof Error ? err.message : 'Commit failed');
  } finally {
    setButtonsBusy(false);
    syncCodeChangeStripActionsVisibility();
  }
}

/** `empty`: there was nothing here to commit, which only matters when no other repository had anything either. */
type CommitOutcome = { committed: true } | { error: string; empty?: boolean };

/** Stage, describe and commit the chat's files in one repository. */
async function commitTarget(
  target: CommitTarget,
  chat: Chat,
  chatBinding: ReturnType<typeof resolveEffectiveChatModelBinding>,
  signal: AbortSignal,
  progress: (text: string) => void,
): Promise<CommitOutcome> {
  const { cwd } = target;
  progress('Staging…');
  let stagedAny = false;
  for (const step of target.stage) {
    const stageRes = await gitStage(step);
    if (!stageRes.ok) return { error: stageRes.error ?? 'Could not stage files' };
    if (stageRes.stagedPaths?.length !== 0) stagedAny = true;
  }
  if (!stagedAny) return { error: 'No files from this chat still exist to commit', empty: true };

  const staged = await gitDiff({ cached: true, forCommit: true, cwd });
  if (!staged.ok || !staged.commitSnapshot) {
    return { error: staged.error ?? 'Could not read staged changes. Restart Minnow and retry' };
  }
  if (!staged.files?.length || !staged.patch?.trim()) return { error: 'No staged changes to commit', empty: true };

  progress('Generating commit message…');
  const message = await fetchGitCommitMessage({
    changedPaths: staged.files.map((file) => file.path),
    patch: staged.patch,
    scope: 'staged',
    chatBinding,
    signal,
  });
  if (message.error || !message.text?.trim()) return { error: message.error ?? 'No commit message generated' };
  if (!gitWritesAllowed(chat)) return { error: 'Commit is not available in Plan mode' };

  progress('Committing…');
  const committed = await gitCommit({
    cwd,
    message: message.text.trim(),
    stagedOnly: true,
    expectedSnapshot: staged.commitSnapshot,
  });
  return committed.ok ? { committed: true } : { error: committed.error ?? 'Commit failed' };
}

async function onCreatePrClick(): Promise<void> {
  const chat = getActiveChat();
  if (busy || isChatStreaming(chat.id)) {
    showToast('Wait for the current turn to finish');
    return;
  }
  if (!gitWritesAllowed(chat)) {
    setStatus('err', 'Create PR is not available in Plan mode');
    return;
  }
  if (!(await workspaceHasGitRepo(chat))) {
    setStatus('err', 'This workspace is not a git repository');
    syncCodeChangeStripActionsVisibility(chat);
    return;
  }

  setButtonsBusy(true);
  setStatus('spin', 'Creating pull request…');
  const userText =
    'Push the current branch if needed, then open a GitHub pull request for the work in this chat. Summarize why in the PR body.';
  const cwd = gitCwdForChat(chat);
  try {
    const { historyStart } = await runSkillTurn(chat, CREATE_PR_SKILL_ID, userText);
    // Only gh's own output of `gh pr create` proves a PR was opened.
    if (rememberCreatedPullRequest(chat, historyStart)) {
      showToast('Pull request created');
    } else {
      setStatus('err', 'PR was not created — check the assistant reply');
    }
  } catch (err) {
    setStatus('err', err instanceof Error ? err.message : 'Create PR failed');
  } finally {
    // The new PR's state comes from the forge list, so read it now.
    if (cwd) refreshSidebarGitFacts(cwd, true);
    setButtonsBusy(false);
    syncCodeChangeStripActionsVisibility(chat);
  }
}

function wireActionButtons(): void {
  const { commit, pr } = ensureActionButtons();
  if (!commit || !pr) return;
  if (commit.dataset.stripActionBound === '1') return;
  commit.dataset.stripActionBound = '1';
  pr.dataset.stripActionBound = '1';
  commit.addEventListener('click', () => void runSettingsAction(commit, 'Committing…', () => onCommitClick(commit)));
  pr.addEventListener('click', () => void runSettingsAction(pr, 'Creating PR…', onCreatePrClick));
}

/** A card names its branch only while the checkout is on another one. */
function syncBranchLabels(): void {
  for (const label of document.querySelectorAll<HTMLElement>('.chat-turn-changes__branch[data-branch]')) {
    const live = getLiveCheckoutBranch(label.dataset.checkout);
    if (live && label.hidden !== (live === label.dataset.branch)) label.hidden = live === label.dataset.branch;
  }
}

/**
 * Paint the primary card's Git controls from where the chat's files stand now:
 * uncommitted → [Create PR] [Commit]; committed to trunk → "Committed to main";
 * committed on a branch → that plus [Create PR]; a pull request → its link.
 */
export function syncCodeChangeStripActionsVisibility(chat?: Chat | null): void {
  if (!sessionState) return;
  const active = getActiveChat();
  // A background chat's work renderer must not hide another chat's controls.
  if (chat && chat.id !== active?.id) return;
  const gen = ++syncGen;
  wireActionButtons();
  syncBranchLabels();
  const { host, commit, pr, ship } = ensureActionButtons();
  if (!host || !commit || !pr) return;

  if (active) rememberCreatedPullRequest(active);
  const { state, cwd } = active ? shipStateFor(active) : { state: { kind: 'none' } as ShipState, cwd: undefined };

  void (async () => {
    const hasGit = active && state.kind !== 'none' ? await workspaceHasGitRepo(active) : false;
    const forge = hasGit && !(state.kind === 'pr' || (state.kind === 'committed' && state.onTrunk) || (state.kind === 'uncommitted' && state.pr))
      ? await forgeSupport(cwd) : null;
    if (!sessionState || gen !== syncGen || getActiveChat()?.id !== active?.id) return;

    const allowed = active ? gitWritesAllowed(active) : false;
    const visible = Boolean(hasGit && allowed && state.kind !== 'none');
    const showCommit = visible && state.kind === 'uncommitted';
    const prOffered = visible && !!forge && (state.kind === 'uncommitted' || (state.kind === 'committed' && !state.onTrunk));
    const unavailable = forge && !forge.supported ? `Create PR is unavailable: ${forge.reason}` : undefined;

    host.hidden = !visible;
    commit.hidden = !showCommit;
    pr.hidden = !(prOffered && forge?.supported);
    commit.title = showCommit && prOffered && unavailable ? `${COMMIT_TITLE}. ${unavailable}` : COMMIT_TITLE;
    if (ship) paintShipStatus(ship, visible ? state : { kind: 'none' }, cwd, prOffered ? unavailable : undefined);
    // The card hides its controls row without this. Transcript CSS cannot ask with `:has(:not([hidden]))`:
    // that made Chromium re-check `:has()` rules for every element a streaming reply inserted.
    const controls = host.closest('.chat-turn-changes__controls');
    if (controls) setAttributeIfChanged(controls, 'data-actions', !commit.hidden || !pr.hidden || ship?.hidden === false ? '' : null);
    if (!visible) {
      commit.disabled = true;
      pr.disabled = true;
      return;
    }
    commit.disabled = busy;
    pr.disabled = busy;
    commit.setAttribute('aria-disabled', busy ? 'true' : 'false');
    pr.setAttribute('aria-disabled', busy ? 'true' : 'false');
  })();
}

/** Wire turn-change action buttons once at boot. */
export function initCodeChangeStripActions(): void {
  if (initialized) {
    syncCodeChangeStripActionsVisibility();
    return;
  }
  initialized = true;
  wireActionButtons();
  // Fresh Git facts (status, branches, PRs) can change what the card offers.
  subscribeSidebarGitState(() => syncCodeChangeStripActionsVisibility());
  syncCodeChangeStripActionsVisibility();
}
