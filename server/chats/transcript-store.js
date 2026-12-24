import { createChatRepository, executionMessagePrefix } from './repository.js';
import { createTranscriptDecoration } from '../runner/transcript-decoration.js';
import { isUiOnlyTranscriptRole } from '../runner/injection-notice.js';

/** How often the reply being written is saved, so a crash or a quit loses at most this much of it. */
const PARTIAL_REPLY_SAVE_MS = 1000;

/** Canonical session history adapter for the shared runner, under an execution fence. */
export function createChatTranscriptStore({ chatId, fence, repository = createChatRepository(), now } = {}) {
  if (!chatId || !fence?.executionId || !fence?.ownerId || !Number.isSafeInteger(fence.epoch)) {
    throw new Error('A chat transcript requires its execution ownership fence');
  }
  const decoration = createTranscriptDecoration({ omitSystem: true, ...(now ? { now } : {}) });
  const prefix = executionMessagePrefix(fence.executionId);
  let ordinal = 0;
  const initial = repository.readTranscript(chatId);
  for (const row of initial?.messages ?? []) {
    if (typeof row.messageId !== 'string' || !row.messageId.startsWith(prefix)) continue;
    const value = Number(row.messageId.slice(prefix.length));
    if (Number.isSafeInteger(value)) ordinal = Math.max(ordinal, value);
  }
  let lastAssistantId;
  let pendingAppend;
  let partialText = '';
  let partialTimer;
  let partialSaved = false;
  // Best effort: the turn's own messages are the record, this is only for a turn that never settles.
  const savePartial = text => {
    try { repository.savePartialReply?.(fence.executionId, text, { fence }); partialSaved = Boolean(text); } catch { /* The next save or the message itself follows. */ }
  };
  const clearPartial = () => {
    clearTimeout(partialTimer);
    partialTimer = undefined;
    partialText = '';
    if (partialSaved) savePartial('');
  };
  const notePartial = text => {
    partialText = text;
    if (partialTimer) return;
    partialTimer = setTimeout(() => { partialTimer = undefined; if (partialText) savePartial(partialText); }, PARTIAL_REPLY_SAVE_MS);
    partialTimer.unref?.();
  };
  const assertChat = id => { if (id !== chatId) throw new Error('Transcript belongs to another chat'); };
  return {
    load(id) {
      assertChat(id);
      const stored = repository.readTranscript(chatId);
      if (!stored) return null;
      const messages = [];
      const rowIds = [];
      stored.messages.forEach((row, index) => {
        if (isUiOnlyTranscriptRole(row?.role)) return;
        messages.push(row);
        rowIds.push(stored.rowIds?.[index] ?? index);
      });
      return { messages, rowIds, meta: stored.meta, compaction: stored.compaction ?? null };
    },
    append(id, message) {
      assertChat(id);
      const fingerprint = JSON.stringify(message);
      if (pendingAppend && pendingAppend.fingerprint !== fingerprint) {
        throw new Error('An unsettled transcript append requires recovery');
      }
      if (!pendingAppend) {
        const row = decoration.decorate(message);
        if (!row || isUiOnlyTranscriptRole(row.role)) return -1;
        const next = ordinal + 1;
        pendingAppend = { row, next, fingerprint, messageId: row.messageId ?? `${prefix}${next}` };
      }
      const { row, next, messageId } = pendingAppend;
      const appended = repository.appendMessage(chatId, row, { fence, messageId,
        ...(row.commandId ? { commandId: row.commandId } : {}),
      });
      ordinal = next;
      pendingAppend = undefined;
      if (row.role === 'assistant') { lastAssistantId = appended.rowId; clearPartial(); }
      return appended.rowId;
    },
    settleCommand(id, rowId, message) {
      assertChat(id);
      const stored = repository.readMessage(chatId, rowId);
      if (stored?.message.role !== 'tool' || stored.message.tool_call_id !== message.tool_call_id) {
        throw new Error('Pending command row is unavailable');
      }
      repository.patchMessage(chatId, rowId, decoration.decorate(message), { fence, expectedHash: stored.rowHash });
    },
    setMeta(id, meta) {
      assertChat(id);
      repository.setTranscriptMeta(chatId, meta, { fence });
    },
    setCompaction(id, checkpoint) {
      assertChat(id);
      repository.setTranscriptMeta(chatId, { compaction: checkpoint }, { fence });
    },
    observePersisted(id, event) {
      assertChat(id);
      decoration.observe(event);
      if (event.type === 'delta') notePartial(event.text);
      if (event.type === 'round_start' || event.type === 'response_restart') clearPartial();
      if (event.type === 'round_start') lastAssistantId = undefined;
      if (event.type !== 'round_end' || lastAssistantId === undefined) return;
      const stored = repository.readMessage(chatId, lastAssistantId);
      if (!stored || stored.message.role !== 'assistant') throw new Error('Persisted assistant row is unavailable');
      repository.patchMessage(chatId, lastAssistantId, decoration.patchAssistant(stored.message), {
        fence, expectedHash: stored.rowHash,
      });
    },
  };
}
