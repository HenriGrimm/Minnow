import { ChatContractError, CHAT_EXECUTION_STATES, validateChatId } from './contracts.js';
import { assertExecutionCaller, assertCallerCanTarget } from './caller.js';
import { assertChatToolAllowed } from './policy.js';
import { listAgentCapabilities } from './capabilities.js';
import { createChatPreparationAdapters } from './preparation.js';
import { getAgentConversationsFeature } from './feature.js';
import { AGENT_CHAT_TOOL_IDS } from './tool-catalog.js';
import { createChatTaskRepository } from './task-repository.js';
import { createChatToolReads } from './tool-reads.js';
import { readWatchedImage } from './lead-image-read.js';
import { handleWatchedQuestion, watchedQuestions } from './lead-questions.js';
import { CHAT_WAIT_TIMEOUT_MS } from '../tools/chat-catalog.js';
import { pauseChatWait } from './chat-wait.js';
import { ordinaryChatConsentHash, ORDINARY_CONSENT_MS } from './ordinary-consent.js';
import { hashChatPayload } from './repository.js';

const terminal = new Set(['completed', 'failed', 'stopped', 'recovery_required']);
const recoveryTools = new Set(['chat_list', 'chat_read', 'chat_wait', 'chat_stop']);
const fullPeerRead = (caller, source) => caller.policy.permissionLevel === 'full' && source.policy.permissionLevel === 'full';
const argumentNames = {
  agent_capabilities: ['search', 'cursor', 'limit'],
  chat_list: ['query', 'status', 'include_subagents', 'cursor', 'limit'],
  chat_create: ['title', 'message', 'provider_id', 'model_id', 'reasoning_effort', 'workspace_id', 'enable_worktree', 'report_back', 'client_request_id'],
  chat_read: ['chat_id', 'view', 'after_sequence', 'limit', 'image_sequence', 'image_index'],
  chat_answer: ['chat_id', 'execution_id', 'request_id', 'action', 'answers', 'basis'],
  chat_send: ['chat_id', 'message', 'mode', 'client_request_id', 'execution_id'],
  chat_wait: ['chat_id', 'execution_id', 'command_id', 'timeout_ms'],
  chat_retry_worktree: ['chat_id', 'intent_id'],
  chat_stop: ['chat_id', 'execution_id', 'scope', 'client_request_id'],
};
function worktreeFailure(error) {
  // Installer/Git output can contain credentials. Expose the stage and exit
  // status, not the raw diagnostic (which remains in the owning chat).
  if (error.startsWith('Worktree kept. Setup failed:')) {
    const exit = /\bexit (\d{1,10})\b/.exec(error)?.[1];
    return `Dependency setup failed${exit ? ` (exit ${exit})` : ''}. Fix dependencies and retry.`;
  }
  if (error.startsWith('Worktree kept. Local environment setup failed:')) {
    if (error.includes('Git timed out inspecting local environment files.')) return 'Git timed out checking the local environment. Retry setup when disk activity settles.';
    return 'Local environment preparation failed. Fix the environment files or permissions and retry.';
  }
  if (error.startsWith('The selected checkout or branch changed.')) return 'The source checkout or branch changed. Restore the original checkout before retrying.';
  if (error.startsWith('An unconfirmed worktree allocation exists.')) return 'A worktree exists but could not be verified. Inspect it in Source Control before retrying.';
  if (error.startsWith('The prepared worktree was replaced or its branch changed.')) return 'The prepared worktree was replaced or changed branches. Inspect it in Source Control.';
  return 'Worktree setup failed. See the setup notice in the assigned chat for details.';
}
function worktreeStatus(chat) {
  const setup = chat.workspacePreparation;
  return setup?.intent?.id ? { worktree_setup: { status: setup.status, intent_id: setup.intent.id,
    ...(setup.status === 'failed' ? { error: worktreeFailure(setup.error ?? '') } :
      setup.status === 'cancelled' ? { error: 'Worktree setup was stopped.' } : {}) } } : {};
}
const link = id => `#/app/code/chat?chatId=${encodeURIComponent(id)}`;
const fail = message => { throw new ChatContractError('invalid_request', message); };
function fields(args, allowed) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
      Reflect.ownKeys(args).some(key => typeof key !== 'string' || !allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(args, key), 'value'))) fail('Unsupported conversation tool input');
}
function id(value) { const result = validateChatId(value); if (!result.ok) fail(result.error.message); return result.value; }
function integer(field, value, fallback, minimum, maximum) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) fail(`${field} must be an integer from ${minimum} to ${maximum}`);
  return result;
}
function text(value, maximum, optional = false) {
  if (optional && value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\u0000\u0008\u000b\u000c\u007f]/.test(value)) fail('A bounded conversation string is required');
  return value;
}

/** Every entry point takes branded runtime authority, never model-supplied authorship. */
export function createChatTools({ repository, context, service, requests, validateCaller, capabilitiesContext,
  beforeWait, coordinationLimits, sharing, feature = getAgentConversationsFeature, now = Date.now } = {}) {
  if (!repository || !context || !service || typeof validateCaller !== 'function') throw new TypeError('Chat tools require a canonical runtime and live caller validator');
  const reads = createChatToolReads(repository);
  function active(caller, signal) {
    signal?.throwIfAborted(); assertExecutionCaller(caller);
    if (validateCaller(caller) !== true) throw new ChatContractError('caller_not_active', 'The sending execution no longer owns this conversation');
  }
  async function targetFor(caller, source, chatId, operation = 'read', allowReport = false) {
    const target = await context.resolveTarget(id(chatId), { project: source.project });
    if (operation === 'list') {
      const sibling = await service.siblingAuthority?.(caller, source, target);
      if (sibling) {
        ordinaryChatConsentHash(repository, caller, { operation: 'send', sibling });
        return { ...target, sibling: true };
      }
      operation = 'read';
    }
    // A chat this workspace Lead started: the watch is its standing grant.
    const lead = service.leadAuthority?.(caller, source, target);
    if (lead) {
      assertCallerCanTarget(lead.caller, lead.coordinationTarget ?? { chatId, scope: target.scope, policy: target.policy }, {
        operation, currentPolicy: source.currentPolicy, registry: target.registry,
      });
      return target;
    }
    // A creation receipt can authorize chat coordination without granting
    // general access to the isolated checkout.
    if (allowReport && operation === 'read' && service.ordinaryAssignment?.(caller, source, target, operation)) return target;
    const report = allowReport && operation === 'read' && !target.chat.agentConversation && service.ordinaryReport(caller, target);
    const authorized = report ? source : target;
    assertCallerCanTarget(caller, { chatId, scope: authorized.scope, policy: authorized.policy }, {
      operation, currentPolicy: source.currentPolicy, registry: authorized.registry,
    });
    return target;
  }

  /** chat_send to a chat that runs with broader permissions is always refused; chat_list says so up front. */
  function broaderThanCaller(caller, source, chatId, target) {
    if (chatId === caller.chatId) return false;
    try {
      assertCallerCanTarget(caller, { chatId, scope: target.scope, policy: target.policy }, {
        operation: 'send', currentPolicy: source.currentPolicy, registry: target.registry,
      });
      return false;
    } catch (error) {
      return error?.reason === 'broader_target_denied';
    }
  }
  const tools = {
    async execute(name, args = {}, { caller, toolCallId, signal, waitSteer, approvalGranted = false, watchedOnly = false, requestOrdinaryConfirmation, settleOrdinaryCreation } = {}) {
      if (!AGENT_CHAT_TOOL_IDS.includes(name) && name !== 'chat_answer') fail('Unknown conversation tool');
      active(caller, signal);
      const state = feature();
      if (!state.creationEnabled && !(state.recoveryEnabled && recoveryTools.has(name))) throw new ChatContractError('capability_disabled', 'Conversation coordination is not enabled');
      const source = await context.resolveTarget(caller.chatId);
      active(caller, signal);
      const leadAssignment = source.chat.lead && (name === 'chat_create' || name === 'chat_send');
      fields(args, leadAssignment ? [...argumentNames[name], 'requires_edits', ...(name === 'chat_create' ? ['computer'] : [])] : argumentNames[name]);
      if (leadAssignment) {
        if (typeof args.requires_edits !== 'boolean') fail('Set requires_edits to true for any edits, false for checks or merges without edits');
        if (args.enable_worktree !== undefined || args.workspace_id !== undefined) fail('The Lead chooses requires_edits, not a checkout');
        if (args.message === undefined) fail('Include the assignment brief in message');
      }
      if (['chat_read', 'chat_send', 'chat_wait', 'chat_stop', 'chat_retry_worktree'].includes(name) &&
          !repository.getExecution(caller.executionId) && id(args.chat_id) !== caller.chatId && !repository.getRelation(args.chat_id)) {
        throw new ChatContractError('capability_unavailable', 'This host cannot collect explicit confirmation for ordinary chat actions');
      }
      assertChatToolAllowed(caller.policy, name, args, { currentPolicy: source.policy,
        approvalGranted: approvalGranted || name === 'chat_create' && typeof requestOrdinaryConfirmation === 'function' });
      const confirm = async (action, preview, title) => {
        active(caller, signal);
        if (typeof requestOrdinaryConfirmation !== 'function' || !toolCallId) {
          throw new ChatContractError('capability_unavailable', 'This host cannot collect explicit confirmation for ordinary chat actions');
        }
        const digest = ordinaryChatConsentHash(repository, caller, action);
        const requestId = await requestOrdinaryConfirmation({
          toolCallId: 'ordinary-' + hashChatPayload([toolCallId, digest]), kind: 'approval', title,
          expiresInMs: ORDINARY_CONSENT_MS, presentation: {
            ordinaryChatConsent: digest, toolName: name, arguments: preview,
          },
        });
        active(caller, signal);
        return { requestId, toolCallId, signal };
      };
      const confirmTarget = async (operation, input, title) => {
        const description = await service.describeOrdinaryAction(caller, operation, input);
        if (!description) return undefined;
        return confirm(description.action, description.preview, description.preview.mode === 'steer' ? 'Steer another chat?' : title);
      };
      const steer = source.chat.lead && name === 'chat_wait' ? waitSteer : undefined;
      if (['chat_read', 'chat_send', 'chat_wait', 'chat_stop', 'chat_answer'].includes(name) && sharing?.owns(source, args.chat_id)) {
        if (name === 'chat_wait') integer('timeout_ms', args.timeout_ms, CHAT_WAIT_TIMEOUT_MS.default, CHAT_WAIT_TIMEOUT_MS.minimum, CHAT_WAIT_TIMEOUT_MS.maximum);
        return sharing.execute(name, args, { caller, source, toolCallId, signal, steer, confirm, active });
      }
      if (name === 'chat_create') {
        if ((args.provider_id === undefined) !== (args.model_id === undefined)) fail('Specify both provider_id and model_id');
        if (args.report_back !== undefined && typeof args.report_back !== 'boolean') fail('report_back must be boolean');
        if (args.computer !== undefined) {
          text(args.title, 240); text(args.message, 24_000); text(args.computer, 120);
          if (args.report_back !== undefined) fail('A chat on another computer always reports back');
          if (!sharing) throw new ChatContractError('capability_unavailable', 'No other computer is connected');
          return sharing.create(args, { caller, source, toolCallId, signal, confirm, active });
        }
        const enableWorktree = leadAssignment ? args.requires_edits : args.enable_worktree;
        const input = { name: text(args.title, 240).trim(), clientRequestId: text(args.client_request_id ?? toolCallId, 256),
          reportBack: args.report_back === true,
          ...(enableWorktree !== undefined ? { enableWorktree } : {}),
          ...(args.message !== undefined ? { message: text(args.message, 24_000) } : {}),
          ...(args.workspace_id !== undefined ? { workspaceId: id(args.workspace_id) } : {}),
          ...(args.provider_id !== undefined ? { selection: { providerId: text(args.provider_id, 256), modelId: text(args.model_id, 512) } } : {}),
          ...(args.reasoning_effort !== undefined ? { reasoningEffort: text(args.reasoning_effort, 32) } : {}),
        };
        return service.createOrdinary(caller, input, { signal, settleReceipt: settleOrdinaryCreation,
          confirm: typeof requestOrdinaryConfirmation === 'function' ? (action, preview) => confirm(action, preview, 'Create a new chat?') : undefined });
      }
      if (name === 'agent_capabilities') {
        fields(args, ['search', 'cursor', 'limit']);
        const extra = capabilitiesContext ? await capabilitiesContext(caller, source, signal) : {
          inherited: repository.getExecution(caller.executionId)?.captured?.modelSelection ?? source.profile?.snapshot?.modelSelection ??
            { providerId: source.chat.providerId, modelId: source.chat.modelId },
          types: await createChatPreparationAdapters().loadSubAgentTypes(),
        };
        active(caller, signal);
        return { ...await listAgentCapabilities(args, { ...extra, signal, workspacePath: source.scope.canonicalKey }),
          ...(coordinationLimits ? { coordination_limits: coordinationLimits() } : {}) };
      }
      if (name === 'chat_list') {
        fields(args, ['query', 'status', 'include_subagents', 'cursor', 'limit']);
        const query = args.query === undefined ? '' : text(args.query, 200).trim().toLowerCase();
        if (args.status !== undefined && !['idle', ...CHAT_EXECUTION_STATES].includes(args.status)) fail('Unknown conversation status');
        if (args.include_subagents !== undefined && typeof args.include_subagents !== 'boolean') fail('include_subagents must be a boolean');
        const include = args.include_subagents === true, limit = integer('limit', args.limit, 20, 1, 100);
        let position = 0;
        if (args.cursor !== undefined) {
          if (typeof args.cursor !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(args.cursor)) fail('Invalid conversation cursor');
          let cursor;
          try { cursor = JSON.parse(Buffer.from(args.cursor, 'base64url').toString('utf8')); } catch { fail('Invalid conversation cursor'); }
          if (cursor?.version !== 1 || cursor.projectId !== source.scope.projectId || cursor.query !== query ||
              cursor.status !== (args.status ?? null) || cursor.include !== include) fail('Conversation cursor does not match this query');
          position = integer('cursor.position', cursor.position, 0, 0, Number.MAX_SAFE_INTEGER);
        }
        const workspaceKeys = [...new Set(source.registry.entries
          .filter(row => row.projectId === source.scope.projectId && !row.revoked)
          .flatMap(row => row.aliases))];
        const candidates = reads.candidates(position, 201, include, workspaceKeys, source.chat.startedByLead, source.scope.projectId), chats = [];
        let visited = 0;
        for (const row of candidates.slice(0, 200)) {
          active(caller, signal); position = row.position; visited++;
          let target;
          try { target = await targetFor(caller, source, row.id, 'list'); }
          catch (error) { if (['workspace_denied', 'cross_project_denied', 'chat_not_found', 'policy_denied'].includes(error.code)) continue; throw error; }
          const activity = reads.activity(row.id), status = activity.execution?.status ?? 'idle';
          if ((query && !`${target.chat.name} ${row.id}`.toLowerCase().includes(query)) || (args.status && args.status !== status)) continue;
          const summary = { chat_id: row.id, title: String(target.chat.name ?? '').slice(0, 240), status };
          chats.push(target.sibling ? { ...summary, sibling: true, can_message: true } : { ...summary,
            mode: target.policy.modeId, workspace_id: target.scope.workspaceId, model: { providerId: target.chat.providerId, modelId: target.chat.modelId },
            ...(target.chat.agentConversation ? { relationship: target.chat.agentConversation } : {}),
            ...(broaderThanCaller(caller, source, row.id, target) ? { can_message: false } : {}),
            execution_id: activity.execution?.executionId ?? null, pending_request_count: activity.pendingRequestCount,
            link: link(row.id) });
          if (chats.length === limit) break;
        }
        const hasMore = visited < candidates.length;
        const cursor = { version: 1, projectId: source.scope.projectId, query, status: args.status ?? null, include, position };
        if (args.cursor === undefined && sharing) chats.push(...sharing.listFor(source, { query, status: args.status }));
        return { chats, next_cursor: hasMore ? Buffer.from(JSON.stringify(cursor)).toString('base64url') : null, partial_scan: visited === 200 && hasMore };
      }
      if (name === 'chat_retry_worktree') {
        const chatId = id(args.chat_id);
        const receipt = await service.retryAssignedWorktree(caller, { chatId, expectedIntentId: id(args.intent_id) }, signal);
        return { ...receipt, ...worktreeStatus(repository.getChat(chatId)) };
      }
      if (name === 'chat_answer') {
        const target = await targetFor(caller, source, args.chat_id, 'respond');
        const live = await context.resolveTarget(caller.chatId);
        active(caller, signal);
        const grant = service.leadAuthority?.(caller, live, target);
        if (!grant || !requests || !live.chat.lead || live.checkoutIdentity !== source.checkoutIdentity) {
          throw new ChatContractError('policy_denied', 'Only the owning workspace Lead can answer an assignment');
        }
        assertCallerCanTarget(grant.caller, grant.coordinationTarget ?? target, {
          operation: 'send', currentPolicy: live.currentPolicy, registry: target.registry,
        });
        for (const tool of ['chat_read', 'chat_send', 'ask_question', 'chat_answer']) {
          assertChatToolAllowed(caller.policy, tool, args, { currentPolicy: live.policy, approvalGranted });
        }
        return handleWatchedQuestion(repository, requests, caller, args,
          watchedQuestions(repository, caller, live, target, grant), toolCallId);
      }
      if (name === 'chat_read') {
        if (args.image_index !== undefined && args.image_sequence === undefined) fail('Specify image_sequence');
        const view = args.view ?? 'messages'; if (!['messages', 'activity'].includes(view)) fail('Choose messages or activity');
        const after = integer('after_sequence', args.after_sequence, -1, -1, Number.MAX_SAFE_INTEGER), limit = integer('limit', args.limit, 20, 1, 100);
        let target = await targetFor(caller, source, args.chat_id, 'read', true); active(caller, signal);
        if (watchedOnly && !service.leadAuthority?.(caller, source, target)) throw new ChatContractError('policy_denied', 'Watch ended');
        if (args.image_sequence !== undefined) {
          if (view !== 'messages' || args.after_sequence !== undefined || args.limit !== undefined) fail('Read a single image without paging');
          const sequence = integer('image_sequence', args.image_sequence, -1, 0, Number.MAX_SAFE_INTEGER);
          const index = integer('image_index', args.image_index, 0, 0, 15);
          const grant = service.leadAuthority?.(caller, source, target);
          if (!grant) throw new ChatContractError('policy_denied', 'Only the Lead can inspect a watched screenshot');
          const attachment = await readWatchedImage(repository, target, grant.watch, sequence, index);
          const live = await context.resolveTarget(caller.chatId);
          assertChatToolAllowed(caller.policy, name, args, { currentPolicy: live.policy, approvalGranted });
          const current = await targetFor(caller, live, target.chat.id);
          active(caller, signal);
          const renewed = service.leadAuthority?.(caller, live, current);
          if (!renewed || renewed.watch.createdAt !== grant.watch.createdAt || current.checkoutIdentity !== target.checkoutIdentity)
            throw new ChatContractError('policy_denied', 'The watched checkout changed');
          return { chat_id: target.chat.id, image_sequence: sequence, image_index: index, attachments: [attachment] };
        }
        if (!target.chat.agentConversation && target.chat.id !== caller.chatId && !service.leadAuthority?.(caller, source, target)) {
          const assignment = service.ordinaryAssignment?.(caller, source, target, 'read');
          const commandId = assignment ? null : service.ordinaryReport(caller, target);
          if (commandId) {
            const record = repository.getCommand(commandId);
            const executionId = record?.executionId;
            return { chat_id: target.chat.id, link: link(target.chat.id), command_id: commandId, state: record?.state, ...worktreeStatus(target.chat),
              ...(executionId ? { execution_id: executionId, ...reads.activity(target.chat.id, executionId),
                ...(view === 'messages' && terminal.has(reads.execution(target.chat.id, executionId)?.status)
                  ? { assistant_final: reads.finalText(executionId) } : {}) } : {}) };
          }
          if (fullPeerRead(caller, source)) {
            ordinaryChatConsentHash(repository, caller, null); // Still a human-started turn.
          } else {
            const input = { chatId: target.chat.id, view, after, limit, requestKey: toolCallId ?? '' };
            const proof = await confirmTarget('read', input, 'Read another chat?');
            target = await targetFor(caller, source, args.chat_id);
            active(caller, signal);
            service.verifyOrdinaryAction(caller, 'read', input, target, proof);
          }
        }
        const activity = reads.activity(target.chat.id);
        const grant = service.leadAuthority?.(caller, source, target);
        const pending = grant && activity.pendingRequestCount ? watchedQuestions(repository, caller, source, target, grant) : [];
        return { chat_id: target.chat.id, title: String(target.chat.name ?? '').slice(0, 240), link: link(target.chat.id), ...activity,
          ...(pending.length ? { pending_questions: pending } : grant && activity.pendingRequestCount
            ? { human_only: 'No routable assignment question. Do not answer, relay or repeat these requests.' } : {}),
          ...worktreeStatus(target.chat),
          ...(view === 'messages' ? reads.messages(target.chat.id, after, limit, service.leadAuthority?.(caller, source, target)
            ? { leadId: caller.chatId, root: target.chat.worktreeRoot || target.chat.workspacePath } : undefined) : {}) };
      }
      if (name === 'chat_send') {
        const chatId = id(args.chat_id), message = text(args.message, 120000), mode = args.mode ?? 'auto';
        if (!['auto', 'queue', 'steer'].includes(mode)) fail('Choose auto, queue or steer');
        const key = text(args.client_request_id ?? toolCallId, 256); active(caller, signal);
        const input = { chatId, message, mode, clientRequestId: key,
          ...(leadAssignment ? { requiresEdits: args.requires_edits } : {}),
          ...(args.execution_id !== undefined ? { executionId: id(args.execution_id) } : {}) };
        try {
          const prior = await service.replayAgentAction(caller, 'send', input);
          if (prior) return prior;
          const proof = await confirmTarget('send', input, mode === 'steer' ? 'Steer another chat?' : 'Send a message to another chat?');
          return await service.send(caller, input, proof ?? { signal });
        }
        catch (error) {
          if (error.reason === 'broader_target_denied' && repository.getRelation(caller.chatId)?.parentChatId === chatId) {
            const run = repository.getExecution(caller.executionId);
            const sub = run?.runId && createChatTaskRepository({ repository }).getSubscription(run.runId);
            if (sub?.recipientChatId === chatId && ['active', 'inline_hold'].includes(sub.state) &&
                sub.cancellationEpoch === repository.getCancellationEpoch(chatId) && !repository.getChat(chatId).subAgentAutoResumeBlocked) {
              error.message += '. Finish with your findings in this task. Completion delivers the result to your delegator.';
            }
          }
          throw error;
        }
      }
      if (name === 'chat_stop') {
        fields(args, ['chat_id', 'execution_id', 'scope', 'client_request_id']);
        const chatId = id(args.chat_id), scope = args.scope ?? 'turn';
        if (!['turn', 'tree'].includes(scope)) fail('Choose turn or tree');
        if (chatId === caller.chatId && scope === 'tree') throw new ChatContractError('policy_denied', 'Use turn scope to stop the current execution; its tree must be stopped from another conversation or human control');
        const key = text(args.client_request_id ?? toolCallId, 256); active(caller, signal);
        const input = { chatId, scope, clientRequestId: key, ...(args.execution_id !== undefined ? { executionId: id(args.execution_id) } : {}) };
        const prior = await service.replayAgentAction(caller, 'stop', input);
        if (prior) return prior;
        const proof = await confirmTarget('stop', input, 'Stop another chat?');
        return service.stop(caller, input, proof ?? { signal });
      }
      fields(args, ['chat_id', 'execution_id', 'command_id', 'timeout_ms']);
      if (args.command_id !== undefined && args.execution_id !== undefined) fail('Choose a command_id or an execution_id, not both');
      const chatId = id(args.chat_id);
      const timeoutMs = integer('timeout_ms', args.timeout_ms, CHAT_WAIT_TIMEOUT_MS.default, CHAT_WAIT_TIMEOUT_MS.minimum, CHAT_WAIT_TIMEOUT_MS.maximum);
      let target = await targetFor(caller, source, chatId, 'read', true); active(caller, signal);
      const requestedId = args.execution_id === undefined ? undefined : id(args.execution_id);
      let selected = reads.execution(chatId, requestedId);
      let readProof, readInput, reportCommandId, deadline;
      const assignment = service.ordinaryAssignment?.(caller, source, target, 'read');
      if (args.command_id !== undefined && !assignment) fail('command_id requires a chat assigned to this Full access manager');
      let bypassReadApproval = false;
      const leadRead = Boolean(service.leadAuthority?.(caller, source, target));
      if (!target.chat.agentConversation && target.chat.id !== caller.chatId && !leadRead) {
        reportCommandId = assignment
          ? args.command_id !== undefined ? id(args.command_id) : !requestedId && !selected ? assignment.commandId : undefined
          : service.ordinaryReport(caller, target);
        if (reportCommandId) {
          deadline = now() + timeoutMs;
          for (;;) {
            const record = repository.getCommand(reportCommandId);
            if (record?.chatId !== chatId) throw new ChatContractError('command_not_found', 'This command does not belong to the selected chat');
            if (record.executionId) {
              if (requestedId && record.executionId !== requestedId) fail('Choose the execution covered by this confirmation');
              selected = reads.execution(chatId, record.executionId);
              break;
            }
            if (['failed', 'cancelled', 'settled'].includes(record.state)) {
              return { chat_id: chatId, command_id: reportCommandId, state: record.state, link: link(chatId), ...worktreeStatus(target.chat) };
            }
            if (steer?.aborted) {
              active(caller, signal);
              return { chat_id: chatId, command_id: reportCommandId, state: 'interrupted', reason: 'steer', status: record.state, link: link(chatId) };
            }
            if (now() >= deadline) return { chat_id: chatId, command_id: reportCommandId, state: 'timed_out', status: record.state, link: link(chatId), ...worktreeStatus(target.chat) };
            await pauseChatWait(Math.min(250, Math.max(1, deadline - now())), signal, steer);
            const currentSource = await context.resolveTarget(caller.chatId);
            assertChatToolAllowed(caller.policy, name, args, { currentPolicy: currentSource.policy, approvalGranted });
            target = await targetFor(caller, currentSource, chatId, 'read', true);
            if (assignment ? !service.ordinaryAssignment(caller, currentSource, target, 'read') : service.ordinaryReport(caller, target) !== reportCommandId) {
              throw new ChatContractError('policy_denied', 'Reporting is no longer authorized');
            }
          }
        } else if (selected && (requestedId || !terminal.has(selected.status))) {
          readInput = { chatId, executionId: selected.executionId, timeoutMs, requestKey: toolCallId ?? '' };
          bypassReadApproval = fullPeerRead(caller, source);
          if (bypassReadApproval) ordinaryChatConsentHash(repository, caller, null);
          else readProof = await confirmTarget('read', readInput, 'Wait for another chat’s result?');
        }
      }
      if (args.execution_id !== undefined && !selected) throw new ChatContractError('request_not_found', 'This execution does not belong to the selected conversation');
      if (!selected || (!assignment && !reportCommandId && !leadRead && args.execution_id === undefined && terminal.has(selected.status))) return {
        chat_id: chatId, state: 'no_active_execution', execution_id: null, link: link(chatId), ...worktreeStatus(target.chat) };
      if (selected.executionId === caller.executionId) throw new ChatContractError('wait_cycle', 'An execution cannot wait on itself');
      const release = await beforeWait?.({ caller, chatId, executionId: selected.executionId, signal });
      deadline ??= now() + timeoutMs;
      try {
        for (;;) {
          active(caller, signal);
          const currentSource = await context.resolveTarget(caller.chatId);
          assertChatToolAllowed(caller.policy, name, args, { currentPolicy: currentSource.policy, approvalGranted });
          const currentTarget = await targetFor(caller, currentSource, chatId, 'read', Boolean(assignment || reportCommandId));
          if (assignment && !service.ordinaryAssignment(caller, currentSource, currentTarget, 'read')) {
            throw new ChatContractError('policy_denied', 'Assignment is no longer authorized');
          }
          active(caller, signal);
          if (leadRead && !service.leadAuthority?.(caller, currentSource, currentTarget)) {
            throw new ChatContractError('policy_denied', 'This chat is no longer one the Lead started');
          }
          if (bypassReadApproval && !fullPeerRead(caller, currentSource)) {
            throw new ChatContractError('policy_denied', 'Full access was revoked while waiting for this chat');
          }
          if (readInput && !bypassReadApproval) service.verifyOrdinaryAction(caller, 'read', readInput, currentTarget, readProof);
          if (!assignment && reportCommandId && service.ordinaryReport(caller, currentTarget) !== reportCommandId) {
            throw new ChatContractError('policy_denied', 'Reporting is no longer authorized');
          }
          const activity = reads.activity(chatId, selected.executionId), current = activity.execution;
          if (!current) return { chat_id: chatId, execution_id: selected.executionId, state: 'unavailable', link: link(chatId) };
          if (terminal.has(current.status)) return { chat_id: chatId, execution_id: selected.executionId, state: 'terminal', status: current.status,
            command_id: current.commandId, assistant_final: reads.finalText(current.executionId), link: link(chatId), ...worktreeStatus(currentTarget.chat) };
          if (activity.requests.length || ['waiting_for_input', 'waiting_for_approval', 'waiting_for_host', 'recovery_required'].includes(current.status)) return {
            chat_id: chatId, execution_id: selected.executionId, state: current.status === 'waiting_for_host' ? 'waiting_for_capability' : 'blocked',
            status: current.status, requests: activity.requests, link: link(chatId) };
          if (steer?.aborted) return { chat_id: chatId, execution_id: selected.executionId, state: 'interrupted', reason: 'steer', status: current.status, link: link(chatId) };
          if (now() >= deadline) return { chat_id: chatId, execution_id: selected.executionId, state: 'timed_out', status: current.status, link: link(chatId) };
          await pauseChatWait(Math.min(250, Math.max(1, deadline - now())), signal, steer);
        }
      } finally { await release?.(); }
    },
  };
  return tools;
}

export function installChatTools(runtime, options = {}) {
  const tools = createChatTools({ repository: runtime.repository, context: runtime.context, service: runtime.service, requests: runtime.requests,
    validateCaller: runtime.isExecutionCallerActive,
    beforeWait: input => runtime.beginChatWait?.(input),
    coordinationLimits: () => runtime.causality?.limits, sharing: runtime.leadSharing,
    capabilitiesContext: async (caller, source) => ({
      inherited: await runtime.getSourceModelSelection?.(caller, source) ??
        runtime.repository.getExecution(caller.executionId)?.captured?.modelSelection ?? source.profile?.snapshot?.modelSelection ??
        { providerId: source.chat.providerId, modelId: source.chat.modelId },
      types: await createChatPreparationAdapters().loadSubAgentTypes(),
    }), ...options });
  const names = runtime.requests ? [...AGENT_CHAT_TOOL_IDS, 'chat_answer'] : AGENT_CHAT_TOOL_IDS;
  const dispose = names.map(name => runtime.setToolHandler(name, async ({ args, execution, toolContext, signal }) => {
    try {
      const { caller } = await runtime.context.executionCaller(execution.executionId);
      const result = await tools.execute(name, args, { caller, toolCallId: toolContext?.toolCallId, signal,
        waitSteer: toolContext?.waitSteer, approvalGranted: toolContext?.approvalGranted === true, requestOrdinaryConfirmation: toolContext?.requestOrdinaryConfirmation,
        settleOrdinaryCreation: toolContext?.settleOrdinaryCreation });
      if (name === 'chat_read' && result.attachments) {
        const { attachments, ...metadata } = result;
        return { content: JSON.stringify(metadata), attachments };
      }
      return { content: JSON.stringify(result) };
    } catch (error) {
      // Public admission/read failures have a known receipt boundary. Keep them
      // in the tool transcript so the model can handle a refusal or wait cycle.
      // Unknown effects and persistence failures retain the host recovery barrier.
      if (error instanceof ChatContractError && !['internal_error', 'recovery_required'].includes(error.code)) {
        return { content: `Error: ${JSON.stringify(error.toJSON())}` };
      }
      throw error;
    }
  }));
  runtime.chatTools = tools;
  return { tools, dispose() { for (const unregister of dispose) unregister(); } };
}
