import { showToast } from '../ui/toast';
import { isChatTurnInProgress } from './chat-turn-guard';
import {
  ensureChatHistoryLoaded,
  activateChatById,
  findChatById,
  getActiveChat,
  refreshSessionsFromServer,
} from '../state/sessions';
import type { TurnSnapshot } from '../types';
import { renderChatFromHistory } from '../ui/messages';
import { setStatus } from '../ui/status';
import { CANONICAL_HISTORY_HINT, chatReadOnlyReason } from '../state/chat-relationships';

export interface ForkOverrides {
  providerId?: string;
  modelId?: string;
  temperature?: number;
  maxTokens?: number;
}

/** Apply fork UI overrides onto a cloned snapshot. */
export function mergeSnapshotOverrides(
  base: TurnSnapshot,
  overrides?: ForkOverrides,
): TurnSnapshot {
  if (!overrides) return base;
  return {
    ...base,
    ...(overrides.providerId !== undefined ? { providerId: overrides.providerId } : {}),
    ...(overrides.modelId !== undefined ? { modelId: overrides.modelId } : {}),
    ...(overrides.temperature !== undefined ? { temperature: overrides.temperature } : {}),
    ...(overrides.maxTokens !== undefined ? { maxTokens: overrides.maxTokens } : {}),
  };
}

/** Fork a server chat at a user message into a new chat that replays it. */
export async function forkFromUserIndex(
  chatId: string,
  userHistoryIndex: number,
  overrides?: ForkOverrides,
): Promise<void> {
  if (isChatTurnInProgress(chatId)) {
    showToast('Finish or stop the current reply first');
    return;
  }
  const chat = findChatById(chatId) ?? (getActiveChat().id === chatId ? getActiveChat() : undefined);
  if (!chat) {
    setStatus('err', 'Chat not found');
    return;
  }
  if (chat.chatCommandVersion !== 1 || chat.agentConversation) {
    showToast(chatReadOnlyReason(chat) ?? CANONICAL_HISTORY_HINT);
    return;
  }
  try {
    if (overrides?.temperature !== undefined || overrides?.maxTokens !== undefined) throw new Error('Replay keeps the saved sampler settings. Sampler overrides are not supported.');
    await ensureChatHistoryLoaded(chatId);
    const row = chat.history[userHistoryIndex];
    if (!Number.isSafeInteger(userHistoryIndex) || userHistoryIndex < 0 || row?.role !== 'user' || !row.messageId) throw new Error('Replay requires a saved user message.');
    const selection = overrides?.providerId !== undefined || overrides?.modelId !== undefined ? {
      providerId: overrides?.providerId ?? '', modelId: overrides?.modelId ?? '', options: {},
    } : undefined;
    if (selection && (!selection.providerId || !selection.modelId)) throw new Error('Select a complete provider/model pair for replay.');
    const { forkManagedChat } = await import('./managed-chat-client');
    const receipt = await forkManagedChat(chatId, row.messageId, { ...(selection ? { selection } : {}) });
    await refreshSessionsFromServer();
    if (getActiveChat().id !== chatId) return;
    await activateChatById(receipt.chatId);
    const forked = findChatById(receipt.chatId);
    if (forked) renderChatFromHistory(forked);
  } catch (error) { setStatus('err', error instanceof Error ? error.message : String(error)); }
}
