import { showToast } from '../../ui/toast';
import { resolveChatContextBudget } from './chat-context-budget';
import { getContextBudget } from '../context-usage';
import { compactionDividerLabel } from '../../ui/compaction-divider';
import { refreshContextUsageRing } from '../../ui/context-usage-ring';
import { resolveEffectiveChatModelBinding } from '../../ui/default-model';
import { renderChatFromHistory } from '../../ui/messages';
import { setStatus } from '../../ui/status';
import { ensureChatHistoryLoaded, getActiveChat, scheduleSaveSessions, sessionState, touchChat } from '../../state/sessions';
import { isChatTurnInProgress } from '../chat-turn-guard';
import type { ApiMessage, Chat, ContextNoticeMessage } from '../../types';
import {
  compactMessages,
  latestCompactionCheckpoint,
  projectMessages,
  resolveCompactionConfig,
  transcriptRowsWithIds,
} from '../../../server/runner/compaction/index.js';
import { recordCompactionCheckpoint } from './context-notice';
import { parseCompactSlashInput } from './parse-compact-command';

export type CompactCommandDispatch = 'handled' | null;

export type CompactChatResult =
  | { ok: true; notice: ContextNoticeMessage; status: string }
  | { ok: false; reason: string };

/**
 * Write a manual checkpoint: fold every turn but the most recent ones into the
 * deterministic summary. History is never rewritten — the rows stay, and the
 * next send projects through the new `context` row. No completion call.
 */
export async function compactChatHistory(
  chat: Chat,
  notes?: string | null,
): Promise<CompactChatResult> {
  if (chat.chatCommandVersion === 1 || chat.agentConversation) {
    return { ok: false, reason: 'Manual compaction is not available for this server-managed chat' };
  }
  if (isChatTurnInProgress(chat.id)) {
    return { ok: false, reason: 'Wait for the current reply to finish' };
  }
  await ensureChatHistoryLoaded(chat.id);
  const history = chat.history;
  const length = history.length;
  const tail = history.at(-1);
  const { rows, ids } = transcriptRowsWithIds<ApiMessage>(history);
  if (rows.length === 0) return { ok: false, reason: 'Nothing to compact yet' };
  const latest = latestCompactionCheckpoint(history);
  const agentConfig = resolveChatContextBudget(chat);
  const modelId = resolveEffectiveChatModelBinding(chat).selectValue || chat.modelId || '';
  const before = await getContextBudget({ chat, modelId, includeBreakdown: false });
  const windowTokens = before.limit;
  const config = resolveCompactionConfig(agentConfig, windowTokens);

  const originals = new Map<number, ApiMessage>();
  rows.forEach((row, i) => originals.set(ids[i], row));
  const projected = projectMessages(rows, ids, latest?.checkpoint ?? null);
  const byRow = new Map<ApiMessage, number | null>();
  projected.messages.forEach((row, i) => byRow.set(row, projected.ids[i] ?? null));

  const out = compactMessages({
    messages: projected.messages,
    limit: Number.MAX_SAFE_INTEGER,
    window: windowTokens,
    config,
    prev: latest?.checkpoint ?? null,
    trigger: 'manual',
    notes: notes ?? null,
    idOf: (row) => byRow.get(row),
    originalOf: (id) => originals.get(id),
  });
  if (!out.changed || !out.checkpoint) {
    return {
      ok: false,
      reason: `Nothing to compact: the last ${config.recentTurns} turn${config.recentTurns === 1 ? '' : 's'} always stay in context`,
    };
  }
  // Estimate the proposed prompt without changing live history while async
  // prompt composition runs. A send or another compaction may win that race.
  const preview: Chat = { ...chat, history: history.slice(0, length) };
  const notice = recordCompactionCheckpoint(preview, {
    checkpoint: out.checkpoint,
    droppedTurns: out.droppedTurns,
    droppedRounds: out.droppedRounds,
    elidedRows: out.elidedRows,
    truncated: false,
    tokensBefore: out.tokensBefore,
    tokensAfter: out.tokensAfter,
  });
  const after = await getContextBudget({ chat: preview, modelId, includeBreakdown: false });
  if (chat.history !== history || history.length !== length || history.at(-1) !== tail ||
      chat.chatCommandVersion === 1 || isChatTurnInProgress(chat.id) ||
      (sessionState && !sessionState.chats.includes(chat))) {
    return { ok: false, reason: 'Chat changed while preparing compaction. Try again.' };
  }
  notice.compactionContextUsage = { before: before.used, after: after.used, beforeEstimated: before.isEstimate };
  history.push(notice);
  chat.lastContextTrim = preview.lastContextTrim;
  touchChat(chat);
  return { ok: true, notice, status: compactionDividerLabel(notice) };
}

export async function runManualCompaction(
  chat: Chat, notes?: string | null, onCompacted?: () => void,
): Promise<void> {
  let result: CompactChatResult;
  try {
    result = await compactChatHistory(chat, notes);
  } catch {
    setStatus('err', 'Could not compact context. Try again.');
    return;
  }
  if (!result.ok) {
    setStatus('err', result.reason);
    return;
  }
  scheduleSaveSessions({ chatId: chat.id });
  onCompacted?.();
  if (sessionState?.activeId === chat.id) {
    renderChatFromHistory(getActiveChat());
    refreshContextUsageRing();
  }
  showToast(result.status);
}

/**
 * Handle `/compact [focus]` (aliases `/compress`, `/summarize`) before a normal send.
 */
export async function handleCompactCommand(
  chat: Chat,
  rawText: string,
  onCompacted?: () => void,
): Promise<CompactCommandDispatch> {
  const parsed = parseCompactSlashInput(rawText);
  if (!parsed) return null;

  await runManualCompaction(chat, parsed.notes, onCompacted);
  return 'handled';
}
