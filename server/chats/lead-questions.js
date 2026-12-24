import { ASK_QUESTION_OTHER_ID, validateAskQuestionArgs } from '../../src/lib/ask-question.mjs';
import { wrapUntrusted } from '../../src/lib/untrusted.mjs';
import { ChatContractError } from './contracts.js';
import { isHumanTurn } from './ordinary-consent.js';
import { assertChatToolAllowed, createChatPolicy } from './policy.js';
import { wasLedBy } from './lead-schema.js';
import { hashChatPayload } from './repository.js';
import { CHAT_READ_MAX_BYTES } from './tool-reads.js';

const fail = message => { throw new ChatContractError('invalid_request', message); };

function boundExecution(repository, target, executionId) {
  const execution = repository.getExecution(executionId);
  const lease = repository.getLease(target.chat.id);
  if (execution?.chatId !== target.chat.id || lease?.executionId !== executionId ||
      execution.captured.checkoutIdentity !== target.checkoutIdentity ||
      execution.captured.scope?.workspaceId !== target.scope.workspaceId ||
      execution.captured.cancellationEpoch !== repository.getCancellationEpoch(target.chat.id)) return null;
  repository.assertFence(target.chat.id, lease);
  return repository.getCommand(execution.commandId)?.effectiveCommand;
}

// Only called after target authorization. A watch alone isn't proof that a
// particular turn is an assignment (the person can also use the child chat).
export function watchedQuestions(repository, caller, source, target, grant) {
  if (!grant || source.chat.archivedAt || target.chat.archivedAt || !target.chat.explicitOrdinaryRoot ||
      target.chat.startedByLead !== caller.chatId || target.chat.lead || target.chat.worktreeSetupRequired ||
      !target.checkoutIdentity || (grant.watch.workspaceIntentId ? !grant.coordinationTarget :
        grant.watch.checkoutIdentity !== target.checkoutIdentity)) return [];
  const command = boundExecution(repository, source, caller.executionId);
  if (!isHumanTurn(command) && !(command?.provenance.actor === 'system' && command.provenance.source === 'lead_watch')) return [];
  const execution = repository.getLatestExecution(target.chat.id);
  if (execution?.status !== 'waiting_for_input') return [];
  const origin = boundExecution(repository, target, execution.executionId)?.provenance;
  if (origin?.actor !== 'agent' || origin.source !== 'remote_lead' && !(origin.source === 'agent_tool' &&
      (origin.sourceChatId === caller.chatId || wasLedBy(repository.getDatabase(), target.chat.id, origin.sourceChatId)))) return [];
  assertChatToolAllowed(createChatPolicy(execution.captured.policy), 'ask_question', {}, { currentPolicy: target.policy, approvalGranted: true });
  return openQuestions(repository, target.chat.id, execution.executionId);
}

/** The questions a waiting turn has open, as the Lead reads them. */
export function openQuestions(repository, chatId, executionId, budget = CHAT_READ_MAX_BYTES) {
  return repository.listRequests(chatId).flatMap(row => {
    if (row.kind !== 'question' || row.executionId !== executionId || row.expiresAt <= Date.now() ||
        row.presentation.sourceTool !== 'ask_question') return [];
    const parsed = validateAskQuestionArgs(row.presentation.question);
    if (!parsed.ok) return [];
    const ref = { request_id: row.requestId, execution_id: row.executionId,
      ...(row.relayToLead ? { awaiting_human: true } : {}) };
    // Never truncate option labels or IDs into a different decision.
    const size = Buffer.byteLength(JSON.stringify(parsed.args));
    if (size > budget) return [{ ...ref, human_only: 'Question exceeds the read budget. Use ask_user.' }];
    budget -= size;
    return [{ ...ref, ...parsed.args }];
  });
}

export function answerEntries(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) fail('Answer every question exactly once');
  return questions.map(question => {
    const entry = answers.find(item => item?.question_id === question.id);
    if (!entry || Object.keys(entry).some(key => !['question_id', 'selected_ids', 'other_text'].includes(key))) {
      fail('Use the question IDs and choices from chat_read');
    }
    if (entry.other_text !== undefined) {
      if (entry.selected_ids !== undefined || typeof entry.other_text !== 'string' || !entry.other_text.trim()) {
        fail('Supply other_text instead of selected_ids for a custom answer');
      }
      return { questionId: question.id, selectedIds: [ASK_QUESTION_OTHER_ID], otherText: entry.other_text.trim() };
    }
    const ids = entry.selected_ids;
    if (!Array.isArray(ids) || !ids.length || (!question.allow_multiple && ids.length !== 1) ||
        new Set(ids).size !== ids.length || ids.some(id => !question.options.some(option => option.id === id))) {
      fail('Select distinct listed option IDs, one unless allow_multiple is true');
    }
    return { questionId: question.id, selectedIds: ids, otherText: null };
  });
}

// No await between live checks and commit. Both human and Lead answers race
// for the same immutable request receipt; neither starts a new child turn.
export function handleWatchedQuestion(repository, requests, caller, args, pending, toolCallId) {
  const row = pending.find(item => item.request_id === args.request_id && item.execution_id === args.execution_id);
  if (!row || !requests.hasLiveWaiter(row.request_id)) {
    throw new ChatContractError('request_expired', 'No matching live assignment question. Refresh with chat_read.');
  }
  if (args.action === 'ask_user') {
    if (args.answers !== undefined || args.basis !== undefined) fail('Do not supply an answer when asking the person');
    repository.relayQuestion(row.request_id, caller.chatId);
  } else {
    if (row.awaiting_human) fail('Already referred to the person. Wait for their decision.');
    if (row.human_only) fail(row.human_only);
    if (args.action !== 'answer' || !toolCallId || typeof args.basis !== 'string' || !args.basis.trim() || args.basis.length > 1000) {
      fail('Cite the established basis for an answer or use ask_user');
    }
    const answer = { status: 'answered', answers: answerEntries(row.questions, args.answers),
      answeredBy: { actor: 'agent', role: 'lead', chatId: caller.chatId, executionId: caller.executionId },
      basis: args.basis.trim(), notice: 'Lead guidance, not a human response or authorization.' };
    repository.respondToRequest(row.request_id, {
      answerCommandId: 'lead-' + hashChatPayload([caller.executionId, toolCallId, row.request_id]), answer,
    });
  }
  requests.refresh(row.request_id);
  return { chat_id: args.chat_id, request_id: row.request_id, status: args.action === 'ask_user' ? 'awaiting_human' : 'answered' };
}

/** Put current questions, not stale bodies saved in queued wakeups, in turn context. */
export async function injectLeadQuestions(runtime, input, prepared) {
  if (!runtime.chatTools || !prepared.tools.some(tool => tool.function.name === 'chat_answer')) return;
  const rows = runtime.repository.getDatabase().prepare(`SELECT DISTINCT q.chat_id FROM chat_requests q
    JOIN chat_watches w ON q.chat_id=w.target_chat_id WHERE w.lead_chat_id=? AND w.state='active'
    AND q.state='pending' AND json_extract(q.payload_json,'$.presentation.sourceTool')='ask_question'
    AND json_extract(q.payload_json,'$.relayToLead') IS NULL LIMIT 32`).all(input.command.chatId);
  const elsewhere = runtime.leadSharing?.contextFor(input.command.chatId);
  if (!rows.length && !elsewhere) return;
  const { caller } = await runtime.context.executionCaller(input.execution.executionId);
  const pending = [];
  let remaining = 16000;
  for (const { chat_id } of rows) {
    try {
      const read = await runtime.chatTools.execute('chat_read', { chat_id, view: 'activity' },
        { caller, signal: input.signal, watchedOnly: true });
      for (const item of read.pending_questions ?? []) {
        if (item.awaiting_human) continue;
        const line = JSON.stringify({ chat_id, ...item });
        if (line.length <= remaining) { pending.push(line); remaining -= line.length; }
        else pending.push(JSON.stringify({ chat_id, request_id: item.request_id, detail: 'Use chat_read' }));
      }
    } catch { input.signal?.throwIfAborted(); } // A revoked or moved assignment stays human-only.
  }
  for (const line of elsewhere?.questions ?? []) if (line.length <= remaining) { pending.push(line); remaining -= line.length; }
  const key = prepared.cliTurnContext !== undefined ? 'cliTurnContext' : 'turnContext';
  if (elsewhere) prepared[key] = [prepared[key], `Connected computers for chat_create's computer option. ${elsewhere.computers}`].filter(Boolean).join('\n\n');
  if (pending.length) prepared[key] = [prepared[key], 'Pending assignment questions. Use chat_answer only for established answers; otherwise use its ask_user action. Never grant approval.',
    wrapUntrusted(pending.join('\n'), { source: 'watched-questions' })].filter(Boolean).join('\n\n');
}
