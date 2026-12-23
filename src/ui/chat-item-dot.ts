import { streamingChatIds } from '../app-state';
import { chatAwaitingUserInputTool } from '../chat/incomplete-tool-batch';
import { getActiveChat, markChatDirty, sessionState } from '../state/sessions';
import type { Chat } from '../types';
import { projectChatRelationships } from '../state/chat-relationships';
import { setAttributeIfChanged } from './dom-write';

/** Ephemeral "last time user viewed this chat" for unread detection (not persisted). */
const chatLastOpenedAt = new Map<string, number>();

/** Per-chat stream phase for sidebar thinking dots (concurrent streams). */
const streamPhaseByChatId = new Map<string, 'loading_model' | 'generating' | 'thinking'>();

/** Active chat id while a tool-approval strip is open (singleton surface). */
let inputPendingChatId: string | null = null;

/** Chats with a parked or visible ask_question strip (independent of tool approval). */
const questionPendingChatIds = new Set<string>();
const inputPendingListeners = new Set<() => void>();

export function subscribeChatInputPending(listener: () => void): () => void {
  inputPendingListeners.add(listener);
  return () => inputPendingListeners.delete(listener);
}

function notifyInputPending(): void {
  for (const listener of inputPendingListeners) listener();
}

export type ChatItemDotState = 'idle' | 'unread' | 'needs-input' | 'error' | 'waiting' | 'working';

export interface ChatItemDotContext {
  activeChatId: string | null;
  streamingChatIds: ReadonlySet<string>;
  streamPhaseByChatId: ReadonlyMap<string, 'loading_model' | 'generating' | 'thinking'>;
  inputPendingChatId: string | null;
  /** Optional: parked ask_question strips on chats other than `inputPendingChatId`. */
  inputPendingChatIds?: ReadonlySet<string>;
}

/** Build context from app + module state (for sidebar render and DOM sync). */
export function getChatItemDotContext(activeChatId: string | null): ChatItemDotContext {
  return {
    activeChatId,
    streamingChatIds,
    streamPhaseByChatId,
    inputPendingChatId,
    inputPendingChatIds: questionPendingChatIds,
  };
}

/** True when this chat has an in-flight model turn (any stream phase). */
function isChatStreamWorking(chat: Chat, ctx: ChatItemDotContext): boolean {
  if (chat.chatCommandVersion === 1 && chat.agentExecution) return ['running', 'loading_model'].includes(chat.agentExecution.status);
  const phase = ctx.streamPhaseByChatId.get(chat.id);
  const streamingThisChat = ctx.streamingChatIds.has(chat.id);
  if (streamingThisChat) {
    return (
      phase == null ||
      phase === 'loading_model' ||
      phase === 'generating' ||
      phase === 'thinking'
    );
  }
  if (chat.id !== ctx.activeChatId) return false;
  if (!chat.currentGenerationId?.trim()) return false;
  return (
    phase === 'loading_model' || phase === 'generating' || phase === 'thinking'
  );
}

/** True when this chat is blocked on a tool approval or ask_question strip. */
function isChatInputPending(chatId: string, ctx: ChatItemDotContext): boolean {
  if (ctx.inputPendingChatIds?.has(chatId)) return true;
  return ctx.inputPendingChatId != null && chatId === ctx.inputPendingChatId;
}

/** One resolved visual state per chat. */
export function resolveChatItemDotState(chat: Chat, ctx: ChatItemDotContext): ChatItemDotState {
  const status = chat.agentExecution?.status;
  if (status === 'waiting_for_input' || status === 'waiting_for_question' || status === 'waiting_for_approval') return 'needs-input';
  if ((chat.agentRequestSummary ?? chat.agentRequests?.filter(request => request.state === 'pending'))?.length) return 'needs-input';
  if (isChatInputPending(chat.id, ctx)) {
    return 'needs-input';
  }
  if (!chat.chatCommandVersion && !chat.agentConversation && chatAwaitingUserInputTool(chat)) {
    return 'needs-input';
  }
  if (chat.id !== ctx.activeChatId && (chat.turnError === true || chat.agentExecution?.status === 'recovery_required')) {
    return 'error';
  }
  if (status === 'waiting' || status === 'waiting_for_host' || status === 'waiting_for_model' ||
      status === 'waiting_for_capacity' || status === 'waiting_for_agents' ||
      (status === 'completed' && (chat.agentTaskAttention?.pendingCount ?? 0) > 0)) return 'waiting';
  if (isChatStreamWorking(chat, ctx)) {
    return 'working';
  }
  if (chat.agentPendingCommand?.state === 'waiting_for_host' && !chat.agentPendingCommand.held) return 'waiting';
  if (chat.id !== ctx.activeChatId && chat.unread === true) {
    return 'unread';
  }
  return 'idle';
}

/** Fold lightweight descendant attention once; no child histories are needed. */
export function resolveAgentAncestorDotStates(chats: readonly Chat[], ctx: ChatItemDotContext): Map<string, ChatItemDotState> {
  const graph = projectChatRelationships(chats), result = new Map(chats.map(chat => [chat.id, resolveChatItemDotState(chat, ctx)]));
  // Unread replies from earlier child turns must not hide live work in the family.
  const rank: Record<ChatItemDotState, number> = { idle: 0, unread: 1, waiting: 2, working: 3, error: 4, 'needs-input': 5 };
  const ordered = [...graph.roots];
  for (let index = 0; index < ordered.length; index++) ordered.push(...(graph.children.get(ordered[index]!.id) ?? []));
  for (let index = ordered.length - 1; index >= 0; index--) {
    const child = ordered[index]!, parent = graph.parentById.get(child.id); if (!parent) continue;
    const next = result.get(child.id)!;
    if (rank[next] > rank[result.get(parent)!]) result.set(parent, next);
  }
  return result;
}

/** Only actionable states get a colored corner dot. */
export function isChatItemDotVisible(state: ChatItemDotState): boolean {
  return state === 'unread' || state === 'needs-input' || state === 'error';
}

const GROUP_DOT_PRIORITY: readonly ChatItemDotState[] = ['needs-input', 'error', 'unread'];

/** Highest-priority actionable dot among group member chats (for board folder headers). */
export function resolveGroupHeaderDotState(
  members: readonly Chat[],
  ctx: ChatItemDotContext,
  attention?: ReadonlyMap<string, ChatItemDotState>,
): ChatItemDotState | null {
  let best: ChatItemDotState | null = null;
  let bestRank = GROUP_DOT_PRIORITY.length;
  for (const chat of members) {
    const state = attention?.get(chat.id) ?? resolveChatItemDotState(chat, ctx);
    if (!isChatItemDotVisible(state)) continue;
    const rank = GROUP_DOT_PRIORITY.indexOf(state);
    if (rank >= 0 && rank < bestRank) {
      best = state;
      bestRank = rank;
    }
  }
  return best;
}

function applyRowState(row: HTMLElement, state: ChatItemDotState): void {
  setAttributeIfChanged(row, 'data-dot-state', state === 'idle' ? null : state);
  setAttributeIfChanged(row, 'aria-busy', state === 'working' || state === 'waiting' ? 'true' : null);
}

/** Updates data-dot-state on the dot and optional row (for collapsed rail badge styling). */
export function applyChatItemDotClasses(
  dotEl: HTMLElement,
  state: ChatItemDotState,
  rowEl?: HTMLElement | null,
): void {
  // The sidebar re-syncs every row while chats run: write only what changed.
  setAttributeIfChanged(dotEl, 'data-dot-state', state);
  if (dotEl.hidden !== (state === 'idle')) dotEl.hidden = state === 'idle';
  if (rowEl) applyRowState(rowEl, state);
  const existing = dotEl.querySelector('.chat-item-dot__spinner');
  if (state === 'working') {
    if (!existing) {
      const sp = document.createElement('span');
      sp.className = 'chat-item-dot__spinner';
      sp.setAttribute('aria-hidden', 'true');
      dotEl.appendChild(sp);
    }
  } else if (existing) {
    existing.remove();
  }
}

/** Apply or remove the aggregated status dot on a board group header. */
export function applyGroupHeaderDotClasses(
  headEl: HTMLElement,
  state: ChatItemDotState | null,
): void {
  const existing = headEl.querySelector('.chat-group-header__dot');
  if (!state) {
    existing?.remove();
    delete headEl.dataset.dotState;
    return;
  }
  const dotEl =
    existing instanceof HTMLElement
      ? existing
      : (() => {
          const dot = document.createElement('span');
          dot.className = 'chat-group-header__dot';
          dot.setAttribute('aria-hidden', 'true');
          headEl.insertBefore(dot, headEl.firstChild);
          return dot;
        })();
  dotEl.dataset.dotState = state;
  headEl.dataset.dotState = state;
}

/** Refreshes every chat row dot without rebuilding the sidebar list. */
export function syncChatItemDotsInDom(): void {
  const state = sessionState;
  if (!state) return;
  const ctx = getChatItemDotContext(state.activeId);
  const list = document.getElementById('chatList');
  if (!list) return;
  // One pass over chats instead of a find/filter per row and per group header (MIN-793).
  const chatById = new Map(state.chats.map((c) => [c.id, c]));
  const attention = resolveAgentAncestorDotStates(state.chats, ctx);
  const chatsByGroupId = new Map<string, typeof state.chats>();
  for (const chat of state.chats) {
    const groupId = chat.groupId;
    if (!groupId) continue;
    const bucket = chatsByGroupId.get(groupId);
    if (bucket) bucket.push(chat);
    else chatsByGroupId.set(groupId, [chat]);
  }
  for (const row of list.querySelectorAll<HTMLElement>('.chat-item-row[data-chat-id]')) {
    const id = row.dataset.chatId;
    if (!id) continue;
    const chat = chatById.get(id);
    if (!chat) continue;
    const dotState = attention.get(chat.id) ?? resolveChatItemDotState(chat, ctx);
    setAttributeIfChanged(row, 'data-agent-attention', dotState);
    const inGroup = row.classList.contains('chat-item-row--in-group');
    const dot = row.querySelector('.chat-item-dot');
    if (inGroup) {
      dot?.remove();
      applyRowState(row, dotState);
      continue;
    }
    if (!(dot instanceof HTMLElement)) continue;
    applyChatItemDotClasses(dot, dotState, row);
  }
  for (const head of list.querySelectorAll<HTMLElement>('.chat-group-header[data-group-id]')) {
    const groupId = head.dataset.groupId;
    if (!groupId) continue;
    const members = chatsByGroupId.get(groupId) ?? [];
    applyGroupHeaderDotClasses(head, resolveGroupHeaderDotState(members, ctx, attention));
  }
}

/** Alias for call sites that already use this name from the plan. */
export const refreshSidebarChatDots = syncChatItemDotsInDom;

/** Read the last-known stream phase for sidebar dots / stream DOM remount. */
export function getSidebarStreamPhase(
  chatId: string,
): 'loading_model' | 'generating' | 'thinking' | null {
  return streamPhaseByChatId.get(chatId) ?? null;
}

/** Called when the model enters or leaves the reasoning SSE phase for a chat. */
export function setSidebarStreamPhase(
  phase: 'loading_model' | 'generating' | 'thinking' | null,
  chatId?: string,
): void {
  const id = chatId?.trim() || getActiveChat().id;
  if (!id) return;
  if (phase === null) {
    streamPhaseByChatId.delete(id);
  } else {
    streamPhaseByChatId.set(id, phase);
  }
  syncChatItemDotsInDom();
}

/** Marks which chat is blocked on tool approval (singleton composer strip). */
export function setSidebarInputPendingChatId(chatId: string | null): void {
  inputPendingChatId = chatId;
  syncChatItemDotsInDom();
  notifyInputPending();
}

/** True when a visible or parked ask_question strip is blocking this chat. */
export function isChatQuestionPending(chatId: string): boolean {
  const trimmed = chatId.trim();
  return trimmed ? questionPendingChatIds.has(trimmed) : false;
}

/** Mark a chat as waiting on an ask_question strip (visible or parked). */
export function addSidebarInputPendingChatId(chatId: string): void {
  const trimmed = chatId.trim();
  if (!trimmed || questionPendingChatIds.has(trimmed)) return;
  questionPendingChatIds.add(trimmed);
  syncChatItemDotsInDom();
  notifyInputPending();
}

/** Clear the ask_question pending mark for one chat without touching others. */
export function removeSidebarInputPendingChatId(chatId: string): void {
  const trimmed = chatId.trim();
  if (!trimmed || !questionPendingChatIds.delete(trimmed)) return;
  syncChatItemDotsInDom();
  notifyInputPending();
}

/** Convenience: mark pending for the active chat, or clear. */
export function setSidebarInputPendingForActiveChat(active: boolean): void {
  if (!active) {
    setSidebarInputPendingChatId(null);
    return;
  }
  setSidebarInputPendingChatId(getActiveChat().id);
}

/** Mark a failed turn so inactive chats show a red sidebar dot until opened again. */
export function markChatTurnError(chat: Chat): void {
  chat.turnError = true;
}

/** Records that the user opened this chat (baseline for unread vs new assistant activity). */
export function recordChatOpened(chatId: string): void {
  chatLastOpenedAt.set(chatId, Date.now());
}

/** Boot: treat the initially active chat as "opened" so we do not mark unread incorrectly. */
export function bootstrapActiveChatOpenedTimestamp(): void {
  recordChatOpened(getActiveChat().id);
}

/** If the assistant produced output after the user last viewed this chat, mark unread (typically called when switching away from this chat). */
export function maybeMarkChatUnreadAfterLeave(chat: Chat): void {
  // Managed chats use the server's observed activity cursor, not renderer clocks.
  if (chat.chatCommandVersion === 1) return;
  const openedAt = chatLastOpenedAt.get(chat.id) ?? 0;
  const lastAsst = chat.lastAssistantAt;
  if (lastAsst != null && Number.isFinite(lastAsst) && lastAsst > openedAt) {
    chat.unread = true;
  }
}

/** Mark replies on other chats unread; replies already being viewed advance the read baseline. */
export function recordAssistantReplyOnChat(chat: Chat): void {
  chat.lastAssistantAt = Date.now();
  if (sessionState?.activeId !== chat.id) {
    chat.unread = true;
  } else {
    chatLastOpenedAt.set(chat.id, chat.lastAssistantAt);
  }
  markChatDirty(chat);
}
