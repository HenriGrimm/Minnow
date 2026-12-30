import { loadDefaultModelValue } from '../models/selection';
import { getSharedChatHost } from './shared-chat-host-state';
import { showToast } from './toast';
﻿import { reportBackgroundError } from '../boot/report-background-error';
import { isChatsWorkspacePath } from '../lib/chats-workspace';
import { clearAttachments } from '../attachments/store';
import { decodeModelSelectKey } from '../lib/model-select-key';
import { routerChatModelLabel, getRouterConfigSync, saveRouterConfig } from '../models/routers';
import { normalizeWorkspacePath, workspacePathsEqual } from '../lib/normalize-workspace-path';
import { isChatStreaming } from '../chat/streaming-state';
import { subscribeFirstMessageSubmission } from '../chat/first-message-submission';
import { isChatArchived, setChatArchived } from '../state/chat-archive';
import { stopGeneration } from '../chat/stop-generation';
import {
  createGroup,
  deleteGroup,
  findGroupById,
  buildSortedWorkspaceSidebarEntries,
  getSidebarEntryActivityAt,
  getGroupsForWorkspace,
  isChatPinned,
  renameGroup,
  setChatPinned,
  splitPinnedChats,
  toggleGroupCollapsed,
} from '../state/chat-groups';
import { appConfirm } from './app-dialog';
import { createIcon } from './icon';
import { agentMarkStateFromLabel, fillProducerLogo, type AgentMarkState } from './agent-model-mark';
import { chatGitState, initSidebarGitState, isChatWorkFinished, subscribeSidebarGitState, syncChatGitState } from './sidebar-git-state';
import { automationSidebarRows, takeAutomationsGroup } from './sidebar-automations';
import { syncSidebarNeedsYou } from './sidebar-needs-you';
import { getComputers, subscribeSharedLeads } from '../api/computers';
import { continueOnItems } from './computers/move-chat';
import { syncLinkedChatMark } from './linked-chats';
import { leadElsewhereFor, openChatElsewhere, sharedChatsOf } from './computers/shared-lead';
import { computersNeedingYou, takeComputersSection } from './computers/sidebar-computers';
import { formatWorkDuration } from '../chat/transcript-turns';
import { isChatAppForeground } from './chat-mount';
import { teardownCodeBrainMapBeforeChatPaint } from './code-brain-map';
import { syncComposerFromStreamingState } from './composer-send';
import { syncGoalActiveHint } from './goal-active-hint';
import { syncLoopActiveHint } from './loop-active-hint';
import { syncGoalEvalUi } from './goal-eval-status';
import { isGoalEvaluating } from '../chat/goal/evaluating-state';
import { syncTodoPanel } from './todo-panel';
import {
  createEmptyChatObject,
  ensureChatHistoryLoaded,
  findChatById,
  formatDraftChatSidebarName,
  getActiveChat,
  getChatMessageCount,
  getSidebarListedChatsForWorkspace,
  getUnassignedChats,
  isEphemeralEmptyChat,
  isHiddenFromMainSidebar,
  markSessionScalarsDirty,
  onWorkspaceChanged,
  rememberActivatedChat,
  pruneEphemeralEmptyChats,
  removeChatByIdAsync,
  sessionState,
  touchChat,
  recordChatMessage,
  scheduleSaveSessions,
  type RemoveChatResult,
} from '../state/sessions';
import { getWorkspacePath, workspaceNameForPath } from '../state/workspace';
import * as deck from './workspace-deck';
import { changeWorkspaceIcon } from './workspace-icon';
import { getCurrentRoute } from '../os/router';
import { compareSidebarChats } from '../state/session-workspace-scope';
import { normalizeModeId, workflowSkillForMode, type ModeId } from '../chat/modes/types';
import { normalizePlanPath } from '../chat/plans/plan-path';
import type { Chat, ChatGroup, Message } from '../types';
import {
  applySidebarVisuals,
  closeMobileSidebar,
} from './layout';
import { notifyAskQuestionDisplayContextChanged } from '../chat/ask-question-display';
import { syncAskQuestionModalOnChatSwitch } from './question-cards-modal';
import {
  scheduleChatHistoryPendingPaint,
  renderChatFromHistory,
  renderChatInForegroundShell,
  renderStatsForChat,
  showCachedModelInfo,
} from './messages';
import {
  formatChatItemCodeChangeAria,
  updateCodeChangeStrip,
} from './code-change-strip';
import { updateWorkspaceCodeChangeDisplay } from './workspace-code-change';
import { syncModeSelectorFromActiveChat } from './mode-selector';
import { syncComposerReasoningEffortFromActiveChat } from './composer-reasoning-effort';
import { syncComposerPinnedSkillFromActiveChat } from './composer-pinned-skill';
import { syncChatLinkChipsFromActiveChat } from './chat-link-chips';
import { syncComposerRunTargetFromActiveChat } from './composer-run-target';
import { clearPanelCwdUserOverride, syncPanelFromActiveChat } from './git-panel';
import { buildDefaultPinnedSkillForNewChat } from '../skills/config';
import { dismissCodeOverviewForNavigation, isCodeOverviewOpen } from './code-overview';
import {
  dismissDevServerScreenForNavigation,
  isDevServerScreenOpen,
} from './dev-server-screen';
import { onModelRoutingActiveChatChanged } from './settings-model-routing';
import { syncWorkAgentDevFromActiveChat } from './work-agent-dev';
import { updateModelLoadUnloadButtons } from '../api/models';
import { scheduleCapabilityProbeForSelectValue } from '../providers/first-load-probe';
import { restoreChatColumnOnChatSelect } from './workspace-split-resize';
import { updateModelStateDot } from './model-state-dot';
import { syncModelSelectPicker } from './model-select-picker';
import {
  applyDefaultModelToChat,
  persistDefaultModelValue,
  readDefaultModelBinding,
} from './default-model';
import { syncActiveChatModelUi, onActiveChatModelChange } from './chat-model-ui';
import { setStatus } from './status';
import { canBecomeLead, findWorkspaceLead, leadChildState, setLeadChatsElsewhere, syncChatItemLeadMark, takeLeadRow } from './sidebar-lead';
import { getActiveComposerSurface } from './composer-surface';
import type { ComposerDrop } from './composer-drop';
import {
  applyChatItemDotClasses,
  applyGroupHeaderDotClasses,
  getChatItemDotContext,
  isChatItemDotVisible,
  maybeMarkChatUnreadAfterLeave,
  recordChatOpened,
  resolveChatItemDotState,
  resolveGroupHeaderDotState,
  syncChatItemDotsInDom,
} from './chat-item-dot';
import {
  applyChatItemLoopIcon,
  createChatItemLoopIcon,
  resolveChatItemLoopIconState,
  syncChatItemLoopIconsInDom,
} from './chat-item-loop-icon';
import { acknowledgeChatViewed } from '../notifications/acknowledge';
import { syncChatItemWorktreeIcon } from './chat-item-worktree-icon';
import { hasComposerDraft } from '../state/session-workspace-scope';
import { getChatsForWorkspace, isSidebarListedChat } from '../state/session-workspace-scope';
import { AGENT_CHILD_PAGE_SIZE, AGENT_VISUAL_DEPTH_LIMIT, agentChatStatusLabel, chatLink, chatReadOnlyReason, hasUnsettledAgentWork, isAgentChatActive, projectChatRelationships, sortAgentChats, type ChatRelationships } from '../state/chat-relationships';
import { isChatRunningRemotely } from '../chat/remote-turn-state';
import { markPreviewOccluder } from './preview-occlusion';
import {
  flushActiveComposerDraftBeforeNewChat,
  resetComposerForEphemeralReuse,
  switchComposerDraft,
} from './composer-draft';
import { isMainColumnOverlaySuppressingChatDom } from './main-column-overlay';
import { hasCurrentChatSurface } from './chat-surface-state';
import { isShellOverlayOpen } from './shell-overlay-state';
import { isTypingTarget } from './a11y/typing-target';
import { setAttributeIfChanged } from './dom-write';

/** Pointer dwell on a chat row before its transcript is prefetched. */
const HOVER_PREFETCH_DELAY_MS = 150;

const selectedChatIds = new Set<string>();
let lastSelectedChatId: string | null = null;

// ── Selection ────────────────────────────────────────────────────────────────

function clearChatSelection(): void {
  if (selectedChatIds.size === 0) return;
  selectedChatIds.clear();
  lastSelectedChatId = null;
  document.querySelectorAll<HTMLElement>('.chat-item-row--selected').forEach((el) => {
    el.classList.remove('chat-item-row--selected');
  });
  syncArchiveBulkBar();
}

function toggleChatSelected(chatId: string): void {
  if (selectedChatIds.has(chatId)) {
    selectedChatIds.delete(chatId);
  } else {
    selectedChatIds.add(chatId);
    lastSelectedChatId = chatId;
  }
  updateSelectionVisuals();
}

function selectRangeTo(toId: string): void {
  const list = document.getElementById('chatList');
  if (!list || !lastSelectedChatId) {
    selectedChatIds.add(toId);
    lastSelectedChatId = toId;
    updateSelectionVisuals();
    return;
  }
  const rows = [...list.querySelectorAll<HTMLElement>('.chat-item-row[data-chat-id]')];
  const fromIdx = rows.findIndex((r) => r.dataset.chatId === lastSelectedChatId);
  const toIdx = rows.findIndex((r) => r.dataset.chatId === toId);
  if (fromIdx < 0 || toIdx < 0) {
    selectedChatIds.add(toId);
    lastSelectedChatId = toId;
    updateSelectionVisuals();
    return;
  }
  const [lo, hi] = fromIdx <= toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
  for (let i = lo; i <= hi; i++) {
    const id = rows[i].dataset.chatId;
    if (id) selectedChatIds.add(id);
  }
  updateSelectionVisuals();
}

function updateSelectionVisuals(): void {
  const list = document.getElementById('chatList');
  if (!list) return;
  list.querySelectorAll<HTMLElement>('.chat-item-row[data-chat-id]').forEach((row) => {
    row.classList.toggle('chat-item-row--selected', selectedChatIds.has(row.dataset.chatId ?? ''));
  });
  syncArchiveBulkBar();
}

/** Refresh composer model UI from the active chat (default #modelSelect stays put). */
export function syncModelSelectForActiveChat(): void {
  syncActiveChatModelUi();
}

export { onActiveChatModelChange };

/** Global default model changed via header picker or menubar chip. */
export async function onModelSelectChange(): Promise<void> {
  const sel = document.getElementById('modelSelect') as HTMLSelectElement;
  const savingDefault = persistDefaultModelValue(sel.value).catch((error) => {
    setStatus('err', (error as Error).message);
  });
  updateModelStateDot(sel.value);
  updateModelLoadUnloadButtons();
  syncModelSelectPicker();
  showCachedModelInfo();
  scheduleCapabilityProbeForSelectValue(sel.value);
  const active = getActiveChat();
  if (isEphemeralEmptyChat(active)) {
    applyDefaultModelToChat(active);
    touchChat(active);
    scheduleSaveSessions();
  }
  syncActiveChatModelUi();
  await savingDefault;
}

// ── Workspace ────────────────────────────────────────────────────────────────

/** Refresh main column after workspace folder changes. */
export async function applyWorkspaceScopedSession(
  newPath: string,
  previousPath?: string,
  options?: { skipFileTreeSync?: boolean },
): Promise<void> {
  clearChatSelection();
  setSidebarChatView('working');
  const { activeChat, activeChanged } = await onWorkspaceChanged(newPath, previousPath);
  if (activeChanged) {
    clearAttachments();
    recordChatOpened(activeChat.id);
    syncModelSelectForActiveChat();
    renderChatFromHistory(activeChat);
    renderStatsForChat(activeChat);
    syncModeSelectorFromActiveChat();
    syncComposerReasoningEffortFromActiveChat();
    syncComposerPinnedSkillFromActiveChat();
    syncChatLinkChipsFromActiveChat();
    syncComposerRunTargetFromActiveChat();
    if (!options?.skipFileTreeSync) {
      clearPanelCwdUserOverride();
      syncPanelFromActiveChat({ forceFileTree: true });
    }
    syncWorkAgentDevFromActiveChat();
    onModelRoutingActiveChatChanged(activeChat.id);
    void import('./terminal-panel').then((m) => m.refreshTerminalHistoryForActiveChat());
  }
  renderSidebar();
}

interface AppendChatRowOptions {
  /** Workspace chats can be dragged onto groups or chats; Unassigned rows cannot. */
  draggable?: boolean;
  /** Compact name-only row when listed under a sidebar group. */
  inGroup?: boolean;
  /** Offer Pin / Unpin in the row menu (main sidebar workspace chats only). */
  pinnable?: boolean;
  /** Folder the row is listed under. */
  group?: import('../types').ChatGroup;
  /** Override default switchChat activation (e.g. Experts hub before shell opens). */
  onActivate?: (chat: Chat) => void;
  /** Override default deleteChat (e.g. Experts hub detail list refresh). */
  onDelete?: (chat: Chat) => void;
  /** Extra description an agent row adds to its accessible label and tooltip. */
  detail?: { label: string; title: string };
}

/** Accessible label and tooltip of a chat row. */
function chatRowLabels(chat: Chat, options?: AppendChatRowOptions): { label: string; title: string } {
  const inGroup = options?.inGroup === true;
  const modelLabel = routerChatModelLabel(chat) || 'No model selected';
  const codeChangeAria = inGroup ? '' : formatChatItemCodeChangeAria(chat);
  // Typing does not rename the row: an unsent chat keeps its name until a reply titles it.
  const pinLabel = isChatPinned(chat) ? 'Pinned' : '';
  const label = [chat.name, pinLabel, inGroup ? '' : modelLabel, codeChangeAria].filter(Boolean).join(', ');
  const title = [chat.name, pinLabel, modelLabel, codeChangeAria].filter(Boolean).join('\n');
  const detail = options?.detail;
  return detail ? { label: `${label}, ${detail.label}`, title: `${title}\n${detail.title}` } : { label, title };
}

/** Sidebar row highlight id. */
function sidebarHighlightChatId(): string | null {
  return sessionState?.activeId ?? null;
}

// ── Rows ─────────────────────────────────────────────────────────────────────

/** The model an agent chat actually runs on, else the one it asked for. */
function chatAgentModelId(chat: Chat): string {
  return chat.agentExecution?.resolvedModel?.modelId?.trim() || chat.modelId?.trim() || '';
}

/** Agent rows tick their clocks from one shared timer that stops once none are live. */
let agentClockTimer: ReturnType<typeof setInterval> | null = null;

function tickAgentClocks(): void {
  const clocks = document.querySelectorAll<HTMLElement>('.chat-item-agent-clock[data-started-at]');
  for (const clock of clocks) {
    const text = formatWorkDuration(Math.max(0, Date.now() - Number(clock.dataset.startedAt)));
    if (clock.textContent !== text) clock.textContent = text;
  }
  if (!clocks.length && agentClockTimer != null) { clearInterval(agentClockTimer); agentClockTimer = null; }
}

/** Live: time since the execution began, ticking. Settled: how long it took. */
function syncAgentClock(clock: HTMLElement, chat: Chat, state: AgentMarkState, label: string): void {
  const execution = chat.agentExecution;
  const startedAt = execution?.createdAt;
  let text = '';
  let ticking: string | null = null;
  if (state === 'queued' || state === 'waiting') text = label;
  else if (startedAt && state === 'running') {
    ticking = String(startedAt);
    text = formatWorkDuration(Math.max(0, Date.now() - startedAt));
    if (agentClockTimer == null && typeof setInterval === 'function') {
      agentClockTimer = setInterval(tickAgentClocks, 1000);
      (agentClockTimer as { unref?: () => void }).unref?.();
    }
  } else if (startedAt && execution?.settledAt && execution.settledAt >= startedAt) {
    text = formatWorkDuration(execution.settledAt - startedAt);
  }
  setAttributeIfChanged(clock, 'data-started-at', ticking);
  if (clock.textContent !== text) clock.textContent = text;
}

/** The provider logo leads every row; the status dot rides on its corner. */
function syncChatItemLogo(row: HTMLElement, chat: Chat): void {
  const logo = row.querySelector<HTMLElement>('.chat-item-logo');
  const modelId = chatAgentModelId(chat);
  const providerId = chat.agentExecution?.resolvedModel?.providerId ?? chat.providerId ?? '';
  const key = `${providerId}|${modelId}`;
  if (!logo || logo.dataset.model === key) return;
  logo.dataset.model = key;
  // Resolving a provider mid-turn must not detach the animated corner dot.
  const glyph = document.createElement('span');
  fillProducerLogo(glyph, modelId, providerId);
  logo.dataset.hasLogo = glyph.dataset.hasLogo;
  for (const child of Array.from(logo.childNodes)) {
    if (!(child instanceof Element && child.classList.contains('chat-item-dot'))) child.remove();
  }
  logo.prepend(...glyph.childNodes);
}

function syncChatItemPin(row: HTMLElement, chat: Chat): void {
  const pin = row.querySelector('.chat-item-pin');
  if (!isChatPinned(chat)) { pin?.remove(); return; }
  if (!pin) {
    row.querySelector('.chat-item-logo')?.after(createIcon('pin', { className: 'chat-item-pin', size: 12 }));
  }
}

/**
 * Right edge of a row: git state, then a hover action — Archive in Working,
 * Restore in Archive. Agents archive with their parent, so their rows get none.
 */
/** The copy that stayed behind says where the chat went, so it is not mistaken for the live one. */
function syncChatItemMoved(row: HTMLElement, chat: Chat): void {
  const place = chat.movedTo?.name;
  let mark = row.querySelector<HTMLElement>('.chat-item-moved');
  row.classList.toggle('chat-item-row--moved', Boolean(place));
  if (!place) { mark?.remove(); return; }
  if (!mark) {
    mark = document.createElement('span');
    mark.className = 'chat-item-moved';
    row.querySelector('.chat-item-name')?.after(mark);
  }
  mark.textContent = `on ${place}`;
}

function syncChatItemTrailing(row: HTMLElement, chat: Chat): void {
  syncChatItemLogo(row, chat);
  const titleRow = row.querySelector<HTMLElement>('.chat-item-title-row');
  const trailing = titleRow?.querySelector<HTMLElement>('.chat-item-trailing');
  const git = trailing?.querySelector<HTMLElement>('.chat-item-git');
  if (git) syncChatGitState(git, chatGitState(chat, chat.workspacePath || getWorkspacePath()));
  const archived = isChatArchived(chat);
  const archivable = !chat.agentConversation;
  let action = row.querySelector<HTMLButtonElement>('.chat-item-archive');
  let select = row.querySelector<HTMLButtonElement>('.chat-item-select');
  if (!archivable || !titleRow || !trailing) {
    action?.remove();
    select?.remove();
    return;
  }
  if (!action) {
    action = document.createElement('button');
    action.type = 'button';
    action.className = 'chat-item-archive';
    action.addEventListener('click', (event) => {
      event.stopPropagation();
      const current = findChatById(chat.id) ?? chat;
      setChatsArchivedWithUndo([current], !isChatArchived(current));
    });
    trailing.append(action);
  }
  if (action.dataset.mode !== (archived ? 'restore' : 'archive')) {
    action.dataset.mode = archived ? 'restore' : 'archive';
    action.replaceChildren(createIcon(archived ? 'unarchive' : 'archive', { size: 14 }));
    if (archived) action.append('Restore');
    action.title = archived ? 'Restore to Working' : 'Archive';
  }
  setAttributeIfChanged(action, 'aria-label', `${archived ? 'Restore' : 'Archive'} ${chat.name}`);
  // Archive view: the logo turns into a checkbox for bulk restore.
  if (!archived) { select?.remove(); return; }
  if (!select) {
    select = document.createElement('button');
    select.type = 'button';
    select.className = 'chat-item-select';
    const box = document.createElement('span');
    box.className = 'chat-item-select__box';
    select.append(box);
    select.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleChatSelected(chat.id);
    });
    titleRow.prepend(select);
  }
  const selected = selectedChatIds.has(chat.id);
  setAttributeIfChanged(select, 'aria-pressed', String(selected));
  setAttributeIfChanged(select, 'aria-label', `${selected ? 'Deselect' : 'Select'} ${chat.name}`);
}

// ── Archive feedback ─────────────────────────────────────────────────────────

const TOAST_MS = 6000;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

/** One line above the view switch, with Undo. */
function showSidebarToast(text: string, undo: () => void): void {
  const list = document.getElementById('chatList');
  if (!list) return;
  let toast = document.getElementById('chatListToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'chatListToast';
    toast.className = 'chat-list-toast';
    toast.setAttribute('role', 'status');
    const views = document.getElementById('chatListViews');
    if (views) views.append(toast); else list.after(toast);
  }
  const label = document.createElement('span');
  label.className = 'chat-list-toast__text';
  label.textContent = text;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'chat-list-toast__undo';
  button.textContent = 'Undo';
  button.addEventListener('click', () => { hideSidebarToast(); undo(); });
  toast.replaceChildren(createIcon('archive', { size: 14 }), label, button);
  toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(hideSidebarToast, TOAST_MS);
  (toastTimer as { unref?: () => void }).unref?.();
}

function hideSidebarToast(): void {
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = null;
  const toast = document.getElementById('chatListToast');
  if (toast) toast.hidden = true;
}

/** Archive or restore, then offer Undo — the row leaves the list immediately. */
export function setChatsArchivedWithUndo(chats: readonly Chat[], archived: boolean, label?: string): void {
  const targets = chats.filter(chat => isChatArchived(chat) !== archived);
  if (!targets.length) return;
  for (const chat of targets) setChatArchived(chat, archived);
  renderSidebar();
  const one = targets.length === 1 ? `“${targets[0]!.name}”` : `${targets.length} chats`;
  showSidebarToast(label ?? (archived ? (targets.length === 1 ? 'Chat archived.' : `Archived ${one}`) : `Restored ${one} to Working`), () => {
    for (const chat of targets) setChatArchived(findChatById(chat.id) ?? chat, !archived);
    renderSidebar();
  });
}

/** Shared session row builder (main sidebar + expert-scoped list). */
export function appendChatRow(
  list: HTMLElement,
  chat: Chat,
  highlightChatId: string | null,
  options?: AppendChatRowOptions,
): void {
  list.appendChild(buildChatRow(chat, highlightChatId, options));
}

let openingWorkspaceChat: Promise<unknown> | undefined;

function cancelWorkspaceChatSelection(): void {
  if (!openingWorkspaceChat) return;
  openingWorkspaceChat = undefined;
  deck.cancelPendingChat();
}

export async function openSidebarChat(id: string): Promise<void> {
  const chat = findChatById(id);
  const path = chat?.workspacePath;
  const send = window.minnow?.window?.sendCodeCommand;
  const otherProject = path && deck.inWindow(path) && !workspacePathsEqual(path, getWorkspacePath());
  if (otherProject && send && !chat?.automation && deck.integrated()) {
    const list = document.getElementById('chatList');
    const row = list?.querySelector<HTMLElement>(`[data-chat-id="${CSS.escape(id)}"]`);
    row?.setAttribute('aria-busy', 'true');
    const opening = send({ kind: 'chat', workspacePath: path, chatId: id, sidebarScrollTop: list?.scrollTop });
    openingWorkspaceChat = opening;
    try {
      const result = await opening;
      if (!result.ok) throw new Error(result.error || 'Could not open this conversation.');
    } catch (error) {
      if (openingWorkspaceChat === opening) showToast(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      row?.removeAttribute('aria-busy');
      if (openingWorkspaceChat === opening) openingWorkspaceChat = undefined;
    }
    return;
  }
  cancelWorkspaceChatSelection();
  if (otherProject) {
    const { launchCodeWithChat } = await import('../os/chat-launch');
    return launchCodeWithChat(id);
  }
  if (document.documentElement.classList.contains('mn-graphite-sidebar-open')) {
    const route = getCurrentRoute();
    if (route.appId !== 'code' || (route.codeSection ?? 'chat') !== 'chat') {
      const { launchCodeWithChat } = await import('../os/chat-launch');
      await launchCodeWithChat(id);
      return;
    }
  }
  await switchChat(id);
}

function buildChatRow(
  chat: Chat,
  highlightChatId: string | null,
  options?: AppendChatRowOptions,
): HTMLElement {
  const isActive = highlightChatId != null && chat.id === highlightChatId;
  const isSelected = selectedChatIds.has(chat.id);
  const inGroup = options?.inGroup === true;
  const isDraftOnly = getChatMessageCount(chat) === 0 && hasComposerDraft(chat);
  const displayName = chat.name;
  const labels = chatRowLabels(chat, options);

  const row = document.createElement('div');
  row.dataset.chatId = chat.id;
  row.className =
    'chat-item-row' +
    (isActive ? ' active' : '') +
    (inGroup ? ' chat-item-row--in-group' : '') +
    (isSelected ? ' chat-item-row--selected' : '') +
    (isDraftOnly ? ' chat-item-row--draft' : '');
  row.setAttribute('role', 'listitem');
  row.setAttribute('aria-label', labels.label);
  row.title = labels.title;
  row.tabIndex = 0;
  const currentChat = () => sessionState?.chats.find(entry => entry.id === chat.id) ?? chat;
  const prefetchHistoryOnIntent = () => {
    const target = currentChat();
    // Only the owning renderer can use this transcript on selection.
    if (target.workspacePath && deck.inWindow(target.workspacePath) &&
        !workspacePathsEqual(target.workspacePath, getWorkspacePath())) return;
    if (target.historyLoaded === false) {
      void ensureChatHistoryLoaded(chat.id);
    }
  };
  // Intent, not transit: sweeping the pointer down the list used to fetch and parse
  // every transcript it crossed, saturating the renderer's six sockets mid-stream.
  let hoverPrefetchTimer: ReturnType<typeof setTimeout> | undefined;
  row.addEventListener('pointerenter', () => {
    clearTimeout(hoverPrefetchTimer);
    hoverPrefetchTimer = setTimeout(prefetchHistoryOnIntent, HOVER_PREFETCH_DELAY_MS);
  });
  row.addEventListener('pointerleave', () => clearTimeout(hoverPrefetchTimer));
  row.addEventListener('focus', prefetchHistoryOnIntent);
  if (options?.draggable !== false) {
    row.draggable = true;
    row.classList.add('chat-item-row--draggable');
  } else row.draggable = false;
  row.addEventListener('click', (e) => {
    if ((e.target as Element).closest('.chat-rename-input, button, a')) return;
    if (e.shiftKey) {
      e.preventDefault();
      selectRangeTo(chat.id);
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      toggleChatSelected(chat.id);
      return;
    }
    clearChatSelection();
    lastSelectedChatId = chat.id;
    if (options?.onActivate) {
      options.onActivate(currentChat());
      return;
    }
    void openSidebarChat(chat.id);
  });
  row.addEventListener('keydown', (e) => {
    if ((e.target as Element).closest('.chat-rename-input, button, a')) return;
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const bounds = row.getBoundingClientRect();
      showChatItemContextMenu(bounds.left, bounds.bottom, currentChat(), nameSpan, options);
      document.querySelector<HTMLButtonElement>('#chatItemContextMenu button')?.focus();
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      clearChatSelection();
      lastSelectedChatId = chat.id;
      if (options?.onActivate) {
        options.onActivate(currentChat());
        return;
      }
      void openSidebarChat(chat.id);
    }
    if (e.key === 'Escape') {
      clearChatSelection();
    }
  });

  const head = document.createElement('div');
  head.className = 'chat-item-head';

  const titleRow = document.createElement('div');
  titleRow.className = 'chat-item-title-row';

  const dotCtx = getChatItemDotContext(sessionState?.activeId ?? null);
  const dotState = resolveChatItemDotState(chat, dotCtx);
  const logo = document.createElement('span');
  logo.className = 'chat-item-logo';
  logo.setAttribute('aria-hidden', 'true');
  titleRow.appendChild(logo);
  if (!inGroup) {
    const dot = document.createElement('div');
    dot.className = 'chat-item-dot';
    dot.setAttribute('aria-hidden', 'true');
    applyChatItemDotClasses(dot, dotState, row);
    logo.appendChild(dot);
  } else if (isChatItemDotVisible(dotState)) {
    row.dataset.dotState = dotState;
  }

  const nameSpan = document.createElement('span');
  nameSpan.className = 'chat-item-name';
  nameSpan.textContent = displayName;
  if (isDraftOnly) {
    nameSpan.title = 'Unsent draft';
  }

  titleRow.appendChild(nameSpan);

  const loopIcon = createChatItemLoopIcon();
  applyChatItemLoopIcon(loopIcon, resolveChatItemLoopIconState(chat), chat);
  titleRow.appendChild(loopIcon);

  const git = document.createElement('span');
  git.className = 'chat-item-git';
  git.setAttribute('role', 'img');
  git.hidden = true;
  const trailing = document.createElement('span');
  trailing.className = 'chat-item-trailing';
  trailing.append(git);
  titleRow.append(trailing);

  head.appendChild(titleRow);

  row.addEventListener('contextmenu', (e) => {
    if ((e.target as Element).closest('.chat-rename-input')) return;
    e.preventDefault();
    if (selectedChatIds.size > 1 && selectedChatIds.has(chat.id)) {
      showMultiSelectContextMenu(e.clientX, e.clientY, [...selectedChatIds]);
    } else {
      showChatItemContextMenu(e.clientX, e.clientY, currentChat(), nameSpan, options);
    }
  });

  row.appendChild(head);
  syncChatItemPin(row, chat);
  syncChatItemLeadMark(row, chat);
  syncChatItemMoved(row, chat);
  syncLinkedChatMark(row, chat);
  syncChatItemTrailing(row, chat);
  row.dataset.rowLayout = inGroup ? 'group' : 'flat';
  syncChatItemWorktreeIcon(row, chat);
  return row;
}

function appendGroupHeader(
  _list: HTMLElement,
  group: import('../types').ChatGroup,
  members: Chat[],
  memberCount: number,
): HTMLElement {
  const head = document.createElement('div');
  head.className = 'chat-group-header';
  head.dataset.groupId = group.id;
  head.title = group.name;
  const membersHidden = group.collapsed;
  head.setAttribute('aria-expanded', membersHidden ? 'false' : 'true');

  const icon = createIcon('folder', { className: 'chat-group-header__icon', size: 14 });

  const caret = document.createElement('button');
  caret.type = 'button';
  caret.className = 'chat-group-header__caret';
  caret.setAttribute('aria-expanded', membersHidden ? 'false' : 'true');
  caret.setAttribute(
    'aria-label',
    membersHidden ? 'Expand group chats' : 'Collapse group chats',
  );
  caret.textContent = membersHidden ? '▸' : '▾';
  caret.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleGroupCollapsed(group.id);
    renderSidebar();
  });

  const nameSpan = document.createElement('span');
  nameSpan.className = 'chat-group-header__name';
  nameSpan.textContent = group.name;

  const count = document.createElement('span');
  count.className = 'chat-group-header__count';
  count.textContent = String(memberCount);

  const dotCtx = getChatItemDotContext(sessionState?.activeId ?? null);
  applyGroupHeaderDotClasses(head, resolveGroupHeaderDotState(members, dotCtx));

  head.appendChild(icon);
  head.appendChild(caret);
  head.appendChild(nameSpan);
  head.appendChild(count);

  head.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showGroupContextMenu(e.clientX, e.clientY, group.id, nameSpan);
  });

  return head;
}

function showGroupContextMenu(
  x: number,
  y: number,
  groupId: string,
  nameSpan: HTMLSpanElement,
): void {
  const existing = document.getElementById('chatGroupContextMenu');
  existing?.remove();

  const menu = document.createElement('div');
  menu.id = 'chatGroupContextMenu';
  menu.className = 'chat-group-context-menu';
  markPreviewOccluder(menu, 'menu');
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  const renameItem = document.createElement('button');
  renameItem.type = 'button';
  renameItem.textContent = 'Rename';
  renameItem.addEventListener('click', (e) => {
    e.stopPropagation();
    menu.remove();
    beginRenameGroup(groupId, nameSpan);
  });

  const deleteItem = document.createElement('button');
  deleteItem.type = 'button';
  deleteItem.textContent = 'Delete group';
  deleteItem.addEventListener('click', (e) => {
    e.stopPropagation();
    menu.remove();
    void (async () => {
      if (
        !(await appConfirm('Delete this group? Chats will stay in the list, ungrouped.', {
          confirmLabel: 'Delete',
          danger: true,
        }))
      ) {
        return;
      }
      deleteGroup(groupId);
      refreshSessionListUIs();
    })();
  });

  menu.appendChild(renameItem);
  menu.appendChild(deleteItem);
  document.body.appendChild(menu);

  const close = (): void => {
    menu.remove();
    document.removeEventListener('click', close);
  };
  window.setTimeout(() => document.addEventListener('click', close), 0);
}

function beginRenameGroup(groupId: string, nameSpan: HTMLSpanElement): void {
  const groups = sessionState?.groups ?? [];
  const group = groups.find((g) => g.id === groupId);
  if (!group) return;
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.className = 'chat-rename-input';
  inp.value = group.name;
  inp.maxLength = 80;
  nameSpan.replaceWith(inp);
  inp.focus();
  inp.select();
  const finish = (): void => {
    renameGroup(groupId, inp.value);
    inp.replaceWith(nameSpan);
    nameSpan.textContent = group.name;
    renderSidebar();
  };
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') inp.blur();
    if (e.key === 'Escape') {
      inp.value = group.name;
      inp.blur();
    }
  });
  inp.addEventListener('blur', finish, { once: true });
}

// ── Render ───────────────────────────────────────────────────────────────────

export function createSidebarChatGroup(): void {
  setSidebarChatView('working');
  const group = createGroup('New group', getWorkspacePath());
  renderSidebar();
  const name = document.querySelector<HTMLSpanElement>(
    `#chatList .chat-group-header[data-group-id="${group.id}"] .chat-group-header__name`,
  );
  if (name) beginRenameGroup(group.id, name);
}

/** Wire chat drag-drop, keyboard interactions and git updates once at boot. */
export function initChatSidebarInteractions(): void {
  void import('./sidebar-chat-dnd').then((m) => m.wireSidebarChatDragDrop());
  let switchingByKeyboard = false;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && selectedChatIds.size > 0) clearChatSelection();
    if (e.defaultPrevented || e.isComposing || !e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;

    const route = getCurrentRoute();
    if (route.appId !== 'code' || (route.codeSection ?? 'chat') !== 'chat') return;
    if (isMainColumnOverlaySuppressingChatDom() || isShellOverlayOpen()) return;
    const target = e.target;
    if (target instanceof Element && target.closest(
      '.cm-editor, .xterm, [role="menu"], [role="dialog"], [role="alertdialog"]',
    )) return;
    if (isTypingTarget(target) && target !== document.getElementById('msgInput')) return;

    const activeId = sidebarHighlightChatId();
    const list = document.getElementById('chatList');
    if (!activeId || !list) return;
    const rows = [...list.querySelectorAll<HTMLElement>('.chat-item-row[data-chat-id]')];
    const index = rows.findIndex((row) => row.dataset.chatId === activeId);
    if (index < 0) return;

    e.preventDefault();
    const next = rows[index + (e.key === 'ArrowUp' ? -1 : 1)];
    const nextId = next?.dataset.chatId;
    // Let a lazy transcript load finish before switching away from its draft.
    if (!nextId || switchingByKeyboard) return;

    switchingByKeyboard = true;
    clearChatSelection();
    lastSelectedChatId = nextId;
    if (target instanceof Element && target.closest('.chat-item-row')) next.focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    void openSidebarChat(nextId)
      .catch((error) => reportBackgroundError('sidebar-chat-navigation', error))
      .finally(() => { switchingByKeyboard = false; });
  });

  // Fresh git facts repaint the chat rows.
  subscribeSidebarGitState(scheduleRenderSidebar);
  setLeadChatsElsewhere(sharedChatsOf);
  subscribeSharedLeads(scheduleRenderSidebar);
  initSidebarGitState({ others: deck.otherListedWorkspaces, subscribe: deck.subscribeWorkspacePreferences });
}

/** Rebuild the session list in the left sidebar (workspace-scoped + Unassigned). */

/** Update draft-only chat row labels without rebuilding the sidebar (composer typing). */
export function syncComposerDraftSidebarLabels(chat: Chat): void {
  if (getChatMessageCount(chat) !== 0 || !hasComposerDraft(chat)) return;
  // The row keeps the chat's name; only its draft styling changes while typing.
  const displayName = chat.name;
  const labels = chatRowLabels(chat);
  const rows = document.querySelectorAll<HTMLElement>(
    `.chat-item-row[data-chat-id="${chat.id}"]`,
  );
  for (const row of rows) {
    const nameSpan = row.querySelector('.chat-item-name');
    if (nameSpan?.textContent === displayName) continue;
    if (nameSpan) nameSpan.textContent = displayName;
    row.classList.add('chat-item-row--draft');
    row.setAttribute('aria-label', labels.label);
    row.title = labels.title;
    syncChatItemWorktreeIcon(row, chat);
  }
}

function chatRowReusable(
  row: HTMLElement,
  chat: Chat,
  options?: AppendChatRowOptions,
): boolean {
  const inGroup = options?.inGroup === true;
  if (row.dataset.rowLayout !== (inGroup ? 'group' : 'flat')) return false;
  const wantDrag = options?.draggable !== false;
  return row.classList.contains('chat-item-row--draggable') === wantDrag;
}

function syncChatRow(
  row: HTMLElement,
  chat: Chat,
  highlightChatId: string | null,
  options?: AppendChatRowOptions,
): void {
  const isActive = highlightChatId != null && chat.id === highlightChatId;
  const isSelected = selectedChatIds.has(chat.id);
  const inGroup = options?.inGroup === true;
  const isDraftOnly = getChatMessageCount(chat) === 0 && hasComposerDraft(chat);
  const displayName = chat.name;
  const labels = chatRowLabels(chat, options);

  row.classList.toggle('active', isActive);
  row.classList.toggle('chat-item-row--in-group', inGroup);
  row.classList.toggle('chat-item-row--selected', isSelected);
  row.classList.toggle('chat-item-row--draft', isDraftOnly);
  setAttributeIfChanged(row, 'aria-label', labels.label);
  setAttributeIfChanged(row, 'title', labels.title);

  const nameSpan = row.querySelector<HTMLElement>('.chat-item-name');
  if (nameSpan) {
    // Rewriting equal text still swaps the text node, which restyles the page.
    if (nameSpan.textContent !== displayName) nameSpan.textContent = displayName;
    setAttributeIfChanged(nameSpan, 'title', isDraftOnly ? 'Unsent draft' : null);
  }

  syncChatItemWorktreeIcon(row, chat);
  syncChatItemPin(row, chat);
  syncChatItemLeadMark(row, chat);
  syncChatItemMoved(row, chat);
  syncLinkedChatMark(row, chat);

  syncChatItemTrailing(row, chat);
}

function syncGroupHeader(
  head: HTMLElement,
  group: import('../types').ChatGroup,
  members: Chat[],
  memberCount: number,
): void {
  head.title = group.name;
  const membersHidden = group.collapsed;
  head.setAttribute('aria-expanded', membersHidden ? 'false' : 'true');
  const caret = head.querySelector<HTMLButtonElement>('.chat-group-header__caret');
  if (caret) {
    caret.setAttribute('aria-expanded', membersHidden ? 'false' : 'true');
    caret.setAttribute(
      'aria-label',
      membersHidden ? 'Expand group chats' : 'Collapse group chats',
    );
    caret.textContent = membersHidden ? '▸' : '▾';
  }
  const nameSpan = head.querySelector('.chat-group-header__name');
  if (nameSpan) nameSpan.textContent = group.name;
  const count = head.querySelector('.chat-group-header__count');
  if (count) count.textContent = String(memberCount);
  const dotCtx = getChatItemDotContext(sessionState?.activeId ?? null);
  applyGroupHeaderDotClasses(head, resolveGroupHeaderDotState(members, dotCtx));
}

/** Discard stale siblings first: a replaced Leads or Show more button must
 * not cause every row after it to be removed and reinserted. */
function reconcileChildren(parent: HTMLElement, desired: HTMLElement[]): void {
  const host = parent as HTMLElement & { moveBefore?: (node: Node, before: Node | null) => void };
  const keep = new Set<Node>(desired);
  for (const child of Array.from(parent.childNodes)) {
    if (!keep.has(child)) child.remove();
  }
  let next: ChildNode | null = parent.firstChild;
  for (const node of desired) {
    if (next !== node) {
      // A real reorder also needs a state-preserving move for CSS timelines.
      if (node.isConnected && host.isConnected && host.moveBefore) host.moveBefore(node, next);
      else parent.insertBefore(node, next);
    }
    next = node.nextSibling;
  }
}

function buildChatListSectionHead(title: string): HTMLElement {
  const head = document.createElement('div');
  head.className = 'chat-list-section-head';
  head.dataset.section = title.toLowerCase();
  head.setAttribute('role', 'presentation');
  const titleEl = document.createElement('span');
  titleEl.className = 'chat-list-section-title';
  titleEl.textContent = title;
  head.append(titleEl);
  return head;
}

/** "Archive N finished": chats in this section whose pull request merged or closed. */
function syncSectionFinishedAction(head: HTMLElement, finished: readonly Chat[]): void {
  let action = head.querySelector<HTMLButtonElement>('.chat-list-section-action');
  if (!finished.length) { action?.remove(); return; }
  if (!action) {
    action = document.createElement('button');
    action.type = 'button';
    action.className = 'chat-list-section-action';
    action.title = 'Archive chats whose pull request merged or closed';
    head.append(action);
  }
  const label = `Archive ${finished.length} finished`;
  action.setAttribute('aria-label', label);
  action.replaceChildren(createIcon('archive', { size: 12 }));
  if (!head.classList.contains('ws-heading')) action.append(label);
  action.onclick = () => setChatsArchivedWithUndo(finished, true, `Archived ${finished.length} finished ${finished.length === 1 ? 'chat' : 'chats'}`);
}

/** Pending agent questions and approvals, first in the Working view. */
function takeNeedsYouSection(list: HTMLElement): HTMLElement {
  let section = list.querySelector<HTMLElement>(':scope > #sidebarNeedsYou');
  if (!section) {
    section = document.createElement('section');
    section.id = 'sidebarNeedsYou';
    section.className = 'needs-you';
  }
  return section;
}

let archiveQuery = '';

/** Archive search; kept across renders so typing never loses focus. */
function takeArchiveSearch(list: HTMLElement, count: number): HTMLElement {
  let box = list.querySelector<HTMLElement>(':scope > .chat-archive-search');
  if (!box) {
    box = document.createElement('div');
    box.className = 'chat-archive-search';
    const label = document.createElement('label');
    label.className = 'chat-archive-search__label';
    label.htmlFor = 'chatArchiveSearch';
    label.textContent = 'Search archived chats';
    const input = document.createElement('input');
    input.id = 'chatArchiveSearch';
    input.type = 'search';
    input.className = 'chat-archive-search__input';
    input.autocomplete = 'off';
    input.addEventListener('input', () => { archiveQuery = input.value; renderSidebar(); });
    const hint = document.createElement('p');
    hint.className = 'chat-archive-search__hint';
    hint.textContent = 'Archived chats keep their transcript, worktree, pin and group. Open one to keep working.';
    box.append(createIcon('search', { size: 14 }), label, input, hint);
  }
  const input = box.querySelector<HTMLInputElement>('input')!;
  input.placeholder = `Search ${count} archived ${count === 1 ? 'chat' : 'chats'}`;
  if (input.value !== archiveQuery) input.value = archiveQuery;
  return box;
}

/** Bulk restore bar: appears once any archived chat is ticked. */
function takeArchiveBulkBar(list: HTMLElement): HTMLElement {
  let bar = list.querySelector<HTMLElement>(':scope > .chat-archive-bulk');
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'chat-archive-bulk';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Selected archived chats');
    const count = document.createElement('span');
    count.className = 'chat-archive-bulk__count';
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'chat-archive-bulk__restore';
    restore.append(createIcon('unarchive', { size: 13 }), 'Restore');
    restore.addEventListener('click', () => {
      const chats = [...selectedChatIds].map(id => findChatById(id)).filter((chat): chat is Chat => Boolean(chat));
      clearChatSelection();
      setChatsArchivedWithUndo(chats, false);
    });
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'chat-archive-bulk__cancel';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => clearChatSelection());
    bar.append(count, restore, cancel);
  }
  syncArchiveBulkBar(bar);
  return bar;
}

function syncArchiveBulkBar(bar = document.querySelector<HTMLElement>('#chatList > .chat-archive-bulk')): void {
  const list = document.getElementById('chatList');
  const selecting = list?.dataset.chatView === 'archive' && selectedChatIds.size > 0;
  list?.classList.toggle('chat-list--selecting', Boolean(selecting));
  if (!bar) return;
  bar.hidden = !selecting;
  const count = bar.querySelector('.chat-archive-bulk__count');
  if (count) count.textContent = `${selectedChatIds.size} selected`;
  for (const select of list?.querySelectorAll<HTMLButtonElement>('.chat-item-select') ?? []) {
    const row = select.closest<HTMLElement>('[data-chat-id]');
    const on = selectedChatIds.has(row?.dataset.chatId ?? '');
    select.setAttribute('aria-pressed', String(on));
  }
}

let sidebarRenderFrame: number | null = null;

/** Coalesce hot-path sidebar paints onto one animation frame (MIN-584). */
export function scheduleRenderSidebar(): void {
  if (typeof requestAnimationFrame !== 'function') {
    renderSidebar();
    return;
  }
  if (sidebarRenderFrame != null) return;
  sidebarRenderFrame = requestAnimationFrame(() => {
    sidebarRenderFrame = null;
    renderSidebar();
  });
}

function cancelScheduledSidebarRender(): void {
  if (sidebarRenderFrame == null) return;
  if (typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(sidebarRenderFrame);
  }
  sidebarRenderFrame = null;
}

const sidebarRenderListeners = new Set<() => void>();
const expandedAgentChats = new Map<string, boolean>();
const expandedPreviousAgents = new Map<string, boolean>();
const agentPageSizes = new Map<string, number>();
let revealedAgentChatId: string | null = null;

export function resetSidebarAgentNavigationForTests(): void {
  expandedAgentChats.clear(); expandedPreviousAgents.clear(); agentPageSizes.clear(); revealedAgentChatId = null;
}

/** Relationship state survives keyed updates and ordinary chat navigation. */
function agentSidebarBranches(list: HTMLElement, relationships: ChatRelationships, activeId: string | null,
  takeRow: (chat: Chat, options?: AppendChatRowOptions) => HTMLElement): (chat: Chat, options?: AppendChatRowOptions) => HTMLElement[] {
  const running = (id: string) => isChatStreaming(id) || isChatRunningRemotely(id);
  const existing = new Map<string, HTMLElement>();
  list.querySelectorAll<HTMLElement>('[data-agent-key]').forEach(node => existing.set(node.dataset.agentKey!, node));
  const ancestors = activeId ? relationships.ancestors(activeId) : [];
  const priorityIds = new Set([...ancestors.map(chat => chat.id), ...(activeId ? [activeId] : [])]);
  const activeIds = new Set(priorityIds);
  for (const chat of relationships.byId.values()) {
    if (!isAgentChatActive(chat, running)) continue;
    activeIds.add(chat.id);
    for (const ancestor of relationships.ancestors(chat.id)) activeIds.add(ancestor.id);
  }
  for (const map of [expandedAgentChats, expandedPreviousAgents, agentPageSizes]) {
    for (const id of map.keys()) if (!relationships.byId.has(id.split(':')[0]!)) map.delete(id);
  }
  if (activeId !== revealedAgentChatId) {
    revealedAgentChatId = activeId;
    for (const ancestor of ancestors) expandedAgentChats.set(ancestor.id, true);
    const root = ancestors[0];
    const group = root?.groupId ? findGroupById(root.groupId) : undefined;
    if (group?.collapsed) toggleGroupCollapsed(group.id);
  }
  const take = (key: string, tag = 'div'): HTMLElement => {
    const node = existing.get(key) ?? document.createElement(tag);
    setAttributeIfChanged(node, 'data-agent-key', key); existing.delete(key); return node;
  };
  const button = (key: string, text: string, expanded: boolean | null, action: () => void): HTMLButtonElement => {
    const node = take(key, 'button') as HTMLButtonElement;
    setAttributeIfChanged(node, 'type', 'button'); node.className = 'chat-agent-disclosure';
    if (node.textContent !== text) node.textContent = text;
    if (expanded !== null) setAttributeIfChanged(node, 'aria-expanded', String(expanded));
    node.onclick = event => { event.stopPropagation(); action(); renderSidebar(); };
    return node;
  };
  return (root, rootOptions) => {
    const output: HTMLElement[] = [];
    const jobs = [{ chat: root, options: rootOptions, depth: 0, output }];
    const pending: { parent: HTMLElement; children: HTMLElement[] }[] = [];
    const trailing: { target: HTMLElement[]; more: HTMLElement }[] = [];
    const sections: { target: HTMLElement[]; nodes: HTMLElement[] }[] = [];
    for (let i = 0; i < jobs.length; i++) {
      const { chat, options, depth, output: nodes } = jobs[i]!;
      const child = Boolean(chat.agentConversation);
      const status = child ? agentChatStatusLabel(chat, running) : '';
      let rowOptions = options;
      if (child) {
        const missing = !relationships.parentById.has(chat.id) && Boolean(chat.agentConversation?.parentChatId || chat.agentConversation?.missingParent);
        const described = [chat.agentTypeId, routerChatModelLabel(chat) || null, status, missing ? 'Parent unavailable' : null].filter(Boolean).join(' · ');
        rowOptions = { ...options, draggable: false, pinnable: false, detail: { label: described, title: chatReadOnlyReason(chat) ?? described } };
      }
      const row = takeRow(chat, rowOptions);
      nodes.push(row);
      row.classList.toggle('chat-item-row--agent', child);
      const agentDepth = String(Math.min(depth, AGENT_VISUAL_DEPTH_LIMIT));
      if (row.style.getPropertyValue('--agent-depth') !== agentDepth) row.style.setProperty('--agent-depth', agentDepth);
      if (child) {
        row.querySelector(':scope > .chat-item-agent-meta')?.remove();
        const titleRow = row.querySelector<HTMLElement>('.chat-item-title-row');
        const state = agentMarkStateFromLabel(status);
        // The logo carries the state; the right edge reads time, then a check once done.
        setAttributeIfChanged(row, 'data-agent-state', state);
        let clock = row.querySelector<HTMLElement>('.chat-item-agent-clock');
        if (!clock && titleRow) {
          clock = document.createElement('span'); clock.className = 'chat-item-agent-clock';
          titleRow.insertBefore(clock, titleRow.querySelector('.chat-item-trailing'));
        }
        if (clock) syncAgentClock(clock, chat, state, status);
        let done = row.querySelector<HTMLElement>('.chat-item-agent-done');
        if (state === 'done' && !done && titleRow) {
          done = createIcon('check', { className: 'chat-item-agent-done', size: 12 });
          titleRow.insertBefore(done, titleRow.querySelector('.chat-item-trailing'));
        } else if (state !== 'done') done?.remove();
      } else {
        delete row.dataset.agentState;
        row.querySelector('.chat-item-agent-clock')?.remove();
        row.querySelector('.chat-item-agent-done')?.remove();
      }
      const children = relationships.children.get(chat.id) ?? [];
      if (!children.length) { row.querySelector('.chat-agent-toggle')?.remove(); continue; }
      const activeChildren = children.filter(entry => activeIds.has(entry.id));
      const previousChildren = children.filter(entry => !activeIds.has(entry.id));
      if (!expandedAgentChats.has(chat.id)) expandedAgentChats.set(chat.id, activeChildren.length > 0);
      const expanded = expandedAgentChats.get(chat.id) ?? activeChildren.length > 0;
      const toggle = button(`toggle:${chat.id}`, `${expanded ? '▾' : '▸'} ${children.length}`, expanded,
        () => expandedAgentChats.set(chat.id, !expanded));
      toggle.classList.add('chat-agent-toggle');
      setAttributeIfChanged(toggle, 'aria-label', `${expanded ? 'Collapse' : 'Expand'} ${children.length} agents of ${chat.name}`);
      const titleRow = row.querySelector<HTMLElement>('.chat-item-title-row');
      if (titleRow && toggle.parentElement !== titleRow) titleRow.insertBefore(toggle, titleRow.querySelector('.chat-item-trailing'));
      if (!expanded) continue;
      const group = take(`children:${chat.id}`);
      group.className = 'chat-agent-children';
      if (group.style.getPropertyValue('--agent-depth') !== agentDepth) group.style.setProperty('--agent-depth', agentDepth);
      setAttributeIfChanged(group, 'role', 'group'); setAttributeIfChanged(group, 'aria-label', `Agents of ${chat.name}`);
      nodes.push(group);
      const groupNodes: HTMLElement[] = [];
      pending.push({ parent: group, children: groupNodes });
      const enqueue = (entries: readonly Chat[], target: HTMLElement[], section: string) => {
        const sorted = sortAgentChats(entries, priorityIds);
        const key = `${chat.id}:${section}`;
        const limit = agentPageSizes.get(key) ?? AGENT_CHILD_PAGE_SIZE;
        for (const entry of sorted.slice(0, limit)) jobs.push({ chat: entry, options, depth: depth + 1, output: target });
        if (sorted.length > limit) {
          // Finalizers append this after the child branches have populated target.
          const more = button(`more:${key}`, `Show ${Math.min(AGENT_CHILD_PAGE_SIZE, sorted.length - limit)} more agents`, null,
            () => agentPageSizes.set(key, limit + AGENT_CHILD_PAGE_SIZE));
          more.classList.add('chat-agent-show-more');
          setAttributeIfChanged(more, 'data-agent-more', key);
          trailing.push({ target, more });
        }
      };
      enqueue(activeChildren, groupNodes, 'active');
      if (previousChildren.length) {
        const open = expandedPreviousAgents.get(chat.id) ?? false;
        const previous = button(`previous:${chat.id}`, `${open ? '▾' : '▸'} Previous agents · ${previousChildren.length}`, open,
          () => expandedPreviousAgents.set(chat.id, !open));
        previous.classList.add('chat-agent-previous-toggle');
        // Keep section headings after active branches even when those are nested.
        const previousNodes: HTMLElement[] = [previous];
        if (open) {
          const body = take(`previous-body:${chat.id}`);
          body.className = 'chat-agent-previous';
          setAttributeIfChanged(body, 'role', 'group'); setAttributeIfChanged(body, 'aria-label', `Previous agents of ${chat.name}`);
          previousNodes.push(body);
          const bodyNodes: HTMLElement[] = [];
          pending.push({ parent: body, children: bodyNodes });
          enqueue(previousChildren, bodyNodes, 'previous');
        }
        sections.push({ target: groupNodes, nodes: previousNodes });
      }
    }
    for (const { target, more } of trailing) target.push(more);
    for (const section of sections) section.target.push(...section.nodes);
    for (const entry of pending.reverse()) reconcileChildren(entry.parent, entry.children);
    return output;
  };
}

/** Called whenever the chat list re-renders: chats added, renamed, reordered or removed. */
export function subscribeSidebarRender(listener: () => void): () => void {
  sidebarRenderListeners.add(listener);
  return () => sidebarRenderListeners.delete(listener);
}

type SidebarChatView = 'working' | 'archive';

function setSidebarChatView(view: SidebarChatView): void {
  const list = document.getElementById('chatList');
  if (!list || list.dataset.chatView === view) return;
  clearChatSelection();
  list.dataset.chatView = view;
  list.scrollTop = 0;
}

/** Keep the two chat views reachable below the scrolling session list. */
function syncSidebarChatViews(list: HTMLElement, workingCount: number, archivedCount: number): void {
  let nav = document.getElementById('chatListViews');
  if (!nav) {
    nav = document.createElement('nav');
    nav.id = 'chatListViews';
    nav.className = 'chat-list-views';
    nav.setAttribute('aria-label', 'Chat views');
    for (const [view, label] of [['working', 'Working'], ['archive', 'Archive']] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'chat-list-view';
      button.dataset.chatView = view;
      button.setAttribute('aria-controls', list.id);
      const text = document.createElement('span');
      text.textContent = label;
      const count = document.createElement('span');
      count.className = 'chat-list-view__count';
      button.append(createIcon(view === 'archive' ? 'archive' : 'appChat'), text, count);
      button.addEventListener('click', () => {
        // The Graphite footer hides the selected button, so move focus to a visible control.
        const moveFocus = document.activeElement === button && button.closest('#osGraphiteSidebarFooter');
        setSidebarChatView(view);
        renderSidebar();
        if (moveFocus) {
          const target = view === 'archive'
            ? list.querySelector<HTMLElement>('#chatArchiveSearch')
            : button.parentElement?.querySelector<HTMLElement>('[data-chat-view="archive"]');
          target?.focus({ preventScroll: true });
        }
      });
      nav.appendChild(button);
    }
    const footer = document.documentElement.classList.contains('mn-graphite-sidebar-open')
      ? document.getElementById('osGraphiteSidebarFooter')
      : null;
    if (footer) footer.prepend(nav);
    else list.after(nav);
  }
  const selected = list.dataset.chatView ?? 'working';
  setAttributeIfChanged(list, 'aria-label', selected === 'archive' ? 'Archived chats' : 'Working chats');
  for (const button of nav.querySelectorAll<HTMLButtonElement>('button[data-chat-view]')) {
    const archived = button.dataset.chatView === 'archive';
    const count = archived ? archivedCount : workingCount;
    setAttributeIfChanged(button, 'aria-pressed', String(button.dataset.chatView === selected));
    setAttributeIfChanged(button, 'aria-label', `${archived ? 'Archive' : 'Working'} (${count})`);
    const badge = button.querySelector('.chat-list-view__count');
    if (badge && badge.textContent !== String(count)) badge.textContent = String(count);
  }
}

export function renderSidebar(): void {
  cancelScheduledSidebarRender();
  for (const listener of sidebarRenderListeners) {
    try {
      listener();
    } catch (error) {
      console.error('[sidebar] render listener threw', error);
    }
  }
  const list = document.getElementById('chatList');
  if (!list || !sessionState) return;

  const existingRows = new Map<string, HTMLElement>();
  list.querySelectorAll<HTMLElement>('.chat-item-row[data-chat-id]').forEach((el) => {
    const id = el.dataset.chatId;
    if (id && !existingRows.has(id)) existingRows.set(id, el);
  });
  const existingHeaders = new Map<string, HTMLElement>();
  list.querySelectorAll<HTMLElement>('.chat-group-header[data-group-id]').forEach((el) => {
    const id = el.dataset.groupId;
    if (id && !existingHeaders.has(id)) existingHeaders.set(id, el);
  });
  const existingMembers = new Map<string, HTMLElement>();
  list.querySelectorAll<HTMLElement>('.chat-group-members[data-group-members]').forEach((el) => {
    const id = el.dataset.groupMembers;
    if (id && !existingMembers.has(id)) existingMembers.set(id, el);
  });
  const existingSectionHeads = new Map<string, HTMLElement>();
  list.querySelectorAll<HTMLElement>('.chat-list-section-head[data-section]').forEach((el) => {
    const id = el.dataset.section;
    if (id && !existingSectionHeads.has(id)) existingSectionHeads.set(id, el);
  });
  const takeSectionHead = (title: string): HTMLElement =>
    existingSectionHeads.get(title.toLowerCase()) ?? buildChatListSectionHead(title);
  const existingEmpty = list.querySelector<HTMLElement>('.chat-list-empty');

  const ws = getWorkspacePath();
  const excludeAssistantChats = (chat: { workspacePath?: string }) =>
    !isChatsWorkspacePath(chat.workspacePath ?? '');
  // The Lead lists once, as the workspace row above the chats.
  const combined = deck.integrated() && deck.windowPaths().length > 0;
  const paths = combined ? deck.windowPaths() : [ws];
  deck.syncTabActivity(sessionState.chats, sessionState.activeId);
  const workspaceCandidates = paths.flatMap(path => getChatsForWorkspace(path, sessionState!))
    .filter((c) => !isHiddenFromMainSidebar(c) && !c.lead)
    .filter(excludeAssistantChats);
  const unassignedCandidates = getUnassignedChats(sessionState)
    .filter((c) => !isHiddenFromMainSidebar(c))
    .filter(excludeAssistantChats);
  const candidates = [...workspaceCandidates, ...unassignedCandidates];
  const family = projectChatRelationships(candidates);
  const archivedIds = new Set<string>();
  const familyQueue = [...family.roots];
  for (let index = 0; index < familyQueue.length; index++) {
    const chat = familyQueue[index]!;
    if (isChatArchived(chat) || archivedIds.has(family.parentById.get(chat.id) ?? '')) archivedIds.add(chat.id);
    familyQueue.push(...(family.children.get(chat.id) ?? []));
  }
  const archivedView = list.dataset.chatView === 'archive';
  const allChats = candidates.filter(chat => isSidebarListedChat(chat) || family.children.has(chat.id));
  const archivedCount = allChats.filter(chat => archivedIds.has(chat.id)).length;
  syncSidebarChatViews(list, allChats.length - archivedCount, archivedCount);
  const relationships = projectChatRelationships(candidates.filter(chat => archivedIds.has(chat.id) === archivedView));
  const workspaceIds = new Set(workspaceCandidates.map(chat => chat.id));
  const listedRoots = relationships.roots.filter(chat => isSidebarListedChat(chat) || relationships.children.has(chat.id));
  const workspaceChats = listedRoots.filter(chat => workspaceIds.has(chat.id));
  const highlightChatId = sidebarHighlightChatId();
  // A pinned chat lists once, up top — lifted out of its group until it is unpinned.
  const { pinned, rest: unpinnedChats } = splitPinnedChats(workspaceChats);
  const sidebarEntries = combined ? [] : buildSortedWorkspaceSidebarEntries(getGroupsForWorkspace(ws), unpinnedChats);

  const desired: HTMLElement[] = [];

  const takeRow = (chat: Chat, options?: AppendChatRowOptions): HTMLElement => {
    const prev = existingRows.get(chat.id);
    if (prev && chatRowReusable(prev, chat, options)) {
      syncChatRow(prev, chat, highlightChatId, options);
      existingRows.delete(chat.id);
      return prev;
    }
    existingRows.delete(chat.id);
    return buildChatRow(chat, highlightChatId, options);
  };
  const takeBranch = agentSidebarBranches(list, relationships, highlightChatId, takeRow);

  if (archivedView) {
    desired.push(takeArchiveSearch(list, archivedCount), takeArchiveBulkBar(list));
    const query = archiveQuery.trim().toLowerCase();
    const archived = [...listedRoots]
      .filter(chat => !query || `${chat.name} ${chat.gitBranch || ''}`.toLowerCase().includes(query))
      .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
    // Newest archive first, split where it stops being this week's work.
    const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const recent = archived.filter(chat => (chat.archivedAt ?? 0) >= weekAgo);
    const earlier = archived.filter(chat => (chat.archivedAt ?? 0) < weekAgo);
    for (const [title, chats] of [['This week', recent], ['Earlier', earlier]] as const) {
      if (!chats.length) continue;
      desired.push(takeSectionHead(title));
      for (const chat of chats) desired.push(...takeBranch(chat, { draggable: false }));
    }
    if (!archived.length) desired.push(buildChatListEmptyState('archive', Boolean(query)));
    reconcileChildren(list, desired);
    syncArchiveBulkBar();
    syncChatItemDotsInDom();
    syncChatItemLoopIconsInDom();
    return;
  }
  list.classList.remove('chat-list--selecting');

  const leadPaths = combined ? paths.filter(path => findWorkspaceLead(sessionState!.chats,path) || leadElsewhereFor(path)) : [ws];
  if (combined && leadPaths.length) {
    const title = deck.fold('Leads', '@leads');
    title.className = 'ws-leads';
    title.prepend('Leads');
    desired.push(title);
  }
  if (!combined || !deck.folded('@leads')) {
    for (const [index, path] of leadPaths.entries()) {
      const elsewhere = leadElsewhereFor(path);
      desired.push(takeLeadRow(list, sessionState.chats, path, highlightChatId, {
        identity: deck.hasDeck() ? {
          id: combined ? 'sidebarLead' + index : 'sidebarLead',
          name: deck.workspaceDisplayName(path),
          iconLabel: workspaceNameForPath(path),
        } : undefined,
        open: (chatId) => { void openSidebarChat(chatId); },
        ...(elsewhere ? { elsewhere: { computerName: elsewhere.computerName, online: elsewhere.online,
          // Read again: the row is reused while its Lead changes.
          open: () => { const now = leadElsewhereFor(path); if (now) openChatElsewhere({ id: now.computerId, name: now.computerName }, now.chatId); } } } : {}),
        start: () => { void import('./lead-start').then((module) => module.startWorkspaceLead()); },
        menu: (chatId, x, y) => {
          const lead = findChatById(chatId);
          if (lead) showChatItemContextMenu(x, y, lead, document.createElement('span'), { workspaceLead: true });
        },
      }));
    }
  }

  const needsYou = takeNeedsYouSection(list);
  syncSidebarNeedsYou(needsYou, candidates, {
    rerender: scheduleRenderSidebar,
    openChat: (chatId, requestId) => {
      void openSidebarChat(chatId).then(async () => {
        if (!requestId) return;
        const { focusManagedChatRequest } = await import('./managed-chat-requests');
        await focusManagedChatRequest(chatId, requestId);
      });
    },
  }, computersNeedingYou(getComputers()));
  desired.push(needsYou);

  // Automations keep their runs out of this list; one collapsed row per automation links to its hub.
  const automations = takeAutomationsGroup(list, automationSidebarRows(sessionState?.chats ?? [], ws), {
    rerender: scheduleRenderSidebar,
    open: (jobId, runId) => { void import('./scheduler-page').then((page) => page.openAutomationRun(jobId, runId)); },
  });
  desired.push(automations);

  if (!combined && pinned.length) {
    desired.push(takeSectionHead('Pinned'));
    for (const chat of pinned) {
      desired.push(...takeBranch(chat, { draggable: false, pinnable: true }));
    }
  }

  const pushEntry = (entry: (typeof sidebarEntries)[number]) => {
    if (entry.kind === 'group') {
      const { group, members } = entry;
      const prevHead = existingHeaders.get(group.id);
      let head: HTMLElement;
      if (prevHead) {
        syncGroupHeader(prevHead, group, members, members.length);
        existingHeaders.delete(group.id);
        head = prevHead;
      } else {
        existingHeaders.delete(group.id);
        head = appendGroupHeader(list, group, members, members.length);
      }
      desired.push(head);

      if (!group.collapsed && members.length > 0) {
        let membersEl = existingMembers.get(group.id);
        if (!membersEl) {
          membersEl = document.createElement('div');
          membersEl.className = 'chat-group-members';
          membersEl.setAttribute('role', 'group');
        }
        existingMembers.delete(group.id);
        membersEl.dataset.groupMembers = group.id;
        membersEl.setAttribute('aria-label', `${group.name} chats`);
        const memberRows = members.flatMap((chat) =>
          takeBranch(chat, { inGroup: true, group, pinnable: true }),
        );
        reconcileChildren(membersEl, memberRows);
        desired.push(membersEl);
      }
      return;
    }
    desired.push(...takeBranch(entry.chat, { pinnable: true }));
  };

  if (combined) {
    for (const path of paths) {
      const belongs = (chat: Chat) => workspacePathsEqual(chat.workspacePath ?? '', path);
      const head = deck.projectHeader(list, path, leadPaths.includes(path));
      const entries = buildSortedWorkspaceSidebarEntries(getGroupsForWorkspace(path), unpinnedChats.filter(belongs));
      const finished = entries.flatMap(entry => entry.kind === 'chat' &&
        isChatWorkFinished(chatGitState(entry.chat, path)) ? [entry.chat] : []);
      syncSectionFinishedAction(head, finished);
      desired.push(head);
      const folded = deck.folded(path);
      const working = (chat: Chat) => leadChildState(chat) === 'working' ||
        (!chat.chatCommandVersion && (isChatStreaming(chat.id) || isChatRunningRemotely(chat.id)));
      for (const chat of pinned.filter(belongs)) {
        desired.push(...takeBranch(chat, { draggable: false, pinnable: true }));
      }
      if (folded) {
        // Surface work even inside closed groups and below the normal five-row limit.
        for (const entry of entries) {
          for (const chat of entry.kind === 'group' ? entry.members : [entry.chat]) {
            if (working(chat)) desired.push(...takeBranch(chat, { draggable: false, pinnable: true }));
          }
        }
        continue;
      }
      const more = entries.length > 5 ? deck.moreChats(path, entries.length) : null;
      for (const entry of more && !more.all ? entries.slice(0,5) : entries) pushEntry(entry);
      if (more) desired.push(more.button);
    }
    const add = deck.addWorkspace();
    add.className = 'ws-add';
    add.append('Open workspace');
    desired.push(add);
  } else {
    // Today, then everything older; a group sits where its latest chat does.
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const today = sidebarEntries.filter(entry => getSidebarEntryActivityAt(entry) >= startOfToday.getTime());
    const older = sidebarEntries.filter(entry => getSidebarEntryActivityAt(entry) < startOfToday.getTime());
    for (const [title, entries] of [['Today', today], ['Older', older]] as const) {
      if (!entries.length) continue;
      const finished = entries
        .filter((entry): entry is Extract<typeof entry, { kind: 'chat' }> => entry.kind === 'chat')
        .map(entry => entry.chat)
        .filter(chat => isChatWorkFinished(chatGitState(chat, ws)));
      const head = takeSectionHead(title);
      syncSectionFinishedAction(head, finished);
      desired.push(head);
      for (const entry of entries) pushEntry(entry);
    }
  }

  const unassigned = listedRoots.filter(chat => !workspaceIds.has(chat.id)).sort(compareSidebarChats);
  if (unassigned.length) {
    desired.push(takeSectionHead('Unassigned'));
    for (const chat of unassigned) {
      desired.push(...takeBranch(chat, { draggable: false }));
    }
  }
  if (!combined && desired.length === 3 && needsYou.hidden && automations.hidden) {
    desired.push(existingEmpty?.dataset.chatView === 'working' ? existingEmpty : buildChatListEmptyState());
  }
  desired.push(takeComputersSection(list, getComputers(), scheduleRenderSidebar));

  reconcileChildren(list, desired);
  syncChatItemDotsInDom();
  syncChatItemLoopIconsInDom();
}

function buildChatListEmptyState(view: SidebarChatView = 'working', searching = false): HTMLElement {
  const empty = document.createElement('div');
  empty.className = 'chat-list-empty';
  empty.dataset.chatView = view;
  const title = document.createElement('p');
  title.className = 'chat-list-empty__title';
  title.textContent = view === 'archive' ? (searching ? 'No archived chats match' : 'No archived chats') : 'No working chats';
  const hint = document.createElement('p');
  hint.className = 'chat-list-empty__hint';
  hint.textContent = view === 'archive'
    ? (searching ? 'Try a different search.' : 'Hover a chat and choose Archive to keep it here.')
    : 'Start a new chat to work in this workspace.';
  empty.append(title, hint);
  return empty;
}

// ── Menus ────────────────────────────────────────────────────────────────────

function showMultiSelectContextMenu(x: number, y: number, chatIds: string[]): void {
  const existing = document.getElementById('chatItemContextMenu');
  existing?.remove();

  const chats = chatIds
    .map((id) => sessionState?.chats.find((c) => c.id === id))
    .filter((c): c is Chat => c != null);
  if (!chats.length) return;

  const menu = document.createElement('div');
  menu.id = 'chatItemContextMenu';
  menu.className = 'chat-group-context-menu';
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  const label = document.createElement('div');
  label.className = 'chat-context-menu__multi-label';
  label.textContent = `${chats.length} chats selected`;
  menu.appendChild(label);
  markPreviewOccluder(menu, 'menu');

  const archivable = chats.filter((chat) => !chat.agentConversation);
  if (archivable.length) {
    const restore = archivable.every(isChatArchived);
    const archiveItem = document.createElement('button');
    archiveItem.type = 'button';
    archiveItem.textContent = `${restore ? 'Restore' : 'Archive'} ${archivable.length} chats`;
    archiveItem.addEventListener('click', () => {
      for (const chat of archivable) setChatArchived(chat, !restore);
      menu.remove();
      clearChatSelection();
      renderSidebar();
    });
    menu.appendChild(archiveItem);
  }


  const sep = document.createElement('div');
  sep.className = 'chat-context-menu__sep';

  const deletable = chats.filter((c) => !isChatStreaming(c.id));
  const deleteItem = document.createElement('button');
  deleteItem.type = 'button';
  deleteItem.textContent = `Delete ${deletable.length} chat${deletable.length === 1 ? '' : 's'}`;
  deleteItem.className = 'chat-context-menu__item--danger';
  deleteItem.disabled = deletable.length === 0;
  deleteItem.addEventListener('click', (e) => {
    e.stopPropagation();
    menu.remove();
    void (async () => {
      const n = deletable.length;
      if (!n) return;
      if (
        !(await appConfirm(`Delete ${n} chat${n === 1 ? '' : 's'}? This cannot be undone.`, {
          confirmLabel: 'Delete',
          danger: true,
        }))
      ) {
        return;
      }
      const prevActiveId = sessionState?.activeId;
      const { modelId } = readDefaultModelBinding();
      let lastResult: RemoveChatResult | null = null;
      for (const chat of deletable) {
        try {
          const r = await removeChatByIdAsync(chat.id, modelId);
          if (r.ok) { lastResult = r; selectedChatIds.delete(chat.id); if (lastSelectedChatId === chat.id) lastSelectedChatId = null; }
        } catch (error) { showToast(error instanceof Error ? error.message : 'Could not delete this conversation.', 'error'); break; }
      }
      updateSelectionVisuals();
      const activeChanged = prevActiveId !== sessionState?.activeId;
      if (lastResult) {
        onChatRemoved({ ...lastResult, activeChanged });
      } else {
        renderSidebar();
      }
    })();
  });

  menu.appendChild(sep);
  menu.appendChild(deleteItem);
  document.body.appendChild(menu);

  const close = (): void => {
    menu.remove();
    document.removeEventListener('click', close);
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') close();
  };
  window.setTimeout(() => {
    document.addEventListener('click', close);
    document.addEventListener('keydown', onKey);
  }, 0);
}

/** Extra behaviour for callers outside the sidebar. */
export interface ChatItemContextMenuOptions {
  /** Override default deleteChat (e.g. Experts hub detail list refresh). */
  onDelete?: (chat: Chat) => void;
  /** Repaint after an inline rename commits. Defaults to the sidebar. */
  onRenamed?: (chat: Chat) => void;
  /** Offer Pin to top / Unpin. */
  pinnable?: boolean;
  /**
   * The workspace Lead's row: no Rename or Pin (the row shows the workspace
   * name), and Archive first hands back the Lead role so Start makes a fresh one.
   */
  workspaceLead?: boolean;
}

/** Shared chat-row actions, including portable transcript copy and export. */
export function showChatItemContextMenu(
  x: number,
  y: number,
  chat: Chat,
  nameSpan: HTMLSpanElement,
  options?: ChatItemContextMenuOptions,
): void {
  const existing = document.getElementById('chatItemContextMenu');
  existing?.remove();

  const menu = document.createElement('div');
  menu.id = 'chatItemContextMenu';
  menu.className = 'chat-group-context-menu';
  markPreviewOccluder(menu, 'menu');
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  const closeMenu = (): void => {
    menu.remove();
    document.removeEventListener('pointerdown', onPointerDownOutside, true);
    document.removeEventListener('keydown', onKey);
  };

  markPreviewOccluder(menu, 'menu');
  const onPointerDownOutside = (e: PointerEvent): void => {
    if (menu.contains(e.target as Node)) return;
    closeMenu();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') closeMenu();
  };

  const renameItem = document.createElement('button');
  renameItem.type = 'button';
  renameItem.textContent = 'Rename';
  renameItem.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeMenu();
    beginRenameChat(chat.id, nameSpan, options?.onRenamed);
  });

  let pinItem: HTMLButtonElement | null = null;
  if (options?.pinnable && !chat.agentConversation) {
    const pinned = isChatPinned(chat);
    pinItem = document.createElement('button');
    pinItem.type = 'button';
    pinItem.textContent = pinned ? 'Unpin' : 'Pin to top';
    pinItem.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      setChatPinned(chat, !pinned);
      renderSidebar();
    });
  }


  const deleteItem = document.createElement('button');
  deleteItem.type = 'button';
  deleteItem.textContent = 'Delete';
  deleteItem.className = 'chat-context-menu__item--danger';
  deleteItem.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeMenu();
    if (options?.onDelete) {
      options.onDelete(chat);
      return;
    }
    void deleteChat(chat.id);
  });

  if (!chat.agentConversation) {
    const archived = isChatArchived(chat);
    const archiveItem = document.createElement('button');
    archiveItem.type = 'button';
    archiveItem.textContent = archived ? 'Restore chat' : 'Archive chat';
    archiveItem.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      if (options?.workspaceLead && !archived) {
        void import('./lead-start').then((module) => module.releaseWorkspaceLead(chat.id)).then(() => {
          setChatArchived(chat, true);
          clearChatSelection();
          renderSidebar();
        }, (error) => showToast(error instanceof Error ? error.message : 'Could not archive the Lead.', 'error'));
        return;
      }
      setChatArchived(chat, !archived);
      clearChatSelection();
      renderSidebar();
    });
    menu.appendChild(archiveItem);
  }
  if (pinItem) menu.appendChild(pinItem);
  if (!options?.workspaceLead) menu.appendChild(renameItem);
  else if (chat.workspacePath) {
    const path = chat.workspacePath;
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.textContent = 'Change icon…';
    edit.onclick = () => { closeMenu(); changeWorkspaceIcon(path, deck.workspaceDisplayName(path), renderSidebar); };
    menu.append(edit);
  }
  const linkItem = document.createElement('button');
  linkItem.type = 'button'; linkItem.textContent = 'Copy chat link';
  linkItem.addEventListener('click', () => {
    closeMenu();
    const url = new URL(window.location.href); url.hash = chatLink(chat.id);
    void navigator.clipboard.writeText(url.href).then(() => showToast('Chat link copied'), () => showToast('Could not copy this chat link', 'error'));
  });
  menu.append(linkItem);
  if (canBecomeLead(chat)) {
    const leadItem = document.createElement('button');
    leadItem.type = 'button'; leadItem.textContent = 'Make main lead';
    leadItem.title = 'This chat manages the project: it starts other chats and hears when they finish';
    leadItem.addEventListener('click', () => { closeMenu(); void import('./lead-start').then(module => module.makeMainLead(chat)); });
    menu.append(leadItem);
  }
  for (const entry of continueOnItems(chat, getComputers())) {
    const item = document.createElement('button');
    item.type = 'button'; item.textContent = entry.label;
    item.addEventListener('click', () => { closeMenu(); void entry.onSelect(); });
    menu.append(item);
  }
  if (chat.agentConversation?.parentChatId) {
    const parentItem = document.createElement('button');
    parentItem.type = 'button'; parentItem.textContent = 'Open parent';
    parentItem.addEventListener('click', () => {
      closeMenu(); void import('../os/chat-launch').then(module => module.launchCodeWithChat(chat.agentConversation!.parentChatId!));
    });
    menu.append(parentItem);
  }
  for (const [format, label] of [
    ['text', 'Copy chat transcript'],
    ['html', 'Export chat as HTML'],
  ] as const) {
    const item = document.createElement('button');
    item.type = 'button';
    item.textContent = label;
    item.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      void import('./chat-transcript-export').then((m) => m.runChatTranscriptExport(chat, format))
        .catch((error) => reportBackgroundError('chat-transcript-export', error));
    });
    menu.appendChild(item);
  }
  menu.appendChild(deleteItem);
  document.body.appendChild(menu);

  // Extra actions must remain reachable near the bottom of the window.
  menu.style.maxHeight = `${Math.max(0, window.innerHeight - 16)}px`;
  menu.style.overflowY = 'auto';
  const bounds = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - bounds.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - bounds.height - 8))}px`;

  window.setTimeout(() => {
    document.addEventListener('pointerdown', onPointerDownOutside, true);
    document.addEventListener('keydown', onKey);
  }, 0);
}

function beginRenameChat(
  chatId: string,
  nameSpan: HTMLSpanElement,
  onRenamed?: (chat: Chat) => void,
): void {
  const chat = sessionState!.chats.find((c) => c.id === chatId);
  if (!chat) return;
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.className = 'chat-rename-input';
  inp.value = chat.name;
  inp.maxLength = 120;
  inp.setAttribute('aria-label', 'Chat title');
  nameSpan.replaceWith(inp);
  inp.focus();
  inp.select();

  const finish = () => {
    const v = inp.value.trim();
    if (v) chat.name = v;
    inp.replaceWith(nameSpan);
    nameSpan.textContent = chat.name;
    touchChat(chat);
    if (onRenamed) {
      onRenamed(chat);
    } else {
      renderSidebar();
    }
    scheduleSaveSessions();
  };

  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      inp.blur();
    }
    if (e.key === 'Escape') {
      inp.value = chat.name;
      inp.blur();
    }
  });
  inp.addEventListener('blur', finish, { once: true });
}

/** Refresh every session list surface (Code sidebar, Chat app rail). */
function refreshSessionListUIs(): void {
  renderSidebar();
  void import('./chat-app').then((m) => m.refreshChatAppSessionRail());
}

subscribeFirstMessageSubmission(() => refreshSessionListUIs());

/** Refresh sidebar and main chat UI after removeChatById. */
function onChatRemoved(result: RemoveChatResult): void {
  if (!result.ok) return;
  if (result.activeChanged) {
    clearAttachments();
    const active = result.activeChat;
    switchComposerDraft(result.removed?.id, active);
    syncAskQuestionModalOnChatSwitch(result.removed?.id ?? '', active.id);
    notifyAskQuestionDisplayContextChanged();
    recordChatOpened(active.id);
    syncModelSelectForActiveChat();
    renderStatsForChat(active);
    renderChatFromHistory(active);
    syncCreateChatChrome(active.id);
    syncComposerFromStreamingState();
  }
  refreshSessionListUIs();
  closeMobileSidebar();
}

/** Render the active chat into the correct foreground shell (Chat app / Code). */
function paintActiveChatInForegroundShell(chat: Chat): void {
  if (isChatAppForeground()) {
    renderChatFromHistory(chat, '#chatAppMessageCol');
    return;
  }
  if (getSharedChatHost(chat.id)) { renderChatFromHistory(chat); return; }
  if (
    dismissCodeOverviewForNavigation() ||
    dismissDevServerScreenForNavigation()
  ) {
    renderChatFromHistory(chat);
    return;
  }
  renderChatFromHistory(chat);
}

// ── Switch ───────────────────────────────────────────────────────────────────

export async function deleteChat(chatId: string, evt?: Event, isCurrent: () => boolean = () => true): Promise<void> {
  if (evt) evt.stopPropagation();
  if (isChatStreaming(chatId)) {
    showToast('Finish the current reply first');
    return;
  }
  const idx = sessionState!.chats.findIndex((c) => c.id === chatId);
  if (idx < 0) return;
  const victim = sessionState!.chats[idx];
  const family = projectChatRelationships(sessionState!.chats);
  const descendants = sessionState!.chats.filter(chat => family.ancestors(chat.id).some(parent => parent.id === chatId));
  const interrupted = [victim, ...descendants].find(chat => chat.agentExecution?.status === 'recovery_required');
  if (interrupted) {
    showToast(interrupted.agentExecution?.needsManualRecovery
      ? `Open "${interrupted.name}" to confirm its interrupted work has stopped.`
      : `Minnow is waiting for interrupted work in "${interrupted.name}" to stop. Try deleting again in a moment.`);
    return;
  }
  if ([victim, ...descendants].some(chat => hasUnsettledAgentWork(chat, id => isChatStreaming(id) || isChatRunningRemotely(id)))) {
    showToast('Stop this conversation and its agents, and resolve pending requests before deleting it.');
    return;
  }
  const victimLabel =
    getChatMessageCount(victim) === 0 && hasComposerDraft(victim)
      ? formatDraftChatSidebarName(victim)
      : victim.name;
  if (
    !(await appConfirm(`Delete "${victimLabel}"? Messages in this chat cannot be recovered.${descendants.length ? ` Its ${descendants.length === 1 ? 'agent chat stays' : `${descendants.length} agent chats stay`} available in the chat list.` : ''}`, {
      confirmLabel: 'Delete',
      danger: true,
    }))
  ) {
    return;
  }

  if (!isCurrent()) return;
  const { modelId } = readDefaultModelBinding();
  try { onChatRemoved(await removeChatByIdAsync(chatId, modelId)); }
  catch (error) { showToast(error instanceof Error ? error.message : 'Could not delete this conversation.', 'error'); }
}

export async function switchChat(id: string, isCurrent: () => boolean = () => true): Promise<void> {
  const target = sessionState?.chats.find((chat) => chat.id === id);
  const sharedHost = getSharedChatHost(id);
  // An embedded conversation can borrow the composer without navigating the chat list.
  if (target && !sharedHost) {
    const archived = isChatArchived(target) || projectChatRelationships(sessionState!.chats).ancestors(id).some(isChatArchived);
    setSidebarChatView(archived ? 'archive' : 'working');
  }
  if (!sharedHost && document.getElementById('codeMapChatSidebar')) {
    teardownCodeBrainMapBeforeChatPaint();
  }
  if (!sharedHost) restoreChatColumnOnChatSelect();
  void import('../ui/chat-scroll').then((m) => m.invalidateChatScrollRootCache());
  void import('../agents/sub-agent-completion-push')
    .then((m) => m.flushAllPendingSubAgentCompletions())
    .catch((err) => reportBackgroundError('sub-agent-completion-flush', err));
  void import('../agents/orchestrator')
    .then((m) => m.hydrateSubAgentRunsForParentChat(target?.agentConversation?.journalOwnerId ?? id))
    .catch((err) => reportBackgroundError('sub-agent-hydrate', err));
  if (!sessionState) {
    closeMobileSidebar();
    applySidebarVisuals();
    return;
  }

  const issuesEmbedded = !sharedHost && document.getElementById('chatArea')?.classList.contains('chat-area--issues');
  if (issuesEmbedded) {
    const { teardownIssuesEmbedBeforeChatPaint } = await import('./issues-page');
    if (!isCurrent()) return;
    teardownIssuesEmbedBeforeChatPaint();
  }

  if (id === sessionState.activeId) {
    acknowledgeChatViewed(id);
    const sameChat = sessionState.chats.find((c) => c.id === id);
    const codeOverviewOpen = isCodeOverviewOpen();
    const devServerScreenOpen = isDevServerScreenOpen();
    const area = document.getElementById('chatArea');
    const needsTranscript = area && (area.childElementCount === 0 ||
      (sameChat && sameChat.historyLoaded !== false && sameChat.history.length > 0 && !hasCurrentChatSurface(area, sameChat)));
    if (
      sharedHost ||
      codeOverviewOpen ||
      devServerScreenOpen ||
      issuesEmbedded ||
      needsTranscript
    ) {
      if (sameChat) {
        if (!sharedHost && codeOverviewOpen) dismissCodeOverviewForNavigation();
        if (!sharedHost && devServerScreenOpen) dismissDevServerScreenForNavigation();
        await ensureChatHistoryLoaded(id);
        if (sessionState.activeId !== id || !isCurrent()) return;
        if (sharedHost) {
          syncModelSelectForActiveChat();
          syncModeSelectorFromActiveChat();
          syncComposerReasoningEffortFromActiveChat();
          syncComposerPinnedSkillFromActiveChat();
          syncComposerRunTargetFromActiveChat();
          syncChatLinkChipsFromActiveChat();
        }
        renderChatInForegroundShell(sameChat);
        syncComposerFromStreamingState();
        renderSidebar();
        scheduleSaveSessions();
        void import('../tools/stream-chat-dom').then((m) => m.remountStreamDomForChat(id));
      }
    }
    closeMobileSidebar();
    applySidebarVisuals();
    return;
  }
  const prevActiveId = sessionState.activeId;
  const leaving = prevActiveId
    ? sessionState.chats.find((c) => c.id === prevActiveId)
    : undefined;
  if (leaving) {
    maybeMarkChatUnreadAfterLeave(leaving);
  }
  const chat = sessionState.chats.find((c) => c.id === id);
  if (!chat) return;
  sessionState.activeId = id;
  // Transfer the field with its owner before hydration yields to input/blur
  // events or a send acknowledgement from the conversation we're leaving.
  switchComposerDraft(prevActiveId, chat);
  markSessionScalarsDirty();
  rememberActivatedChat(chat);
  const historyPending = chat.historyLoaded === false;
  if (historyPending) {
    const cancelPending = scheduleChatHistoryPendingPaint(() => sessionState?.activeId === id && isCurrent());
    try { await ensureChatHistoryLoaded(id); } finally { cancelPending(); }
    if (!sessionState || sessionState.activeId !== id || !isCurrent()) return;
  }
  syncAskQuestionModalOnChatSwitch(prevActiveId, id);
  notifyAskQuestionDisplayContextChanged();
  acknowledgeChatViewed(id);
  syncModelSelectForActiveChat();
  if (historyPending) renderChatInForegroundShell(chat);
  else paintActiveChatInForegroundShell(chat);
  void import('../usage/code-change-backfill').then((m) =>
    m.ensureChatCodeChangeBackfillOnSwitch(chat).then(() => {
      if (sessionState?.activeId !== id) return;
      updateCodeChangeStrip(chat);
      updateWorkspaceCodeChangeDisplay();
    }),
  );
  renderStatsForChat(chat);
  syncModeSelectorFromActiveChat();
  syncComposerReasoningEffortFromActiveChat();
  syncComposerPinnedSkillFromActiveChat();
  syncChatLinkChipsFromActiveChat();
  syncComposerRunTargetFromActiveChat();
  clearPanelCwdUserOverride();
  syncPanelFromActiveChat();
  syncWorkAgentDevFromActiveChat();
  syncGoalActiveHint();
  syncLoopActiveHint();
  if (isGoalEvaluating(chat.id)) {
    syncGoalEvalUi(chat.id);
  }
  syncTodoPanel();
  onModelRoutingActiveChatChanged(chat.id);
  void import('./terminal-panel').then((m) => m.refreshTerminalHistoryForActiveChat());
  syncComposerFromStreamingState();
  renderSidebar();
  scheduleSaveSessions();
  closeMobileSidebar();
  applySidebarVisuals();
  void import('../tools/stream-chat-dom').then((m) => m.remountStreamDomForChat(id));
}

export interface CreateChatWithModeOptions {
  modeId: ModeId;
  orchestratePlanPath?: string;
  initialUserMessage?: string;
  /** Use the source chat's binding when creating a follow-up. */
  modelId?: string;
  providerId?: string;
  forceNewChat?: boolean;
  /**
   * Workspace root to bind the new chat to; defaults to the current workspace.
   * Passed explicitly by background spawners (e.g. /followup) that must land in the
   * source chat's workspace even when the user has since switched folders.
   */
  workspacePath?: string;
  /** Pin a recovery handoff to the checkout where the action failed, before its first turn. */
  gitRecoveryTarget?: { cwd: string; branch?: string };
  /** Checkout explicitly selected for a new thread in the current workspace. */
  checkoutTarget?: { cwd: string; branch?: string };
  /** Start a draft branch from already-loaded history, without replaying a turn. */
  fork?: { sourceChatId: string; name: string; history: Message[]; checkout?: string; branch?: string };
}

// ── Create ───────────────────────────────────────────────────────────────────

/** Sync composer chrome after reusing or retargeting the active chat row. */
function syncCreateChatChrome(chatId: string): void {
  syncModeSelectorFromActiveChat();
  syncComposerReasoningEffortFromActiveChat();
  syncComposerPinnedSkillFromActiveChat();
  syncChatLinkChipsFromActiveChat();
  syncComposerRunTargetFromActiveChat();
  syncWorkAgentDevFromActiveChat();
  onModelRoutingActiveChatChanged(chatId);
}

/** Send a new chat's opening message through the server engine. */
async function kickoffSeededChatTurn(chat: Chat, message: string): Promise<void> {
  const { sendProgrammaticChatText } = await import('../chat/messaging');
  try {
    await sendProgrammaticChatText(chat, message, { clearComposerOnSend: false, titleSeed: message });
  } catch (error) {
    // A rejected opening message must not leave an empty chat: keep it as the
    // draft so the user can edit and resend it.
    if (!chat.history?.length && !hasComposerDraft(chat)) {
      const { persistComposerDraftOnChat, applyComposerDraftForChat, flushComposerDraftSessionSave } = await import('./composer-draft');
      persistComposerDraftOnChat(chat, message);
      if (sessionState?.activeId === chat.id) applyComposerDraftForChat(chat);
      flushComposerDraftSessionSave(chat.id);
    }
    throw error;
  }
}

export interface CreateChatWithModeResult {
  ok: boolean;
  chatId?: string;
  modeId?: ModeId;
  orchestratePlanPath?: string;
  error?: string;
}

/** Create and activate a chat with a preset operating mode (tool handoff). */
export async function createChatWithMode(
  options: CreateChatWithModeOptions,
): Promise<CreateChatWithModeResult> {
  cancelWorkspaceChatSelection();
  const originWorkspace = getWorkspacePath();
  const originChatId = sessionState?.activeId;
  try { await loadDefaultModelValue(); }
  catch (error) { return { ok: false, error: error instanceof Error ? error.message : 'Could not read the last selected model' }; }
  const explicitCheckout = options.checkoutTarget ?? options.gitRecoveryTarget;
  if (explicitCheckout && originWorkspace !== getWorkspacePath()) return { ok: false, error: 'The workspace changed. Reopen Source Control and try again.' };
  if (options.fork && (originWorkspace !== getWorkspacePath() || options.fork.sourceChatId !== sessionState?.activeId)) {
    return { ok: false, error: 'The source chat changed. Open Fork again.' };
  }
  if (!options.workspacePath && (originWorkspace !== getWorkspacePath() || originChatId !== sessionState?.activeId)) return { ok: false, error: 'The chat context changed. Try New chat again.' };
  const requestedWorkspace = options.workspacePath?.trim();
  const workspacePath = requestedWorkspace || getWorkspacePath();
  if (options.checkoutTarget && normalizeWorkspacePath(workspacePath) !== normalizeWorkspacePath(originWorkspace)) {
    return { ok: false, error: 'Open the workspace that owns this checkout before starting a chat there.' };
  }
  if (document.getElementById('codeMapChatSidebar')) {
    teardownCodeBrainMapBeforeChatPaint();
  }
  const active = getActiveChat();
  flushActiveComposerDraftBeforeNewChat();
  setSidebarChatView('working');

  const requestedMode = normalizeModeId(options.modeId);
  const workflowSkill = workflowSkillForMode(options.modeId);
  // An explicit workspace must never reuse (or retarget) the active chat.
  const sameWorkspace =
    !requestedWorkspace &&
    normalizeWorkspacePath(active.workspacePath ?? '') === normalizeWorkspacePath(workspacePath);
  const canReuseEphemeral =
    !explicitCheckout &&
    !options.forceNewChat &&
    !requestedWorkspace &&
    !options.initialUserMessage?.trim() &&
    isEphemeralEmptyChat(active) &&
    !isChatArchived(active) &&
    sameWorkspace &&
    !isMainColumnOverlaySuppressingChatDom();

  if (canReuseEphemeral) {
    const activeMode = normalizeModeId(active.modeId);
    {
      if (requestedMode !== activeMode) {
        active.modeId = requestedMode;
      }
      if (workflowSkill) active.pinnedSkill = { id: workflowSkill };
      else if (workflowSkillForMode(active.pinnedSkill?.id)) delete active.pinnedSkill;
      applyDefaultModelToChat(active);
      touchChat(active);
      resetComposerForEphemeralReuse();
      recordChatOpened(active.id);
      paintActiveChatInForegroundShell(active);
      syncCreateChatChrome(active.id);
      clearPanelCwdUserOverride();
      syncPanelFromActiveChat({ forceFileTree: true });
      syncModelSelectForActiveChat();
      renderSidebar();
      scheduleSaveSessions();
      closeMobileSidebar();
      applySidebarVisuals();
      return {
        ok: true,
        chatId: active.id,
        modeId: requestedMode,
        orchestratePlanPath: active.orchestratePlanPath,
      };
    }
  }

  const modeId = requestedMode;
  const { modelId } = readDefaultModelBinding();
  const chat = createEmptyChatObject(modelId, requestedWorkspace || undefined);
  applyDefaultModelToChat(chat);
  if (options.modelId?.trim()) {
    chat.modelId = options.modelId.trim();
    chat.providerId = options.providerId?.trim() || undefined;
  }
  chat.modeId = modeId;
  if (workflowSkill) chat.pinnedSkill = { id: workflowSkill };

  const defaultPin = buildDefaultPinnedSkillForNewChat();
  if (defaultPin) {
    chat.pinnedSkill = defaultPin;
  }

  const planPath = options.orchestratePlanPath?.trim();
  if (planPath) {
    const normalized = normalizePlanPath(planPath);
    if (normalized) chat.orchestratePlanPath = normalized;
  }

  const initial = options.fork ? undefined : options.initialUserMessage?.trim();
  if (options.fork) {
    chat.name = options.fork.name;
    chat.history = options.fork.history;
    recordChatMessage(chat);
  }

  if (options.fork?.checkout) {
    chat.worktreeRoot = options.fork.checkout;
    chat.gitBranch = options.fork.branch;
    chat.chatWorktreeManaged = false;
  } else if (explicitCheckout) {
    chat.worktreeRoot = explicitCheckout.cwd;
    chat.gitBranch = explicitCheckout.branch;
    chat.chatWorktreeManaged = false;
    delete chat.worktreeSetupRequired;
    delete chat.worktreeEnabled;
  }

  sessionState!.chats.unshift(chat);
  pruneEphemeralEmptyChats(sessionState!, chat.id);
  sessionState!.activeId = chat.id;
  rememberActivatedChat(chat);
  if (!initial) resetComposerForEphemeralReuse();
  recordChatOpened(chat.id);
  paintActiveChatInForegroundShell(chat);
  renderStatsForChat(chat);
  syncCreateChatChrome(chat.id);
  clearPanelCwdUserOverride();
  syncPanelFromActiveChat();
  syncModelSelectForActiveChat();
  void import('./terminal-panel').then((m) => m.refreshTerminalHistoryForActiveChat());
  syncComposerFromStreamingState();
  renderSidebar();
  scheduleSaveSessions();
  closeMobileSidebar();
  applySidebarVisuals();

  if (initial) {
    void kickoffSeededChatTurn(chat, initial).catch(error => {
      setStatus('err', error instanceof Error ? error.message : String(error));
    });
  }

  return {
    ok: true,
    chatId: chat.id,
    modeId,
    orchestratePlanPath: chat.orchestratePlanPath,
  };
}

export async function createChat(drop?: ComposerDrop): Promise<void> {
  const active = getActiveChat();
  const result = await createChatWithMode({
    modeId: normalizeModeId(active.modeId),
    forceNewChat: Boolean(drop),
  });
  if (!result.ok) {
    setStatus('err', result.error || 'Could not create chat');
    return;
  }
  const { launchApp } = await import('../os/router');
  if (drop && sessionState?.activeId !== result.chatId) return;
  const route = getCurrentRoute();
  if (route.appId !== 'code' || route.codeSection !== 'chat' || route.chatId) {
    launchApp('code', { codeSection: 'chat' });
  }
  if (drop && sessionState?.activeId === result.chatId) {
    const input = getActiveComposerSurface().inputEl;
    drop(input);
    input?.focus();
  }
}
