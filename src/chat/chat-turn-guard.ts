import { getChatAbort } from '../app-state';
import { isChatStreaming } from './streaming-state';
import type { Chat } from '../types';

const chatTurnSetupPending = new Set<string>();

/** A Lead waiting on a chat still accepts follow-ups, but isn't streaming.
 * The server keeps replies to system-initiated updates in the send queue. */
export function isComposerTurnInProgress(chat: Chat): boolean {
  return isChatTurnInProgress(chat.id) ||
    Boolean(chat.chatCommandVersion === 1 && chat.lead && chat.agentExecution?.status === 'waiting_for_agents');
}

/** True while this chat is preparing or running a turn (before or during global streaming). */
export function isChatTurnSetupPending(chatId: string): boolean {
  return chatTurnSetupPending.has(chatId);
}

/** True while a chat turn is in flight (setup, streaming flag, or active abort controller). */
export function isChatTurnInProgress(chatId: string): boolean {
  return (
    isChatStreaming(chatId) ||
    isChatTurnSetupPending(chatId) ||
    Boolean(getChatAbort(chatId))
  );
}

/**
 * Claim setup for a chat turn. Returns false when the chat is already busy.
 */
export function beginChatTurnSetup(chatId: string): boolean {
  if (isChatStreaming(chatId)) {
    return false;
  }
  if (chatTurnSetupPending.has(chatId)) {
    return false;
  }
  chatTurnSetupPending.add(chatId);
  return true;
}

/** Release setup claim after runChatTurn finishes or aborts early. */
export function endChatTurnSetup(chatId: string): void {
  chatTurnSetupPending.delete(chatId);
}
