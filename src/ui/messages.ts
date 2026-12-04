import { syncChatWorktreeSetup } from './chat-worktree-setup';
import { setActivityShimmerText } from './activity-shimmer';
import { notifyManagedChatView } from '../chat/managed-chat-view';
import { captureAgentConversationFocus, createAttributedAgentMessage, isAttributedAgentMessage, syncAgentConversationHeader } from './agent-conversation';
import { syncManagedChatRequests } from './managed-chat-requests';
import { getSharedChatHost } from './shared-chat-host-state';
import { showToast } from './toast';
import { isHubMounted, renderHub, refreshHubLiveData, teardownHub } from './hub';
import { compactAppendedWork, createWorkRange, indexWorkRanges, type WorkRange } from './history-work-range';
import { switchHistoryPosition } from './history-position';
import { mountHistoryPager } from './history-pager';
import { chatHistoryAppendStart, forgetChatSurface, rememberChatSurface, retainedChatHistoryStart } from './chat-surface-state';
import { getTranscriptScroller } from './transcript-scroll';
import { teardownCodeBrainMapBeforeChatPaint } from './code-brain-map';
import { queryCodeMapChatHost } from './code-map/chat-state';
import { teardownIssuesEmbedBeforeChatPaint } from './issues-page';
import {
  isMainColumnOverlaySuppressingChatDom,
  stripMainColumnOverlayClasses,
} from './main-column-overlay';
import { extractInlineThinkingFromContent } from '../api/inline-thinking';
import { apiMessageContentToText } from '../api/message-content';
import { normalizeModeId } from '../chat/modes/types';
import { isHiddenTranscriptUserMessage } from '../chat/hidden-transcript-user-messages';
import {
  contextNoticeAction,
  contextNoticeOutcome,
} from '../chat/context/context-notice';
import { compactionFoldView } from '../../server/runner/compaction/index.js';
import { createCompactionDivider, isCompactionNotice, markOutOfContext } from './compaction-divider';
import {
  injectionNoticeAction,
  injectionNoticeOutcome,
} from '../chat/context/injection-notice';
import type {
  ContextNoticeMessage,
  InjectionNoticeMessage,
  PromptInjectionKind,
  UserMessage,
} from '../types';
import { createIcon, type IconName } from './icon';
import { classifyTurnFailure } from '../chat/turn-failure';
import { getModelRowForSelectOrCanonicalId, resolveModelInfo, showCachedModelInfo } from '../api/models';
import { getPermissionLevelCached } from '../config/tool-security-meta';
import { PERMISSION_LEVEL_META } from '../lib/permissions.mjs';
import { resolveChatWorktreeRoot } from '../state/chat-worktree';
import { getCurrentWorkspaceInfo } from '../state/workspace';
import { bindMarkdownWorkspace } from '../markdown/links';
import { isActiveChatStreaming, isChatStreaming, isStreamDomVisible } from '../chat/streaming-state';
import { STREAMING_CARET_CLASS, STREAMING_CARET_SELECTOR, setAssistantBubbleContent } from '../markdown/renderer';
import { syncComposerMessageQueue } from './composer-message-queue';
import { getPendingTranscriptMessages } from '../chat/message-queue';
import {
  clearActiveGoal,
  clearActiveLoops,
  clearChatTodos,
  clearFollowupChain,
  getActiveChat,
  touchChat,
  scheduleSaveSessions,
} from '../state/sessions';
import type {
  AssistantToolCallMessage,
  AssistantMessage,
  Chat,
  Message,
  ModelInfo,
  QueuedComposerMessage,
  Stats,
  ToolResultMessage,
  Usage,
} from '../types';
import {
  captureChatScrollAnchor,
  getChatScrollRoot,
  restoreChatScrollAnchor,
  scrollChatIfPinned,
  scrollChatToBottom,
} from './chat-scroll';
import {
  appendChatTranscriptNode,
  getActiveChatMountElement,
  isChatAppForeground,
  isCodeChatMount,
  resolveChatMount,
  runWithChatMount,
} from './chat-mount';
import { dismissCodeOverviewForNavigation } from './code-overview';
import { dismissDevServerScreenForNavigation } from './dev-server-screen';
import { closeSubAgentDrawer } from './sub-agent-drawer';
import { closeDrawer } from './settings';
import { appConfirm } from './app-dialog';
import { refreshMetricsStripForChat } from './stats';
import { refreshContextUsageRing } from './context-usage-ring';
import { resetCodeChangeTotals, recomputeWorkspaceCodeChangeTotals } from '../usage/code-change-ledger';
import { normalizeUsageTotals } from '../usage/pricing';
import { formatStatCount } from '../usage/format-stat-count';
import { sessionState } from '../state/sessions';
import { updateWorkspaceCodeChangeDisplay } from './workspace-code-change';
import { resetTokenLedger } from '../usage/token-ledger';
import { updateCodeChangeStrip } from './code-change-strip';
import { renderSidebar } from './sidebar';
import { syncTodoPanel } from './todo-panel';
import { renderThoughtsToggle, syncThoughtsCaretPulse } from './thought-bubbles';
import { renderToolCall, renderToolResult, renderToolInterruption } from './tool-messages';
import { createToolCallBatch, toolCallSummaryTitle, type ToolCallBatchItem } from './tool-call-batch';
import { attachShellKillUi } from './shell-run-ui';
import {
  createStoppedMarkerRow,
  markMessageFailed,
  markMessageStopped,
} from './stopped-affordance';
import { markMessageTruncated } from './truncated-affordance';
import { appendFailedTurnRecoveryActions } from './failed-turn-recovery-actions';
import { indexOfLastFailedAssistantAtTail } from '../chat/history';
import { indexOfUserBeforeBlock } from '../chat/history-truncate-core';
import { restoreGoalAchievedAffordance } from './goal-affordance';
import {
  clearSubAgentCardDomRegistry,
  renderPersistedSubAgentCardsForChat,
} from './sub-agent-cards';
import {
  attachStreamStatus,
  createStreamStatusElement,
  syncPendingStreamStatusVisibility,
  type StreamingStatusHandle,
  type StreamPhase,
} from './stream-status';
import {
  beginStreamAnnouncer,
  cancelStreamAnnouncer,
  completeStreamAnnouncer,
} from './a11y/stream-announcer';
import {
  attachMessageActions,
  type MessageTurnKind,
} from './message-actions';
import { attachVoicePlayButton } from './voice-controls';
import { attachBranchPicker } from './branch-picker';
import {
  renderUserMessageBubble,
  type UserBubbleRenderOptions,
} from './user-message-bubble';
import { getBeforeAfterPairs } from '../design/before-after-integration';
import { renderBeforeAfterCard } from '../design/before-after-card';
import { disposeChatWorkView, installChatWorkView } from './chat-work';

// ── Pending ──────────────────────────────────────────────────────────────────

/** Parse stored tool `arguments` JSON for display in the args <details> block. */
function parseToolArgsForDisplay(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

function isAssistantToolCallMessage(msg: Message): msg is AssistantToolCallMessage {
  return (
    msg.role === 'assistant' &&
    'tool_calls' in msg &&
    Array.isArray((msg as AssistantToolCallMessage).tool_calls) &&
    (msg as AssistantToolCallMessage).tool_calls.length > 0
  );
}

export { resolveModelInfo, showCachedModelInfo } from '../api/models';

/** Suppress per-bubble scroll while bulk-rendering history (renderChatFromHistory). */
let suppressBubbleScroll = false;
let embeddedHistoryPaint = false;
let embeddedHistoryChat: Chat | null = null;

/** Remove landing placeholders before the first live bubble mounts. */
function clearTranscriptEmptyState(mount: HTMLElement): void {
  document.getElementById('emptyState')?.remove();
  for (const el of mount.querySelectorAll(
    '.mn-os-chat-empty, .chat-app-empty, .chat-history-pending',
  )) {
    el.remove();
  }
}

/** Lightweight skeleton rows while lazy history is still in flight on chat switch. */
function buildChatHistoryPendingMarker(): HTMLElement {
  const root = document.createElement('div');
  root.className = 'chat-history-pending';
  root.setAttribute('aria-busy', 'true');
  root.setAttribute('aria-label', 'Loading chat messages');
  for (let i = 0; i < 3; i++) {
    const row = document.createElement('div');
    row.className = 'chat-history-pending__row';
    row.style.setProperty('--chat-history-pending-w', `${76 - i * 10}%`);
    root.appendChild(row);
  }
  return root;
}

/** Clear the transcript mount and show a pending marker synchronously so a switch never leaves another chat's bubbles visible during the history GET. */
export function paintChatTranscriptHistoryPending(mount?: string | HTMLElement): void {
  const mapChatHost = mount == null ? queryCodeMapChatHost(getActiveChat().id) : null;
  const sharedHost = mount == null ? getSharedChatHost(getActiveChat().id)?.transcript : null;
  const embeddedHost = sharedHost ?? mapChatHost;
  const area = embeddedHost ?? resolveChatMount(mount);
  if (!area) return;
  switchHistoryPosition(area, getChatScrollRoot(), mountedContexts.get(area)?.chat);
  mountedContexts.delete(area);
  forgetChatSurface(area);
  disposeChatWorkView(area);
  const codeMount = isCodeChatMount(mount);

  if (codeMount && !embeddedHost && isMainColumnOverlaySuppressingChatDom()) {
    return;
  }

  notifyManagedChatView(getActiveChat().id);

  cancelChatHistoryBackfill();
  runWithChatMount(area, () => {
    clearSubAgentCardDomRegistry();
    clearTranscriptEmptyState(area);
    area.classList.remove('chat-area--hub');
    area.replaceChildren(buildChatHistoryPendingMarker());
  });
}

/** Route pending transcript paint to the active foreground shell (Code / Chat app / desktop). */
export function paintChatHistoryPendingInForegroundShell(): void {
  if (isChatAppForeground()) {
    paintChatTranscriptHistoryPending('#chatAppMessageCol');
    return;
  }
  if (
    dismissCodeOverviewForNavigation() ||
    dismissDevServerScreenForNavigation()
  ) {
    paintChatTranscriptHistoryPending();
    return;
  }
  paintChatTranscriptHistoryPending();
}

// ── Transcript ───────────────────────────────────────────────────────────────

export function renderStatsForChat(chat: Chat): void {
  refreshMetricsStripForChat(chat);
  refreshContextUsageRing();
  if (isHubMounted()) refreshHubLiveData();
}

type ToolResultLookup = Map<
  string,
  {
    content: string;
    attachments?: ToolResultMessage['attachments'];
    codeChange?: ToolResultMessage['codeChange'];
  }
>;

interface HistoryRenderContext {
  chat: Chat;
  toolResultMap: ToolResultLookup;
  ranges: Map<number, WorkRange>;
  /** Latest compaction checkpoint's fold, or null when the chat has none. */
  fold: ReturnType<typeof compactionFoldView>;
  presentation?: ChatTranscriptPresentation;
}

export interface ChatTranscriptPresentation {
  isThoughtExpanded: (key: string) => boolean;
  onThoughtExpandedChange: (key: string, expanded: boolean) => void;
  isToolExpanded: (id: string) => boolean;
  onToolExpandedChange: (id: string, expanded: boolean) => void;
  pendingToolStatus?: 'paused' | 'stopped';
}

/** The main chat's history rows, mounted independently of the active session. */
export function renderChatTranscriptHistory(
  area: HTMLElement,
  history: Message[],
  identity: Pick<Chat, 'id' | 'modeId' | 'workspacePath' | 'worktreeRoot'>,
  presentation: ChatTranscriptPresentation,
): void {
  const chat: Chat = { ...identity, name: '', modelId: '', history,
    updatedAt: 0, lastStats: null, modelInfo: {} };
  const ctx = { ...historyRenderContext(chat), presentation };
  const wasEmbedded = embeddedHistoryPaint;
  const previousChat = embeddedHistoryChat;
  const wasSuppressed = suppressBubbleScroll;
  embeddedHistoryPaint = true;
  embeddedHistoryChat = chat;
  suppressBubbleScroll = true;
  try {
    area.replaceChildren();
    runWithChatMount(area, () => {
      for (let i = 0; i < history.length; i++) appendHistoryDetail(area, ctx, i);
    });
  } finally {
    embeddedHistoryPaint = wasEmbedded;
    embeddedHistoryChat = previousChat;
    suppressBubbleScroll = wasSuppressed;
  }
}

// The pager owns its original boundaries. Deferred renderers share the latest
// results so a tool that settled after mount is also correct on a later revisit.
const mountedContexts = new WeakMap<HTMLElement, HistoryRenderContext>();

function historyRenderContext(chat: Chat): HistoryRenderContext {
  const toolResultMap: ToolResultLookup = new Map();
  for (const msg of chat.history) {
    if (msg?.role !== 'tool') continue;
    toolResultMap.set(msg.tool_call_id, {
      content: msg.content,
      attachments: msg.attachments,
      ...(msg.codeChange ? { codeChange: msg.codeChange } : {}),
    });
  }
  const protectedIndices = new Set(getBeforeAfterPairs(chat.id).map(pair => Number(pair.turnId)));
  return { chat, toolResultMap, ranges: indexWorkRanges(chat, protectedIndices), fold: compactionFoldView(chat.history) };
}

function refreshMountedContext(area: HTMLElement, chat: Chat): [HistoryRenderContext, Map<number, WorkRange>] {
  const latest = historyRenderContext(chat);
  const mounted = mountedContexts.get(area);
  if (!mounted || mounted.chat !== chat) {
    mountedContexts.set(area, latest);
    return [latest, latest.ranges];
  }
  mounted.toolResultMap = latest.toolResultMap;
  mounted.fold = latest.fold;
  return [mounted, latest.ranges];
}

/** Local painters own the open round. Only fold older calls with recorded results. */
export function compactLocalChatWork(chat: Chat, area: HTMLElement): void {
  const [ctx, ranges] = refreshMountedContext(area, chat);
  if (!ranges.size) return;
  const indices = new Map<string, number>();
  for (const range of new Set(ranges.values())) for (const index of range.indices) {
    const message = chat.history[index];
    if (message?.role === 'assistant' && 'tool_calls' in message) {
      for (const call of message.tool_calls) indices.set(call.id, index);
    }
  }
  const update = () => {
    for (const row of area.querySelectorAll<HTMLElement>(':scope > .tool-call-msg, :scope > .tool-call-batch')) {
      const calls = row.matches('.tool-call-msg') ? [row] : Array.from(row.querySelectorAll<HTMLElement>('.tool-call-msg'));
      const first = indices.get(calls[0]?.dataset.toolCallId ?? '');
      if (first === undefined || calls.some(call => indices.get(call.dataset.toolCallId ?? '') !== first)) continue;
      row.dataset.historyIndex = String(first);
    }
    compactAppendedWork(area, ranges, detailRenderer(ctx));
    installChatWorkView(area, chat, () => isChatStreaming(chat.id));
  };
  const scroll = getChatScrollRoot();
  if (scroll) getTranscriptScroller(scroll).preserve(area, update);
  else update();
}

/** Show accepted input immediately without changing the runner's saved history. */
function syncPendingUserMessages(chat: Chat, host: HTMLElement, messages: QueuedComposerMessage[]): void {
  const ids = new Set(messages.map(item => item.id));
  const mountedIds = new Set<string>();
  for (const row of host.querySelectorAll<HTMLElement>('.msg--sending')) {
    const id = row.dataset.pendingCommandId ?? '';
    if (ids.has(id)) mountedIds.add(id);
    else row.remove();
  }
  const statusRow = host.querySelector<HTMLElement>(':scope > .msg--sending-status');
  for (const pending of messages) {
    if (mountedIds.has(pending.id)) continue;
    const message: UserMessage = { role: 'user', content: pending.text, provenance: pending.provenance, commandId: pending.id };
    if (isHiddenTranscriptUserMessage(message)) continue;
    if (isAttributedAgentMessage(message)) {
      const row = createAttributedAgentMessage(chat, message, -1);
      row.removeAttribute('data-history-index');
      row.classList.add('msg--sending'); row.dataset.pendingCommandId = pending.id;
      host.insertBefore(row, statusRow);
      continue;
    }
    const wrap = document.createElement('div');
    wrap.className = 'msg user msg--sending';
    wrap.dataset.pendingCommandId = pending.id;
    if (pending.kind !== 'steer') wrap.setAttribute('aria-busy', 'true');
    const label = document.createElement('div');
    label.className = 'msg-label';
    label.textContent = pending.issue ? 'Issue' : 'You';
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    renderUserMessageBubble(bubble, pending.text, { persistedImages: pending.images, issue: pending.issue, codeMap: pending.codeMap });
    wrap.append(label, bubble);
    host.insertBefore(wrap, statusRow);
  }
}

/** Keep the send status mounted while the accepted turn prepares its first response. */
function syncSendingStatus(chat: Chat, host: HTMLElement, messages: QueuedComposerMessage[]): void {
  let statusRow = host.querySelector<HTMLElement>(':scope > .msg--sending-status');
  const pending = messages.find(item => item.kind !== 'steer');
  const execution = chat.agentExecution;
  const awaitingStream = statusRow?.dataset.chatId === chat.id && (chat.chatCommandVersion !== 1
    ? isChatStreaming(chat.id)
    : execution?.commandId === statusRow.dataset.pendingCommandId &&
      (execution?.status === 'running' || execution?.status === 'loading_model'));
  if ((!pending && !awaitingStream) || host.querySelector(':scope > .msg.assistant[data-stream-phase]:not([data-stream-phase="done"])')) {
    statusRow?.remove();
    return;
  }
  if (!statusRow) {
    statusRow = document.createElement('div');
    statusRow.className = 'msg assistant msg--sending-status';
    statusRow.dataset.chatId = chat.id;
    const label = document.createElement('div');
    label.className = 'msg-label';
    label.textContent = 'Assistant';
    statusRow.append(label, createStreamStatusElement('Sending…'));
    host.append(statusRow);
  }
  if (pending) statusRow.dataset.pendingCommandId = pending.id;
}

/** Update accepted messages without rebuilding the assistant's streaming DOM. */
export function syncPendingTranscriptMessages(chat: Chat, host = getActiveChatMountElement()): void {
  if (!host || getActiveChat().id !== chat.id) return;
  const messages = getPendingTranscriptMessages(chat);
  syncPendingUserMessages(chat, host, messages);
  syncSendingStatus(chat, host, messages);
}

/** Paint the shared transcript in a secondary surface without selecting or repainting Code. */
export function renderEmbeddedChatTranscript(chat: Chat, area: HTMLElement, expanded: Set<number>, presentation?: ChatTranscriptPresentation, isStreaming = () => isChatStreaming(chat.id)): { dispose: () => void } {
  disposeChatWorkView(area);
  const host = document.createElement('div');
  const ctx = { ...historyRenderContext(chat), presentation };
  const tailStart = historyTailStart(ctx, retainedChatHistoryStart(area, chat));
  const syncWorkView = () => installChatWorkView(area, chat, isStreaming, { expanded, isolated: true });
  function paint(target: HTMLElement, callback: () => void): void {
    const wasSuppressed = suppressBubbleScroll;
    const wasEmbedded = embeddedHistoryPaint;
    const previousChat = embeddedHistoryChat;
    suppressBubbleScroll = true;
    embeddedHistoryPaint = true;
    embeddedHistoryChat = chat;
    try { runWithChatMount(target, callback); }
    finally {
      suppressBubbleScroll = wasSuppressed;
      embeddedHistoryPaint = wasEmbedded;
      embeddedHistoryChat = previousChat;
    }
  }
  paint(host, () => {
    for (let i = tailStart; i < chat.history.length; i = ctx.ranges.get(i)?.end ?? i + 1) {
      appendHistoryMessageAt(host, ctx, i);
    }
    const messages = getPendingTranscriptMessages(chat);
    syncPendingUserMessages(chat, host, messages);
    syncSendingStatus(chat, host, messages);
  });
  area.replaceChildren(...host.childNodes);
  syncWorkView();
  const cancelBackfill = mountHistoryPager({ mount: area, from: tailStart,
    scrollRoot: () => area.parentElement,
    rangeStart: i => ctx.ranges.get(i)?.start ?? i,
    renderRow: (row, index) => paint(row, () => appendHistoryMessageAt(row, ctx, index)),
    onPageLoaded: syncWorkView,
  });
  rememberChatSurface(area, chat);
  return { dispose: () => { cancelBackfill(); disposeChatWorkView(area); } };
}

function historyTailStart(ctx: HistoryRenderContext, retained?: number): number {
  const start = Math.min(Math.max(0, ctx.chat.history.length - HISTORY_SYNC_TAIL), retained ?? Infinity);
  return ctx.ranges.get(start)?.start ?? start;
}

function detailRenderer(ctx: HistoryRenderContext) {
  const embedded = embeddedHistoryPaint;
  return (host: HTMLElement, index: number) => {
    const prior = { embeddedHistoryPaint, embeddedHistoryChat, suppressBubbleScroll };
    embeddedHistoryPaint = embedded;
    embeddedHistoryChat = embedded ? ctx.chat : null;
    suppressBubbleScroll = true;
    try { runWithChatMount(host, () => appendHistoryDetail(host, ctx, index)); }
    finally { ({ embeddedHistoryPaint, embeddedHistoryChat, suppressBubbleScroll } = prior); }
  };
}

function appendHistoryMessageAt(host: HTMLElement, ctx: HistoryRenderContext, i: number): void {
  const range = ctx.ranges.get(i);
  if (!range) return appendHistoryDetail(host, ctx, i);
  if (range.start === i) host.append(createWorkRange(range, detailRenderer(ctx), Boolean(ctx.presentation)));
}

/**
 * Render one history entry into `host`. Split out of `renderChatFromHistory` so the transcript
 * can be built in chunks across frames instead of one unbroken task (MIN-793).
 * Caller must already be inside `runWithChatMount(host, …)`.
 */
function appendHistoryDetail(host: HTMLElement, ctx: HistoryRenderContext, i: number): void {
  const { fold } = ctx;
  const msg = ctx.chat.history[i];
  if (!fold || !msg || msg.role === 'context' || i > fold.foldThrough || i === fold.pinnedIndex) {
    appendHistoryMessageRowAt(host, ctx, i);
    return;
  }
  // Folded by the latest checkpoint: still rendered, labeled as out of the model context.
  const before = host.children.length;
  appendHistoryMessageRowAt(host, ctx, i);
  for (let k = before; k < host.children.length; k += 1) markOutOfContext(host.children[k]);
}

function appendHistoryMessageRowAt(host: HTMLElement, ctx: HistoryRenderContext, i: number): void {
  const { chat, toolResultMap } = ctx;
  const msg = chat.history[i];
  if (!msg || !msg.role) return;
  if (msg.role === 'tool') return;
  const attachActions: typeof attachMessageActions = (...args) => {
    if (!ctx.presentation) attachMessageActions(...args);
  };
  const thoughts = ctx.presentation ? {
    expanded: ctx.presentation.isThoughtExpanded(String(i)),
    onExpandedChange: (expanded: boolean) => ctx.presentation?.onThoughtExpandedChange(String(i), expanded),
  } : {};

  if (msg.role === 'context') {
    if (isCompactionNotice(msg)) {
      host.appendChild(
        createCompactionDivider(msg, {
          historyIndex: i,
          superseded: ctx.fold != null && ctx.fold.checkpointIndex !== i,
        }),
      );
      return;
    }
    appendContextNotice(host, msg as ContextNoticeMessage, i);
    return;
  }

  if (msg.role === 'injection') {
    appendInjectionNotice(host, msg as InjectionNoticeMessage, i);
    return;
  }

  if (msg.role === 'user') {
    const userMsg = msg;
    if (isHiddenTranscriptUserMessage(userMsg)) {
      if (userMsg.provenance?.source === 'factory' && Array.isArray(userMsg.factoryTools)) {
        for (const tool of userMsg.factoryTools) {
          const row = renderToolCall(tool.name, tool.args, { standalone: true });
          row.dataset.toolCallId = tool.id;
          row.dataset.historyIndex = String(i);
          row.dataset.turnKind = 'assistant-tools';
          if (tool.result !== undefined) renderToolResult(row, tool.result, undefined, tool.args, undefined, { showFailure: true, failed: tool.failed });
          if (tool.interrupted) renderToolInterruption(row, tool.interrupted);
          host.append(row);
        }
      }
      return;
    }
    if (isAttributedAgentMessage(userMsg)) { host.append(createAttributedAgentMessage(chat, userMsg, i)); return; }
    const { wrap } = appendBubble('user', apiMessageContentToText(userMsg.content), {
      historyIndex: i,
      turnKind: 'user',
      chatId: chat.id,
      modeId: chat.modeId,
    }, { renderFromHistory: true, persistedImages: userMsg.images, issue: userMsg.issue, codeMap: userMsg.codeMap, steer: userMsg.steer });
    if (userMsg.goalAchieved) {
      restoreGoalAchievedAffordance(wrap, userMsg);
    }
    attachActions(wrap, {
      chatId: chat.id,
      historyIndex: i,
      turnKind: 'user',
    });
    if (!ctx.presentation) attachBranchPicker(wrap, chat.id, i);
    return;
  }

  if (isAssistantToolCallMessage(msg)) {
    const prose = msg.content != null ? String(msg.content).trim() : '';
    const toolThinking =
      msg.thinking != null && msg.thinking.length > 0 ? msg.thinking : undefined;
    const hasToolThinking = toolThinking != null && toolThinking.length > 0;
    const summaryTitle = toolCallSummaryTitle(toolThinking ?? [], msg.reasoningFormat);
    if (prose || hasToolThinking && !summaryTitle) {
      const { wrap, bubble } = appendBubble('assistant', prose, {
        historyIndex: i,
        turnKind: 'assistant-tools',
        chatId: chat.id,
        modeId: chat.modeId,
      });
      if (!prose && hasToolThinking) {
        bubble.remove();
      }
      if (hasToolThinking && !summaryTitle) {
        const durationMs = msg.thinkingDurationMs;
        renderThoughtsToggle(wrap, toolThinking!, {
          reasoningFormat: msg.reasoningFormat,
          ...thoughts,
          durationMs: durationMs != null && durationMs > 0 ? durationMs : undefined,
        });
      }
      appendMessageMetricSlots(wrap, msg.stats, msg.usage);
      if (msg.stopped) {
        markMessageStopped(wrap);
      }
      attachActions(wrap, {
        chatId: chat.id,
        historyIndex: i,
        turnKind: 'assistant-tools',
      });
    }
    const stoppedNeedsMarkerRow = Boolean(msg.stopped) && !prose && (!hasToolThinking || Boolean(summaryTitle));

    let firstToolEl: HTMLElement | null = null;
    const toolItems: ToolCallBatchItem[] = [];
    for (const tc of msg.tool_calls) {
      const argsObj = parseToolArgsForDisplay(tc.function.arguments);
      const toolWrap = renderToolCall(tc.function.name, argsObj, { standalone: embeddedHistoryPaint });
      toolWrap.dataset.toolCallId = tc.id;
      toolWrap.dataset.historyIndex = String(i);
      toolWrap.dataset.turnKind = 'assistant-tools';
      toolItems.push({ name: tc.function.name, wrap: toolWrap });
      if (!firstToolEl) firstToolEl = toolWrap;
      const stored = toolResultMap.get(tc.id);
      if (stored !== undefined) {
        renderToolResult(
          toolWrap,
          stored.content,
          stored.attachments,
          argsObj,
          stored.codeChange,
        );
      } else if (ctx.presentation?.pendingToolStatus) {
        renderToolInterruption(toolWrap, ctx.presentation.pendingToolStatus);
      }
      if (!ctx.presentation) attachShellKillUi(toolWrap, tc.function.name, tc.id, argsObj, undefined, chat.id);
      const details = toolWrap.querySelector<HTMLDetailsElement>('.tool-call-details');
      if (details && ctx.presentation) {
        details.open = ctx.presentation.isToolExpanded(tc.id);
        details.addEventListener('toggle', () => ctx.presentation?.onToolExpandedChange(tc.id, details.open));
      }
    }
    if (toolItems.length > 1 || summaryTitle) {
      const batch = createToolCallBatch(toolItems, summaryTitle);
      batch.dataset.historyIndex = String(i);
      batch.dataset.turnKind = 'assistant-tools';
      host.appendChild(batch);
    } else if (firstToolEl) {
      host.appendChild(firstToolEl);
    }
    if (!prose && (!hasToolThinking || summaryTitle) && firstToolEl) {
      attachActions(firstToolEl, {
        chatId: chat.id,
        historyIndex: i,
        turnKind: 'assistant-tools',
      });
    }

    for (const pair of ctx.presentation ? [] : getBeforeAfterPairs(chat.id)) {
      if (pair.turnId !== String(i)) continue;
      host.appendChild(renderBeforeAfterCard(pair));
    }
    if (stoppedNeedsMarkerRow) {
      host.appendChild(createStoppedMarkerRow());
    }
    return;
  }

  const text = apiMessageContentToText(msg.content);
  let trimmed = text.trim();
  const withThinking = msg as AssistantMessage;
  let thinkingSegments =
    withThinking.thinking != null && withThinking.thinking.length > 0
      ? withThinking.thinking
      : undefined;
  if (!thinkingSegments?.length && trimmed) {
    const split = extractInlineThinkingFromContent(text);
    if (split.thinking.length > 0 && split.reply.trim()) {
      trimmed = split.reply.trim();
      thinkingSegments = split.thinking;
    }
  }
  const hasThinking = thinkingSegments != null && thinkingSegments.length > 0;
  if (!trimmed && !hasThinking) {
    return;
  }
  const { wrap } = appendBubble('assistant', trimmed, {
    historyIndex: i,
    turnKind: 'assistant',
    chatId: chat.id,
    modeId: chat.modeId,
  });
  if (hasThinking) {
    const durationMs = withThinking.thinkingDurationMs;
    renderThoughtsToggle(wrap, thinkingSegments!, {
      reasoningFormat: withThinking.reasoningFormat,
      ...thoughts,
      durationMs: durationMs != null && durationMs > 0 ? durationMs : undefined,
    });
  }
  if (withThinking.stopped) {
    markMessageStopped(wrap);
  }
  if (withThinking.failed) {
    const tailFailed = indexOfLastFailedAssistantAtTail(chat.history);
    const fork = indexOfUserBeforeBlock(chat.history, i);
    markMessageFailed(
      wrap,
      !ctx.presentation && tailFailed === i && fork >= 0
        ? { chatId: chat.id, forkHistoryIndex: fork }
        : undefined,
    );
  }
  if (withThinking.truncated && !ctx.presentation) {
    markMessageTruncated(wrap, chat);
  }
  appendMessageMetricSlots(wrap, withThinking.stats, withThinking.usage);
  attachActions(wrap, {
    chatId: chat.id,
    historyIndex: i,
    turnKind: 'assistant',
  });
  if (!ctx.presentation) attachVoicePlayButton(wrap, trimmed);
}

/** Newest messages rendered in the switch's own task — what the user actually looks at. */
const HISTORY_SYNC_TAIL = 30;
/** Dispose the current main transcript's history pager when another paint takes ownership. */
let cancelPendingBackfill: (() => void) | null = null;

export function cancelChatHistoryBackfill(): void {
  cancelPendingBackfill?.();
  cancelPendingBackfill = null;
}

/** Release transcript-owned work before another Code section reuses its column. */
export function unmountCodeChatTranscript(area: HTMLElement): void {
  closeSubAgentDrawer();
  cancelChatHistoryBackfill();
  disposeChatWorkView(area);
  clearSubAgentCardDomRegistry();
  forgetChatSurface(area);
}

function backfillChatHistory(area: HTMLElement, ctx: HistoryRenderContext, from: number, onPageLoaded: () => void): void {
  cancelPendingBackfill = mountHistoryPager({ mount: area, from,
    scrollRoot: getChatScrollRoot,
    rangeStart: i => ctx.ranges.get(i)?.start ?? i,
    renderRow: (row, index) => {
      const wasSuppressed = suppressBubbleScroll;
      suppressBubbleScroll = true;
      try { runWithChatMount(row, () => appendHistoryMessageAt(row, ctx, index)); }
      finally { suppressBubbleScroll = wasSuppressed; }
    },
    onPageLoaded,
  });
}

function showGraphiteThreadSummary(area: HTMLElement, chat: Chat): void {
  if (area.id !== 'chatArea' || !area.closest('#workspaceSplit')?.querySelector('#graphiteThreadHeader') ||
    area.firstElementChild?.classList.contains('graphite-thread-summary')) return;
  const summary = document.createElement('div');
  summary.className = 'graphite-thread-summary';
  summary.setAttribute('aria-label', 'Thread details');
  const add = (icon: IconName, label: string, description?: string): void => {
    const detail = document.createElement('span');
    if (description) detail.title = description;
    detail.append(createIcon(icon, { size: 12 }), label);
    summary.append(detail);
  };
  const first = chat.history.find(message => message.role === 'user' && !isHiddenTranscriptUserMessage(message));
  if (first?.role === 'user' && first.createdAt && Number.isFinite(first.createdAt)) {
    const started = new Date(first.createdAt);
    if (Number.isFinite(started.getTime())) add('clock', `Started ${started.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`, started.toLocaleString());
  }
  const worktree = resolveChatWorktreeRoot(chat);
  if (worktree) {
    const relative = chat.workspacePath && worktree.startsWith(`${chat.workspacePath}/`) ? worktree.slice(chat.workspacePath.length + 1) : worktree;
    add('gitBranch', relative, worktree);
  }
  if (chat.modelId) add('appModels', getModelRowForSelectOrCanonicalId(chat.modelId)?.display_name || chat.modelId);
  add('shieldCheck', PERMISSION_LEVEL_META[getPermissionLevelCached()].label);
  area.prepend(summary);
}

export function renderChatFromHistory(chat: Chat, mount?: string | HTMLElement): void {
  const mapChatHost = mount == null ? queryCodeMapChatHost(chat.id) : null;
  const sharedHost = mount == null ? getSharedChatHost(chat.id)?.transcript : null;
  const embeddedHost = sharedHost ?? mapChatHost;
  const area = embeddedHost ?? resolveChatMount(mount);
  // Mode changes and background updates can arrive without a mounted chat surface.
  if (!area) return;
  const codeMount = isCodeChatMount(mount);
  const retainedStart = retainedChatHistoryStart(area, chat);
  const appendStart = chatHistoryAppendStart(area, chat);
  const restorePosition = appendStart === undefined
    ? switchHistoryPosition(area, getChatScrollRoot(), mountedContexts.get(area)?.chat, chat) : undefined;
  if (appendStart === undefined) {
    mountedContexts.delete(area);
    forgetChatSurface(area);
  }
  const scrollAnchor = appendStart === undefined && retainedStart !== undefined ? captureChatScrollAnchor() : null;
  const restoreAgentFocus = captureAgentConversationFocus(area, chat.id);
  if (appendStart === undefined) disposeChatWorkView(area);
  // A newer paint owns the transcript; the previous chat's chunks must not land in it.
  if (appendStart === undefined) cancelChatHistoryBackfill();


  if (codeMount && !embeddedHost && isMainColumnOverlaySuppressingChatDom()) {
    return;
  }

  notifyManagedChatView(chat.id);
  runWithChatMount(area, () => {
  suppressBubbleScroll = true;
  try {
  if (codeMount && !embeddedHost) {
    teardownCodeBrainMapBeforeChatPaint();
    teardownIssuesEmbedBeforeChatPaint();
    stripMainColumnOverlayClasses();
  }
  updateCodeChangeStrip(chat);
  if (appendStart === undefined) clearSubAgentCardDomRegistry();
  const pending = getPendingTranscriptMessages(chat);
  if (!chat.history.length && !pending.length && !isChatStreaming(chat.id)) {
    if (chat.agentConversation) {
      if (codeMount) teardownHub();
      area.replaceChildren();
    } else if (chat.worktreeSetupRequired) {
      if (codeMount) teardownHub();
      area.replaceChildren();
    } else if (mapChatHost || sharedHost) {
      area.replaceChildren();
    } else if (codeMount) {
      // Graphite keeps the composer outside the transcript on the starter page.
      if (document.querySelector('#mainColumn > .graphite-new-thread__intro')) {
        teardownHub();
        area.replaceChildren();
      } else {
        renderHub(chat);
      }
    } else {
      area.innerHTML = '';
      renderPersistedSubAgentCardsForChat(chat);
    }
    scrollChatToBottom();
    refreshContextUsageRing();
    return;
  }
  if (codeMount) {
    teardownHub();
  }
  if (appendStart !== undefined) {
    const update = () => {
      const sending = area.querySelector(':scope > .msg--sending-status');
      if (chat.history.length > appendStart) {
        removeStaleLiveStreamingRows(area);
        const [renderCtx, ranges] = refreshMountedContext(area, chat);
        for (let i = appendStart; i < chat.history.length; i++) {
          const range = ranges.get(i);
          if (range?.start === i) {
            area.append(createWorkRange(range, detailRenderer(renderCtx)));
            i = range.end - 1;
            continue;
          }
          const message = chat.history[i];
          if (message.role === 'tool') {
            const tool = Array.from(area.querySelectorAll<HTMLElement>('.tool-call-msg'))
              .find(row => row.dataset.toolCallId === message.tool_call_id);
            if (tool) renderToolResult(tool, message.content, message.attachments, undefined, message.codeChange);
          } else appendHistoryDetail(area, renderCtx, i);
        }
        compactAppendedWork(area, ranges, detailRenderer(renderCtx));
      }
      // Insert the committed input ahead of the status without detaching the status.
      for (let node = sending?.nextSibling; node;) {
        const next = node.nextSibling;
        area.insertBefore(node, sending);
        node = next;
      }
      syncPendingUserMessages(chat, area, pending);
      syncSendingStatus(chat, area, pending);
      installChatWorkView(area, chat, () => isChatStreaming(chat.id));
      renderPersistedSubAgentCardsForChat(chat);
      syncThoughtsCaretPulse(area);
    };
    const root = getChatScrollRoot();
    if (root && chat.history.length > appendStart) getTranscriptScroller(root).preserve(area, update);
    else update();
    refreshMetricsStripForChat(chat);
    refreshContextUsageRing();
    return;
  }
  // Paint off-DOM and swap so the previous transcript stays until the new one is ready (MIN-584).
  const transcriptHost = document.createElement('div');
  const renderCtx = historyRenderContext(chat);
  mountedContexts.set(area, renderCtx);
  const total = chat.history.length;
  const tailStart = historyTailStart(renderCtx, retainedStart);
  runWithChatMount(transcriptHost, () => {
    for (let i = tailStart; i < total; i = renderCtx.ranges.get(i)?.end ?? i + 1) {
      appendHistoryMessageAt(transcriptHost, renderCtx, i);
    }
    syncPendingUserMessages(chat, transcriptHost, pending);
  });
  const sending = area.querySelector<HTMLElement>(':scope > .msg--sending-status');
  if (sending?.dataset.chatId === chat.id) {
    for (const node of Array.from(area.childNodes)) if (node !== sending) node.remove();
    sending.before(...transcriptHost.childNodes);
  } else {
    area.replaceChildren(...transcriptHost.childNodes);
  }
  syncSendingStatus(chat, area, pending);
  if (tailStart === 0) showGraphiteThreadSummary(area, chat);
  installChatWorkView(area, chat, () => isChatStreaming(chat.id));
  backfillChatHistory(area, renderCtx, tailStart, () => {
    if (area.dataset.historyStart === '0') showGraphiteThreadSummary(area, chat);
    // Cards anchor to their spawn tool row; re-place now that the older rows exist.
    runWithChatMount(area, () => renderPersistedSubAgentCardsForChat(chat));
    syncThoughtsCaretPulse(area);
    // Settle disclosures before the pager measures height and restores the reader's position.
    installChatWorkView(area, chat, () => isChatStreaming(chat.id));
    rememberChatSurface(area, chat);
  });
  renderPersistedSubAgentCardsForChat(chat);
  syncThoughtsCaretPulse(area);
  if (scrollAnchor) restoreChatScrollAnchor(scrollAnchor);
  else scrollChatToBottom();
  restorePosition?.();
  refreshMetricsStripForChat(chat);
  refreshContextUsageRing();
  if (isChatStreaming(chat.id) && isStreamDomVisible(chat.id)) {
    void import('../tools/stream-chat-dom').then((m) => {
      // A frame may already have mounted the live row during this repaint.
      if (!area.querySelector(':scope > .msg.assistant[data-stream-phase]')) m.remountStreamDomForChat(chat.id);
    });
  }
  } finally {
    suppressBubbleScroll = false;
    syncComposerMessageQueue();
    syncAgentConversationHeader(chat, area);
    syncManagedChatRequests(chat, area);
    restoreAgentFocus();
    syncChatWorktreeSetup(chat, area);
    rememberChatSurface(area, chat);
    void import('./loop-active-hint').then(({ syncLoopStatusUi }) => {
      syncLoopStatusUi(chat.id);
    });
  }
  });
}

/** Re-render the chat transcript in whichever shell is currently foreground. */
export function renderChatInForegroundShell(chat: Chat): void {
  if (isChatAppForeground()) {
    renderChatFromHistory(chat, '#chatAppMessageCol');
    return;
  }
  renderChatFromHistory(chat);
}

/** Optional history index for message action menus. */
export interface BubbleRenderMeta {
  historyIndex: number;
  turnKind: MessageTurnKind;
  chatId: string;
  /** Mode of the chat when the bubble was rendered (passed to markdown renderer). */
  modeId?: string;
}

export interface AppendUserBubbleOptions extends UserBubbleRenderOptions {
  /** When true, paint chips from persisted history content (default for user rows). */
  renderFromHistory?: boolean;
  /** An inline correction within the current turn. */
  steer?: boolean;
}

// ── Notices ──────────────────────────────────────────────────────────────────

function resolveBubbleTargetChat(meta?: BubbleRenderMeta): Chat {
  const active = getActiveChat();
  const targetId = meta?.chatId?.trim();
  if (!targetId || targetId === active.id) return active;
  return sessionState?.chats.find((c) => c.id === targetId) ?? active;
}

function bindChatMarkdownWorkspace(row: HTMLElement, chat: Pick<Chat, 'worktreeRoot' | 'workspacePath'>): void {
  const workspace = chat.workspacePath?.trim() || getCurrentWorkspaceInfo().path;
  bindMarkdownWorkspace(row, resolveChatWorktreeRoot(chat) ?? workspace);
}

function bubbleDomStub(): { wrap: HTMLDivElement; bubble: HTMLDivElement } {
  const stub = document.createElement('div');
  return { wrap: stub, bubble: stub };
}

interface TranscriptNoticeChipOptions {
  action: string;
  outcome: string;
  icon: IconName;
  body?: string;
  historyIndex: number;
  emptyFallback: string;
}

function injectionNoticeIcon(kind: PromptInjectionKind): IconName {
  switch (kind) {
    case 'brain-notes':
      return 'appBrain';
    case 'code-map':
      return 'appCodeBrainMap';
    case 'context-documents':
      return 'contextDocuments';
    default:
      return 'fileText';
  }
}

function contextNoticeIcon(policy: ContextNoticeMessage['policy']): IconName {
  // Rows written by the retired Brain archive policy keep their icon.
  return policy === 'archive' ? 'archive' : 'compress';
}

/**
 * Mount a checkpoint taken during a live turn: the divider lands before the
 * row still streaming, and rows the fold covers get the out-of-context label.
 */
export function appendCompactionDividerDom(chat: Chat, historyIndex: number): void {
  if (!isStreamDomVisible(chat.id)) return;
  const notice = chat.history[historyIndex];
  if (!isCompactionNotice(notice)) return;
  const mount = getActiveChatMountElement();
  const fold = compactionFoldView(chat.history);
  for (const prior of mount.querySelectorAll<HTMLElement>('.compaction-divider:not(.compaction-divider--superseded)')) {
    prior.replaceWith(
      createCompactionDivider(chat.history[Number(prior.dataset.historyIndex)] as ContextNoticeMessage, {
        historyIndex: Number(prior.dataset.historyIndex),
        superseded: true,
      }),
    );
  }
  // Same anchor injection notices use: the row waiting for this request's reply.
  const streaming = mount.querySelector('.msg.assistant.msg--awaiting-prose');
  const divider = createCompactionDivider(notice, { historyIndex });
  if (streaming?.parentElement === mount) mount.insertBefore(divider, streaming);
  else appendChatTranscriptNode(divider, mount);
  if (!fold) return;
  for (const node of mount.children) {
    if (node === divider || node.classList.contains('compaction-divider')) continue;
    const index = Number((node as HTMLElement).dataset?.historyIndex);
    if (Number.isFinite(index) && index <= fold.foldThrough && index !== fold.pinnedIndex) markOutOfContext(node);
  }
}

function appendTranscriptNoticeChip(
  area: HTMLElement,
  options: TranscriptNoticeChipOptions,
  insertBefore?: ChildNode | null,
): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'context-notice tool-call-msg';
  wrap.dataset.historyIndex = String(options.historyIndex);

  const details = document.createElement('details');
  details.className = 'tool-call-details context-notice__details';

  const summary = document.createElement('summary');
  summary.className = 'tool-call-summary tool-call-summary--ok';

  const statusGlyph = document.createElement('span');
  statusGlyph.className = 'tool-call-status';
  statusGlyph.appendChild(
    createIcon(options.icon, { className: 'tool-call-icon', size: 15 }),
  );

  const action = document.createElement('span');
  action.className = 'tool-call-action';
  action.textContent = options.action;

  const outcome = document.createElement('span');
  outcome.className = 'tool-call-outcome';
  outcome.textContent = options.outcome;

  const chevron = createIcon('chevronDown', {
    className: 'tool-call-chevron',
    size: 14,
  });

  summary.appendChild(statusGlyph);
  summary.appendChild(action);
  summary.appendChild(outcome);
  summary.appendChild(chevron);

  const body = document.createElement('div');
  body.className = 'tool-call-body';

  if (options.body?.trim()) {
    const pre = document.createElement('pre');
    pre.className = 'context-notice__summary';
    pre.textContent = options.body;
    body.appendChild(pre);
  } else {
    const empty = document.createElement('p');
    empty.className = 'context-notice__empty';
    empty.textContent = options.emptyFallback;
    body.appendChild(empty);
  }

  details.appendChild(summary);
  details.appendChild(body);
  wrap.appendChild(details);
  if (insertBefore) {
    area.insertBefore(wrap, insertBefore);
  } else {
    appendChatTranscriptNode(wrap, area);
  }
  return wrap;
}

function appendContextNotice(
  area: HTMLElement,
  notice: ContextNoticeMessage,
  historyIndex: number,
): void {
  appendTranscriptNoticeChip(area, {
    action: contextNoticeAction(notice.policy),
    outcome: contextNoticeOutcome(notice.droppedTurns, notice.summaryText, notice.droppedRounds),
    icon: contextNoticeIcon(notice.policy),
    body: notice.summaryText,
    historyIndex,
    emptyFallback: 'No summary text was recorded for this trim.',
  });
}

function appendInjectionNotice(
  area: HTMLElement,
  notice: InjectionNoticeMessage,
  historyIndex: number,
  insertBefore?: ChildNode | null,
): void {
  const wrap = appendTranscriptNoticeChip(
    area,
    {
      action: injectionNoticeAction(notice.kind),
      outcome: injectionNoticeOutcome(notice.body),
      icon: injectionNoticeIcon(notice.kind),
      body: notice.body,
      historyIndex,
      emptyFallback: 'No injection payload was recorded.',
    },
    insertBefore,
  );
  wrap.classList.add('context-notice--user-turn');
}

/**
 * Mount injection notice chips during an in-flight turn (before assistant stream).
 */
export function appendInjectionNoticesDom(
  notices: InjectionNoticeMessage[],
  startHistoryIndex: number,
  meta?: { chatId?: string },
): void {
  const active = getActiveChat();
  const targetId = meta?.chatId?.trim() || active.id;
  if (targetId !== active.id && !isStreamDomVisible(targetId)) return;
  const chat = resolveBubbleTargetChat({
    chatId: targetId,
    historyIndex: startHistoryIndex,
    turnKind: 'user',
  });
  const mount = getActiveChatMountElement();
  clearTranscriptEmptyState(mount);
  const insertBefore = mount.querySelector('.msg.assistant.msg--awaiting-prose');
  let index = startHistoryIndex;
  for (const notice of notices) {
    appendInjectionNotice(mount, notice, index, insertBefore);
    index += 1;
  }
  scrollChatIfPinned();
}

// ── Bubbles ──────────────────────────────────────────────────────────────────

/**
 * Paint the stopped label on a row the live turn already rendered, matching what
 * a reload draws: chip the bubble when the row has one, otherwise give the label
 * its own row under the tool cards the stop cut short.
 */
export function paintStoppedRowFromHistory(historyIndex: number): void {
  const mount = getActiveChatMountElement();
  const painted = mount.querySelector<HTMLElement>(
    `.msg.assistant[data-history-index="${historyIndex}"]`,
  );
  if (painted) {
    markMessageStopped(painted);
    return;
  }
  appendChatTranscriptNode(createStoppedMarkerRow(), mount);
}

export function appendBubble(
  role: 'user' | 'assistant',
  content: string,
  meta?: BubbleRenderMeta,
  userOptions?: AppendUserBubbleOptions,
): { wrap: HTMLDivElement; bubble: HTMLDivElement } {
  const active = embeddedHistoryChat ?? getActiveChat();
  const targetId = meta?.chatId?.trim() || active.id;
  if (!embeddedHistoryPaint && targetId !== active.id && !isStreamDomVisible(targetId)) {
    return bubbleDomStub();
  }
  const chat = embeddedHistoryChat ?? resolveBubbleTargetChat(meta);
  const mount = getActiveChatMountElement();
  if (!embeddedHistoryPaint) clearTranscriptEmptyState(mount);
  if (!embeddedHistoryPaint && isHubMounted()) {
    teardownHub();
  }

  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;
  bindChatMarkdownWorkspace(wrap, chat);
  if (meta) {
    wrap.dataset.historyIndex = String(meta.historyIndex);
    wrap.dataset.turnKind = meta.turnKind;
    wrap.dataset.chatId = meta.chatId;
  }

  const label = document.createElement('div');
  label.className = 'msg-label';
  label.textContent = role === 'user' ? (userOptions?.issue ? 'Issue' : 'You') : 'Assistant';

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  if (role === 'assistant') {
    setAssistantBubbleContent(bubble, content, {
      streaming: false,
      modeId: meta?.modeId ?? chat.modeId,
    });
  } else if (userOptions?.renderFromHistory !== false) {
    renderUserMessageBubble(bubble, content, userOptions);
    bubble.dataset.historyContent = content;
  } else {
    bubble.textContent = content;
  }

  wrap.appendChild(label);
  wrap.appendChild(bubble);
  const sending = role === 'user' && meta?.historyIndex === 0 && chat.chatCommandVersion !== 1
    ? mount.querySelector<HTMLElement>(':scope > .msg--sending-status')
    : null;
  if (sending?.dataset.chatId === chat.id) {
    const preview = [...mount.querySelectorAll<HTMLElement>(':scope > .msg--sending')]
      .find(row => row.dataset.pendingCommandId === sending.dataset.pendingCommandId);
    if (preview) preview.replaceWith(wrap);
    else sending.before(wrap);
  } else appendChatTranscriptNode(wrap, mount);
  if (!suppressBubbleScroll) {
    if (role === 'user' && !userOptions?.steer) {
      scrollChatToBottom();
    } else {
      scrollChatIfPinned();
    }
  }
  return { wrap, bubble };
}

/** Plain-language title, guidance and raw reason for a failed reply bubble. */
function appendClassifiedError(host: HTMLElement, bubble: HTMLElement, message: string): void {
  const chatId = bubble.closest<HTMLElement>('.msg')?.dataset.chatId;
  const chat = chatId ? sessionState?.chats.find(row => row.id === chatId) : undefined;
  const view = classifyTurnFailure({
    message: message.replace(/^Could not complete this reply:\s*/i, ''),
    providerId: chat?.providerId,
  });
  const title = document.createElement('strong');
  title.className = 'msg-error-title';
  title.textContent = view.title;
  const note = document.createElement('span');
  note.className = 'msg-error-note';
  note.textContent = view.body;
  host.append(title, note);
  if (view.detail && view.detail !== view.body) {
    const details = document.createElement('details');
    details.className = 'msg-error-details';
    const summary = document.createElement('summary');
    summary.textContent = 'Details';
    const reason = document.createElement('p');
    reason.textContent = view.detail;
    details.append(summary, reason);
    host.append(details);
  }
}

/** Inline assistant failure copy (network, provider, or lost generation). */
export function setAssistantErrorBubble(bubble: HTMLDivElement, message: string): void {
  bubble.classList.remove('msg-bubble--md', 'msg-bubble--awaiting', 'graphite-turn-recovery');
  bubble.classList.add('msg-bubble--error');
  bubble.replaceChildren();
  appendClassifiedError(bubble, bubble, message);
}

export interface AssistantErrorRecoveryOptions {
  chatId: string;
  forkHistoryIndex: number;
  onRecover?: () => void;
}

/** Error bubble with Continue + Clear when history could not be auto-rolled back. */
export function setAssistantErrorBubbleWithRecovery(
  bubble: HTMLDivElement,
  message: string,
  recovery: AssistantErrorRecoveryOptions,
): void {
  bubble.classList.remove('msg-bubble--md', 'msg-bubble--awaiting');
  bubble.classList.add('msg-bubble--error');
  bubble.replaceChildren();

  if (bubble.closest('#chatArea') && document.querySelector('#graphiteThreadHeader:not([hidden])')) {
    bubble.classList.add('graphite-turn-recovery');
    const icon = document.createElement('span');
    icon.className = 'graphite-turn-recovery__icon';
    icon.append(createIcon('warning', { size: 14 }));
    const body = document.createElement('div');
    body.className = 'graphite-turn-recovery__body';
    appendClassifiedError(body, bubble, message);
    appendFailedTurnRecoveryActions(body, recovery);
    bubble.append(icon, body);
    return;
  }

  appendClassifiedError(bubble, bubble, message);
  appendFailedTurnRecoveryActions(bubble, recovery);
}

/** DOM row for an in-flight assistant reply (prose bubble hidden until first token). */
export interface StreamingAssistantRow {
  wrap: HTMLDivElement;
  bubble: HTMLDivElement;
  cursor: HTMLDivElement;
  streamStatus: StreamingStatusHandle;
}

/** Update the live stream phase label on an in-flight assistant row. */
export function setStreamingRowPhase(wrap: HTMLElement, phase: StreamPhase): void {
  const phaseAttr = wrap.dataset.streamPhase;
  if (!phaseAttr) return;
  const status = wrap.querySelector('.stream-status');
  if (!status) return;
  const label = status.querySelector('.stream-status__label');
  if (phase === 'prose' || phase === 'done') {
    status.classList.add('hidden');
    status.setAttribute('aria-busy', 'false');
    wrap.dataset.streamPhase = phase;
    return;
  }
  syncPendingStreamStatusVisibility(wrap, status);
  status.setAttribute('aria-busy', 'true');
  status.classList.remove('stream-status--generating', 'stream-status--thinking');
  status.classList.add(
    phase === 'thinking' ? 'stream-status--thinking' : 'stream-status--generating',
  );
  if (label) {
    const text = phase === 'thinking' ? 'Thinking…' : 'Generating response…';
    setActivityShimmerText(label, text, '', { transition: true });
  }
  wrap.dataset.streamPhase = phase;
}

// ── Streaming ────────────────────────────────────────────────────────────────

/** Create an assistant message shell for SSE streaming without showing an empty bubble. */
/** Stub row when the stream targets a chat that is not visible in #chatArea. */
function streamingAssistantRowStub(): StreamingAssistantRow {
  const stub = document.createElement('div');
  const bubble = document.createElement('div');
  const cursor = document.createElement('div');
  return {
    wrap: stub,
    bubble,
    cursor,
    streamStatus: {
      setPhase: () => {},
      setThinkingElapsed: () => {},
      setRuntimeDetail: () => {},
      dispose: () => {},
    },
  };
}

/** Drop orphaned in-flight assistant shells before mounting a fresh stream row. */
function removeStaleLiveStreamingRows(mount: HTMLElement): void {
  for (const row of mount.querySelectorAll('.msg.assistant')) {
    const isAwaiting = row.classList.contains('msg--awaiting-prose');
    const hasLiveCaret = Boolean(row.querySelector(STREAMING_CARET_SELECTOR));
    if (isAwaiting || hasLiveCaret) {
      row.remove();
    }
  }
}

export function appendStreamingAssistantRow(forChatId?: string): StreamingAssistantRow {
  const active = getActiveChat();
  const targetId = forChatId ?? active.id;
  if (!isStreamDomVisible(targetId)) {
    return streamingAssistantRowStub();
  }
  const targetChat =
    targetId === active.id
      ? active
      : sessionState?.chats.find((c) => c.id === targetId) ?? active;
  const mount = getActiveChatMountElement();
  clearTranscriptEmptyState(mount);
  if (isHubMounted()) {
    teardownHub();
  }

  removeStaleLiveStreamingRows(mount);

  const row = createChatStreamingRow(mount, targetChat);
  beginStreamAnnouncer(row.wrap);
  installChatWorkView(mount, targetChat, () => isChatStreaming(targetChat.id));
  scrollChatIfPinned();
  return row;
}

/** Shared streaming shell; the caller owns its mount and lifecycle. */
export function createChatStreamingRow(
  mount: HTMLElement,
  chat?: Pick<Chat, 'worktreeRoot' | 'workspacePath'>,
): StreamingAssistantRow {
  const sending = mount.querySelector<HTMLDivElement>(':scope > .msg--sending-status');
  const wrap = sending ?? document.createElement('div');
  wrap.className = 'msg assistant msg--awaiting-prose';
  if (chat) bindChatMarkdownWorkspace(wrap, chat);
  delete wrap.dataset.pendingCommandId;
  if (!sending) {
    const label = document.createElement('div');
    label.className = 'msg-label';
    label.textContent = 'Assistant';
    wrap.appendChild(label);
  }

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble msg-bubble--awaiting';

  const cursor = document.createElement('div');
  cursor.className = `cursor ${STREAMING_CARET_CLASS}`;
  cursor.setAttribute('aria-hidden', 'true');

  const streamStatus = attachStreamStatus(wrap);
  wrap.appendChild(bubble);
  bubble.appendChild(cursor);
  if (!sending) appendChatTranscriptNode(wrap, mount);
  return { wrap, bubble, cursor, streamStatus };
}

/** Show the assistant prose bubble once streamed content (or fallback text) is ready. */
export function revealAssistantProseBubble(
  wrap: HTMLElement,
  bubble: HTMLElement,
  streamStatus?: StreamingStatusHandle,
): void {
  wrap.classList.remove('msg--awaiting-prose');
  bubble.classList.remove('msg-bubble--awaiting');
  streamStatus?.setPhase('prose');
}

/** True when assistant prose should be painted (non-whitespace or persisted thoughts). */
export function assistantProseHasVisibleContent(
  content: string | null | undefined,
  hasThinking = false,
): boolean {
  const trimmed = content != null ? String(content).trim() : '';
  return trimmed.length > 0 || hasThinking;
}

/** Remove a live streaming assistant shell that would show an empty bubble (tool-only turns, cancelled streams, or turn end with no prose). */
export function removeOrphanStreamingRow(
  wrap: HTMLElement,
  streamStatus?: StreamingStatusHandle,
  isolated = false,
): void {
  streamStatus?.dispose();
  if (!isolated) cancelStreamAnnouncer();
  if (wrap.isConnected) {
    wrap.remove();
  }
}

export interface AnchorPersistedThoughtsOptions {
  reasoningFormat?: 'summary';
  durationMs?: number;
  streamStatus?: StreamingStatusHandle;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}

/** Pin a completed thinking block on an assistant row at the response that produced it. */
export function anchorPersistedThoughtsOnRow(
  wrap: HTMLElement,
  segments: string[],
  opts: AnchorPersistedThoughtsOptions = {},
): void {
  if (segments.length === 0) return;
  renderThoughtsToggle(wrap, segments, {
    reasoningFormat: opts.reasoningFormat,
    expanded: opts.expanded,
    onExpandedChange: opts.onExpandedChange,
    durationMs: opts.durationMs != null && opts.durationMs > 0 ? opts.durationMs : undefined,
  });
  opts.streamStatus?.dispose();
  wrap.querySelector('.msg-bubble')?.remove();
  wrap.querySelector('.stream-status')?.remove();
  wrap.classList.remove('msg--awaiting-prose');
}

/** Retain per-message plugin mount targets and the metric text their callbacks can read. */
export function appendMessageMetricSlots(wrap: HTMLElement, stats?: Stats, usage?: Usage): void {
  if ((!stats && !usage) || wrap.querySelector(':scope > .msg-stats')) return;
  const total = normalizeUsageTotals(usage ?? {}).total_tokens;
  const formattedTotal = total == null ? undefined : formatStatCount(total);
  const metrics: Array<[string, string | undefined, string, string?]> = [
    ['c', stats?.tokens_per_second?.toFixed(1), ' tok/s'],
    ['g', stats?.time_to_first_token?.toFixed(3), 's', 'TTFT '],
    ['y', stats?.generation_time?.toFixed(3), 's', 'gen '],
    ['r', formattedTotal?.display, ' tokens'],
    ['b', stats?.prompt_tokens_per_second?.toFixed(0), ' tok/s', 'pp '],
    ['p', stats?.draft_acceptance == null ? undefined : (stats.draft_acceptance * 100).toFixed(0), '% accepted', 'draft '],
  ];
  const row = document.createElement('div');
  row.className = 'msg-stats';
  row.dataset.pluginSlot = 'chat.message-metrics';
  for (const [kind, value, suffix, prefix = ''] of metrics) {
    if (value === undefined) continue;
    const chip = document.createElement('div');
    chip.className = `stat-chip ${kind}`;
    chip.dataset.messageMetric = '';
    if (kind === 'c') chip.dataset.pluginSlot = 'chat.message-throughput';
    if (kind === 'r' && formattedTotal?.full) chip.title = formattedTotal.full;
    const text = document.createElement('small');
    text.className = 'msg-stat-value';
    text.hidden = true;
    const number = document.createElement('span');
    number.textContent = value;
    text.append(prefix, number, suffix);
    chip.append(text);
    row.append(chip);
  }
  if (row.childElementCount) wrap.append(row);
}

/** Clear the active chat's message history (session row remains). */
export function clearChat(): void {
  if (isActiveChatStreaming()) {
    showToast('Finish the current reply first');
    return;
  }
  void (async () => {
    if (
      !(await appConfirm('Clear all messages in this chat? The chat stays in your sidebar.', {
        confirmLabel: 'Clear',
        danger: true,
      }))
    ) {
      return;
    }
    const chat = getActiveChat();
    clearActiveGoal(chat);
    clearActiveLoops(chat);
    clearFollowupChain(chat);
    clearChatTodos(chat);
    chat.history = [];
    resetTokenLedger(chat);
    resetCodeChangeTotals(chat);
    updateCodeChangeStrip(chat);
    if (sessionState) {
      recomputeWorkspaceCodeChangeTotals(sessionState, chat.workspacePath);
      updateWorkspaceCodeChangeDisplay();
    }
    chat.lastStats = null;
    delete chat.lastNativeContext;
    chat.modelInfo = {};
    chat.lastMessageAt = 0;
    touchChat(chat);
    renderChatFromHistory(chat);
    renderStatsForChat(chat);
    renderSidebar();
    scheduleSaveSessions();
    syncTodoPanel();
    void import('./loop-active-hint').then(({ syncLoopActiveHint }) => {
      syncLoopActiveHint();
    });
    void import('./goal-active-hint').then(({ syncGoalActiveHint }) => {
      syncGoalActiveHint();
    });
    void import('./followup-active-hint').then(({ syncFollowupActiveHint }) => {
      syncFollowupActiveHint();
    });
    closeDrawer();
  })();
}
