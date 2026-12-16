import type { Chat } from '../types';
import { normalizeModeId } from './modes/types';
import { isGraphiteSideChat } from '../lib/graphite-side-chat.mjs';

/** Server executions this window saw running, keyed by chat id. */
const running = new Map<string, string>();

/** Forget observed executions (unit tests). */
export function resetManagedTurnEffectsForTests(): void {
  running.clear();
}

/**
 * Renderer-side effects of a finished server turn: Brain post-turn synthesis and
 * the party-mode burst. They run once per execution this window saw running and
 * then complete, so a reload or reconnect onto an already-finished turn does not
 * repeat them.
 */
export function noteManagedTurnExecution(
  chat: Chat,
  execution: { executionId: string; status: string } | undefined = chat.agentExecution,
  effects: (chat: Chat) => Promise<void> = runManagedTurnEffects,
): void {
  if (chat.chatCommandVersion !== 1 || !execution?.executionId) return;
  if (execution.status !== 'completed') {
    if (['failed', 'stopped', 'cancelled', 'recovery_required'].includes(execution.status)) running.delete(chat.id);
    else running.set(chat.id, execution.executionId);
    return;
  }
  if (running.get(chat.id) !== execution.executionId) return;
  running.delete(chat.id);
  void effects(chat).catch(() => {});
}

async function runManagedTurnEffects(chat: Chat): Promise<void> {
  if (chat.agentConversation || isGraphiteSideChat(chat)) return;
  const [{ isPartyModePinned }, { isStreamDomVisible }] = await Promise.all([
    import('../skills/partymode-client'),
    import('./streaming-state'),
  ]);
  if (isPartyModePinned(chat.pinnedSkill) && isStreamDomVisible(chat.id)) {
    void import('../ui/party-confetti').then(module => module.burstPartyConfetti()).catch(() => {});
  }
  if (chat.historyLoaded === false) return;
  const lastAssistant = [...chat.history].reverse().find(message => message.role === 'assistant');
  const assistantText = typeof lastAssistant?.content === 'string' ? lastAssistant.content : '';
  if (!assistantText.trim()) return;
  if (isStreamDomVisible(chat.id)) {
    void import('../ui/voice-controls').then(module => module.autoReadReply(assistantText)).catch(() => {});
  }
  if (normalizeModeId(chat.modeId) === 'debug') return;
  const [{ schedulePostTurnSynthesis }, { buildSynthesisExcerpt, buildSynthesisMessages }] = await Promise.all([
    import('../synthesis/client'),
    import('../synthesis/post-turn'),
  ]);
  let toolCount = 0;
  for (let index = chat.history.length - 1; index >= 0; index--) {
    const message = chat.history[index];
    if (message.role === 'user') break;
    if (message.role === 'assistant' && 'tool_calls' in message) toolCount += message.tool_calls?.length ?? 0;
  }
  schedulePostTurnSynthesis({
    chatId: chat.id,
    messages: buildSynthesisMessages(chat),
    roundCount: 1,
    toolCount,
    sourceExcerpt: buildSynthesisExcerpt(chat),
    assistantText,
  });
}
