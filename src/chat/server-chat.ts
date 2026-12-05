import type { Chat } from '../types';
import { chatReadOnlyReason } from '../state/chat-relationships';
import { isChatWorktreeSetupPending } from '../state/chat-worktree';
import { getWorkspacePath } from '../state/workspace';
import { ensureChatHistoryLoaded, findChatById, persistSessionsBeforeDeliveryAck, touchChat } from '../state/sessions';
import { readDefaultModelBinding, resolveEffectiveChatModelBinding } from '../models/selection';
import { applyModelSelectValueToChat, encodeModelSelectKey } from '../lib/model-select-key';

/**
 * Every chat runs on the server engine. A chat the renderer just created is an
 * empty root: save it, and its first send makes it a server chat. Anything else
 * that never ran on the server is a read-only transcript from the retired
 * renderer engine.
 */
export async function prepareServerChat(chat: Chat): Promise<void> {
  if (chat.chatCommandVersion === 1) return;
  if (chat.historyLoaded === false) await ensureChatHistoryLoaded(chat.id);
  const readOnly = chatReadOnlyReason(chat);
  if (readOnly) throw new Error(readOnly);
  if (chat.historyLoaded === false) throw new Error('This conversation is still loading. Try again in a moment.');
  if (isChatWorktreeSetupPending(chat.id)) throw new Error('Worktree setup is still running. Wait for it to finish.');
  if (chat.worktreeSetupRequired && !chat.worktreeEnabled) throw new Error('Retry worktree setup or explicitly choose Local before sending.');
  if (!chat.workspacePath?.trim()) {
    const workspace = getWorkspacePath();
    if (!workspace) throw new Error('Open a project folder before sending.');
    chat.workspacePath = workspace;
  }
  // A new root can inherit a bare model id. Resolve its catalog/default binding
  // before the server captures an immutable provider/model selection.
  const binding = resolveEffectiveChatModelBinding(chat);
  const remembered = !binding.providerId ? readDefaultModelBinding() : null;
  const value = remembered?.providerId && remembered.modelId === binding.modelId
    ? encodeModelSelectKey(remembered.providerId, remembered.modelId) : binding.selectValue;
  if (value) applyModelSelectValueToChat(chat, value);
  else if (binding.modelId && !chat.modelId?.trim()) {
    chat.modelId = binding.modelId;
    if (binding.providerId) chat.providerId = binding.providerId;
  }
  if (!chat.modelId?.trim()) throw new Error('Select a model first');
  touchChat(chat);
  if (!await persistSessionsBeforeDeliveryAck(chat.id)) throw new Error('Could not save the conversation before sending. Your draft is kept.');
  if (findChatById(chat.id) !== chat) throw new Error('The conversation changed while preparing to send. Retry from its current view.');
}
