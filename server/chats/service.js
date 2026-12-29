import { createHash, randomUUID } from 'node:crypto';
import { createChatRepository, hashChatPayload } from './repository.js';
import { assertCaller, assertCallerCanTarget } from './caller.js';
import { createChatPolicy, intersectChatPolicies, assertChatPolicyWithinCeiling, assertChatToolAllowed, capChatPermissionLevel, compareChatPolicies } from './policy.js';
import { ChatContractError, validateChatCommand, validateChatId, validateModelSelection, validateChatTaskResult, validateChatError, validateChatSendIntent, validateChatFluidRefs } from './contracts.js';
import { admitFluidRefs, messageWithFluid, noteFluidSent } from '../fluid/send.js';
import { captureChatTurnIntent, withChatReadScope } from './preparation.js';
import { getAgentConversationsFeature, getOrdinaryChatExecutionFeature } from './feature.js';
import { resolveAgentModelSelection } from './model-selection.js';
import { assertOrdinaryChatConsent, ordinaryChatConsentHash, isHumanTurn } from './ordinary-consent.js';
import { createOrdinaryRootAdmission, newRootBlocker } from './ordinary-create.js';
import { createChatTaskRepository } from './task-repository.js';
import { compactMessages, formatCompactionStatus, projectMessages, resolveCompactionConfig, toPersistedCompaction } from '../runner/compaction/index.js';

const ACTIVE = new Set(['running', 'waiting', 'waiting_for_model', 'loading_model', 'waiting_for_agents', 'waiting_for_input', 'waiting_for_approval']);
const PENDING = ['accepted', 'queued', 'waiting_for_host'];
const hashId = (prefix, value) => prefix + '-' + createHash('sha256').update(value).digest('hex').slice(0, 40);
const same = (a, b) => hashChatPayload(a ?? null) === hashChatPayload(b ?? null);
function failure(code, message) { throw new ChatContractError(code, message); }
/** A first message's words for the chat title: no trailing `[skill: x]` tag, no leading `/command`. */
function firstTitleText(message) {
  return String(message ?? '').replace(/\n?\[skill:\s*[a-z0-9][a-z0-9-]*\s*\]\s*$/i, '').trim()
    .replace(/^\/[a-z0-9][a-z0-9-]*(?=\s|$)/i, '').trim().replace(/\s+/g, ' ').slice(0, 40);
}
function checked(result) {
  if (!result.ok) throw new ChatContractError(result.error.code, result.error.message, result.error);
  return result.value;
}
function fields(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) failure('invalid_request', 'Expected command input');
  for (const key of Object.keys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!allowed.includes(key) || !descriptor || !Object.hasOwn(descriptor, 'value')) failure('invalid_request', 'Unsupported command input field');
  }
}
function publicError(error) {
  return error instanceof ChatContractError ? error.toJSON()
    : { code: 'internal_error', message: 'Conversation execution failed', retryable: false };
}
function inputMessageId(commandId) {
  return commandId.length <= 154 ? 'input-' + commandId
    : 'input-' + createHash('sha256').update(commandId).digest('hex');
}
function receipt(record, replayed = false) {
  const peer = record.effectiveCommand?.provenance.kind === 'peer_message';
  const steering = peer && record.effectiveCommand.kind === 'steer';
  const disposition = record.result?.disposition
    ?? (record.state === 'running' ? 'started' : record.state === 'waiting_for_host' ? 'waiting_for_host'
      : record.state === 'queued' && !steering ? 'queued' : ['settled', 'failed', 'cancelled'].includes(record.state) ? 'settled' : 'accepted');
  return {
    commandId: record.commandId, chatId: record.chatId, state: record.state, disposition,
    ...(peer && { mode: steering ? 'steer' : record.effectiveCommand.mode }),
    position: record.position, revision: record.revision, executionId: record.executionId,
    runId: record.runId, messageId: record.messageId, held: record.held,
    ...(record.captured?.siblingLeadId ? {} : { result: record.result, error: record.error }), replayed,
    link: '#/app/code/chat?chatId=' + encodeURIComponent(record.chatId),
  };
}

/**
 * Durable command admission and per-chat ownership. Hosts execute runTurn;
 * child task capacity/retry admission remains the injected subagent graph.
 * Transport adapters must create branded callers from authenticated context.
 */
export function createChatCommandService({
  repository = createChatRepository(), context, resolveModelSelection, captureProfile, captureTurnIntent = captureChatTurnIntent,
  captureWorkspacePreparation, admitWorkspacePreparation, applyWorkspaceChoice, retryWorkspacePreparation, detachMissingWorktree,
  captureNativeSelection, defaultOrdinaryModel,
  feature = getAgentConversationsFeature, ordinaryFeature = getOrdinaryChatExecutionFeature, now = Date.now, id = randomUUID,
  hasExternalOwner = () => false, getExternalOwner, stopExternalOwner, isExternalExecutionActive, cancelTree, admitChildTask, admitCausality,
  beforeTurn = () => true, onEvent, onCommand, canResumeQuestionExecution = () => false,
  leadAuthority = () => null, siblingAuthority = () => null, captureRoleIntent, beforeLeadWork, leadCreation, onError = (error) => console.error('[chats] command execution failed:', error),
  leaseMs = 30000, maxPendingCommands = 100,
} = {}) {
  if (!context || typeof context.resolveTarget !== 'function') throw new TypeError('Chat service requires a trusted context resolver');
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 30 || !Number.isSafeInteger(maxPendingCommands) || maxPendingCommands < 1) {
    throw new TypeError('Invalid chat command service limits');
  }
  const hosts = new Map(), active = new Map(), pumps = new Map(), admissions = new Map(), backgroundErrors = new Map(), controlDrains = new Map();
  const commandObservers = new Map();
  const requestedPumps = new Set();
  let disposed = false;
  function emit(event) {
    if (typeof onEvent !== 'function') return;
    try { Promise.resolve(onEvent(event)).catch(() => {}); } catch { /* Presentation cannot reject a durable command. */ }
  }
  function announce(record, type = 'command') {
    emit({ type, chatId: record.chatId, commandId: record.commandId,
      ...(record.executionId ? { executionId: record.executionId } : {}), status: record.state });
    if (typeof onCommand === 'function') {
      const observer = Promise.resolve().then(() => onCommand(record)).catch(async error => {
        backgroundErrors.set(record.chatId, error);
        try { await onError(error); } catch { /* Error reporting does not own durable admission. */ }
      });
      commandObservers.set(observer, record.chatId);
      void observer.finally(() => commandObservers.delete(observer));
    }
  }
  function requireCaller(caller) {
    assertCaller(caller);
    if (caller.actor === 'agent') {
      const execution = repository.getExecution(caller.executionId);
      if (!execution && caller.executionActive === true && isExternalExecutionActive?.(caller) === true) return caller;
      const lease = repository.getLease(caller.chatId);
      if (!execution || execution.chatId !== caller.chatId || !ACTIVE.has(execution.status) || !lease
        || lease.executionId !== caller.executionId || caller.executionActive !== true ||
        execution.captured?.cancellationEpoch !== undefined && execution.captured.cancellationEpoch !== repository.getCancellationEpoch(caller.chatId)) {
        failure('caller_not_active', 'The sending execution is no longer active');
      }
      repository.assertFence(caller.chatId, lease);
    }
    return caller;
  }
  async function authorizeWithSource(caller, chatId, operation, allowAssignment = false) {
    requireCaller(caller); checked(validateChatId(chatId));
    // Writes recheck the live source after resolving the destination, which can
    // involve slow checkout verification. Reads need the source project first.
    const readSource = caller.actor === 'agent' && operation === 'read' ? await context.resolveTarget(caller.chatId) : null;
    const target = await context.resolveTarget(chatId, readSource ? { project: readSource.project } : {});
    const source = readSource ?? (caller.actor === 'agent' ? await context.resolveTarget(caller.chatId) : null);
    // A chat the workspace Lead started: its watch is the standing grant.
    const lead = allowAssignment ? leadAuthority(caller, source, target) : null;
    if (!lead && allowAssignment && operation === 'send' && source?.chat.startedByLead) {
      const sibling = await siblingAuthority(caller, source, target);
      if (sibling) return { target, source, sibling };
    }
    if (lead) {
      assertCallerCanTarget(lead.caller, lead.coordinationTarget ?? { chatId, scope: target.scope, policy: target.policy }, {
        operation, currentPolicy: source.currentPolicy, registry: target.registry,
      });
    } else if (!allowAssignment || !ordinaryRoot.ordinaryAssignment(caller, source, target, operation)) {
      assertCallerCanTarget(caller, { chatId, scope: target.scope, policy: target.policy }, {
        operation, currentPolicy: source?.currentPolicy ?? caller.policy, registry: target.registry,
      });
    }
    return { target, source, lead };
  }
  async function authorize(caller, chatId, operation) {
    return (await authorizeWithSource(caller, chatId, operation)).target;
  }
  function enabled(caller, input) {
    if (disposed) failure('capability_unavailable', 'The conversation service is stopping');
    const state = feature();
    const continuation = state?.recoveryEnabled && caller.actor === 'human' && input?.chatId
      && repository.getChat(input.chatId).chatCommandVersion === 1;
    if (!state?.creationEnabled && !continuation && !(state?.recoveryEnabled && caller.actor === 'system' && input?.delivery)) {
      failure('capability_disabled', 'Persistent agent conversation creation is disabled');
    }
  }
  function producer(caller) {
    return hashId('producer', [caller.actor, caller.ingress, caller.executionId ?? caller.chatId, caller.scope.projectId].join(':'));
  }
  function keyFor(input) {
    const key = input.clientRequestId ?? id();
    if (typeof key !== 'string' || !key.trim() || key.length > 256 || /[\u0000-\u001f\u007f]/.test(key)) {
      failure('invalid_request', 'Invalid client request identity');
    }
    return key;
  }
  function provenance(caller, commandId, input) {
    if (caller.actor === 'agent') {
      const origin = repository.getExecution(caller.executionId);
      return { version: 1, actor: 'agent', source: 'agent_tool', kind: 'peer_message',
        sourceChatId: caller.chatId, sourceTurnId: caller.executionId, commandId,
        causalRootId: origin?.captured?.causalRootId ?? caller.executionId ?? commandId,
        ...(input.replyToCommandId ? { replyToCommandId: input.replyToCommandId } : {}) };
    }
    // Another computer proved who it is before this ran (see lead-sharing.js).
    if (caller.actor === 'system' && input.remote) {
      return { version: 1, actor: 'agent', source: 'remote_lead', kind: 'peer_message', commandId,
        sourceChatId: input.remote.chatId, sourceTurnId: input.remote.turnId, causalRootId: input.remote.causalRootId };
    }
    if (caller.actor === 'system' && input.leadUpdate) {
      return { version: 1, actor: 'system', source: 'lead_watch', kind: 'chat_update', commandId,
        deliveryId: input.leadUpdate.deliveryId, causalRootId: commandId };
    }
    if (caller.actor === 'system') {
      if (!input.delivery) failure('policy_denied', 'System input requires an explicit task delivery');
      return { version: 1, actor: 'system', source: 'task_delivery', kind: 'delegation_result',
        commandId, runId: input.delivery.runId, deliveryId: input.delivery.deliveryId,
        causalRootId: input.delivery.causalRootId ?? commandId };
    }
    const source = { renderer: 'composer', device: 'device', cli: 'cli', scheduler: 'scheduler' }[caller.ingress];
    if (!source) failure('caller_denied', 'Human commands require an authenticated user ingress');
    return { version: 1, actor: 'human', source, kind: 'human_message', commandId, causalRootId: commandId };
  }
  async function replay(caller, input, key, intent) {
    const previous = repository.findCommandReceipt(producer(caller), key);
    if (!previous) return null;
    if (previous.captured.requestIntentHash !== intent) failure('idempotency_conflict', 'Request identity was reused with different input');
    if (previous.captured.siblingLeadId) {
      const { sibling } = await authorizeWithSource(caller, previous.chatId, 'send', true);
      if (sibling?.leadChatId !== previous.captured.siblingLeadId) failure('policy_denied', 'The teammate assignment changed');
    } else await authorizeWithSource(caller, previous.chatId, 'read', true);
    return receipt(previous, true);
  }
  function serialized(chatId, work) {
    const before = admissions.get(chatId) ?? Promise.resolve();
    const promise = before.catch(() => {}).then(work);
    admissions.set(chatId, promise);
    promise.finally(() => { if (admissions.get(chatId) === promise) admissions.delete(chatId); }).catch(() => {});
    return promise;
  }
  function queued(chatId) {
    return repository.listCommands({ chatId, states: PENDING, limit: 1000 });
  }
  function schedule(chatId) { void kick(chatId).catch(() => {}); }
  function externalOwner(chatId) {
    if (typeof getExternalOwner !== 'function') return null;
    const owner = getExternalOwner(chatId);
    if (!owner) return null;
    fields(owner, ['ownerId', 'executionId', 'runId']);
    checked(validateChatId(owner.ownerId));
    if (owner.executionId) checked(validateChatId(owner.executionId));
    if (owner.runId) checked(validateChatId(owner.runId));
    return { ...owner };
  }
  function externallyOwned(chatId) { return hasExternalOwner(chatId) || Boolean(externalOwner(chatId)); }
  function disposedDelivery(record) {
    return Boolean(record.captured?.delivery && (repository.getChat(record.chatId).subAgentAutoResumeBlocked === true ||
      record.captured.delivery.cancellationEpoch !== undefined && record.captured.delivery.cancellationEpoch !== repository.getCancellationEpoch(record.chatId)));
  }
  async function selectionFor(target, caller, input, resolveCliDefaults = true) {
    // Models with only an on/off switch keep the choice as a thinking mode.
    const savedThinking = !target.profile?.snapshot?.modelSelection && ['on', 'off'].includes(target.chat.thinkingMode) ? target.chat.thinkingMode : null;
    const options = {
      ...(target.chat.reasoningEffort ? { reasoningEffort: target.chat.reasoningEffort } : savedThinking ? { thinkingMode: savedThinking } : {}),
      ...(target.chat.cliFastMode === true ? { fastMode: true } : {}),
    };
    let stored = target.profile?.snapshot?.modelSelection ?? {
      providerId: target.chat.providerId, modelId: target.chat.modelId,
      ...(Object.keys(options).length ? { options } : {}),
    };
    if (target.chat.lead || input.intent?.skill?.id === 'lead') {
      resolveCliDefaults = false;
      stored = { ...stored, options: stored.options?.fastMode ? { fastMode: true } : {} };
    }
    const resolve = async selection => typeof resolveModelSelection === 'function'
      ? await resolveModelSelection({ target, caller, input, selection, resolveCliDefaults })
      : await resolveAgentModelSelection({ parentSelection: selection, resolveCliDefaults }, { workspacePath: target.chat.worktreeRoot || target.chat.workspacePath });
    const resolved = await resolve(stored).catch(error => {
      if (!savedThinking || !stored.options?.thinkingMode || error?.code !== 'options_unsupported') throw error;
      // A switch the server cannot verify for this model must not block the send.
      const { thinkingMode: _unverified, ...rest } = stored.options;
      return resolve({ ...stored, options: rest });
    });
    return checked(validateModelSelection(resolved?.selection ?? resolved));
  }
  const ordinaryPeer = (caller, target) => caller.actor === 'agent' && target.chat.id !== caller.chatId && !target.chat.agentConversation;
  const fullOrdinaryWrite = (caller, source) => caller.policy.permissionLevel === 'full' && source?.policy.permissionLevel === 'full';
  // Only the Lead and a verified teammate get automatic in-turn delivery.
  // Read the durable execution: setup may have rebound its checkout since activation.
  function teamRoute(input, target, team, live) {
    if (!team || (input.mode ?? 'auto') !== 'auto') return null;
    const chatId = input.chatId;
    if (active.get(chatId) !== live || (input.executionId && input.executionId !== live?.execution.executionId))
      failure('steer_unsupported', 'The active turn changed. No message was sent.');
    if (!live) return null;
    const executionId = live.execution.executionId;
    const execution = repository.getExecution(executionId);
    if (!live.activated || !live.host.supportsSteer || live.controller.signal.aborted ||
        !ACTIVE.has(execution?.status) || target.chat.worktreeSetupRequired ||
        (target.chat.worktreeEnabled && !target.chat.worktreeRoot)) return { mode: 'queue' };
    repository.assertFence(chatId, live.fence);
    const { scope, checkoutIdentity, policy, cancellationEpoch } = execution.captured;
    if (execution.chatId !== chatId || execution.commandId !== live.command.commandId ||
        cancellationEpoch !== repository.getCancellationEpoch(chatId) ||
        scope?.projectId !== target.scope.projectId || scope.workspaceId !== target.scope.workspaceId ||
        scope.canonicalKey !== target.scope.canonicalKey || !checkoutIdentity || checkoutIdentity !== target.checkoutIdentity)
      failure('workspace_denied', 'The active turn no longer matches the assigned checkout');
    // The person's own turn may allow more; a message from another computer then waits for it.
    if (input.remote && !compareChatPolicies(target.policy, createChatPolicy(policy)).allowed) return { mode: 'queue' };
    assertChatPolicyWithinCeiling(createChatPolicy(policy), target.policy);
    return { mode: 'steer', executionId, epoch: live.fence.epoch };
  }
  function ordinaryAction(operation, input, target, sibling, route) {
    if (sibling && (input.mode === 'steer' || input.images || Buffer.byteLength(input.message) > 24_000))
      failure('invalid_request', 'Send a teammate a text message up to 24 KB using auto or queue');
    return { operation, input, ...(sibling && { sibling }), ...(route && { route }), target: [
      target.scope.workspaceId, target.checkoutIdentity ?? null, target.chat.name ?? '', target.chat.providerId ?? '',
      target.chat.modelId ?? '', hashChatPayload(target.policy),
    ] };
  }
  async function describeOrdinaryAction(caller, operation, input) {
    if (!['send', 'stop', 'read'].includes(operation)) failure('invalid_request', 'Unsupported chat action');
    const live = active.get(input.chatId);
    const { target, source, sibling, lead } = await authorizeWithSource(caller, input.chatId, operation, operation !== 'read');
    if (!ordinaryPeer(caller, target)) return null;
    if (operation === 'send' && Buffer.byteLength(input.message) > 24_000) failure('invalid_request', 'An ordinary chat message must be at most 24 KB');
    if (operation !== 'read' && target.chat.chatCommandVersion !== 1) failure('capability_unavailable', 'Open and use the target in Code before operating it from another chat');
    if (operation === 'stop' && (input.scope !== 'turn' || !input.executionId)
        || operation === 'send' && input.mode === 'steer' && !input.executionId) {
      failure('invalid_request', 'Choose turn scope and the exact execution ID to stop or steer');
    }
    const route = operation === 'send' && teamRoute(input, target, lead || sibling, live);
    if (lead) return null;
    const action = ordinaryAction(operation, input, target, sibling, route);
    if (operation !== 'read' && fullOrdinaryWrite(caller, source)) {
      ordinaryChatConsentHash(repository, caller, action);
      return null;
    }
    return { action, preview: {
      chat: target.chat.name, checkout: target.scope.canonicalKey, ...input,
      ...(route && { mode: route.mode, executionId: route.executionId }),
    } };
  }
  function verifyOrdinaryAction(caller, operation, input, target, proof, source, sibling, route) {
    requireCaller(caller);
    proof?.signal?.throwIfAborted();
    if (!ordinaryPeer(caller, target)) return;
    if (operation !== 'read' && target.chat.chatCommandVersion !== 1) failure('capability_unavailable', 'The target is not a managed ordinary chat');
    // The person approved this chat's creation; the Lead's own tool gate (its
    // permission level) already decided this call.
    if (!proof?.requestId && leadAuthority(caller, source, target)) return;
    const action = ordinaryAction(operation, input, target, sibling, route);
    if (operation !== 'read' && !proof?.requestId && fullOrdinaryWrite(caller, source)) {
      assertChatToolAllowed(caller.policy, 'chat_' + operation, input, { currentPolicy: source.policy });
      ordinaryChatConsentHash(repository, caller, action);
      return;
    }
    assertOrdinaryChatConsent(repository, caller, action, proof, now());
    if (sibling) assertChatToolAllowed(caller.policy, 'chat_send', input, { currentPolicy: source.policy, approvalGranted: true });
  }
  function delegatingTurnIntent(chatId, runId) {
    const assignment = createChatTaskRepository({ repository }).commandForRun(runId);
    const source = assignment?.command.provenance;
    if (source?.sourceChatId !== chatId || !source.sourceTurnId) return null;
    const parent = repository.getExecution(source.sourceTurnId);
    const turn = parent?.captured?.turnIntent;
    if (parent?.chatId !== chatId || !turn) return null;
    // Resume the delegating turn's instructions and restrictions. Composer-only
    // settings such as title, attachments and user echo belong to the original send.
    const { skill, goalDriven } = turn.intent ?? {};
    if (!skill && !goalDriven && !turn.uiDesigner?.active && !turn.turnClamp) return null;
    return { intent: { version: 1, ...(skill && { skill }), ...(goalDriven && { goalDriven }) },
      skillBody: turn.skillBody, uiDesigner: turn.uiDesigner, ...(turn.turnClamp && { turnClamp: turn.turnClamp }) };
  }
  function checkRemote(caller, input) {
    if (input.remote === undefined) return;
    if (caller.actor !== 'system' || input.delivery || input.leadUpdate) failure('policy_denied', 'Only the shared Lead can act for another computer');
    fields(input.remote, ['chatId', 'turnId', 'causalRootId', 'causalDepth', 'permissionLevel']);
    for (const key of ['chatId', 'turnId', 'causalRootId']) checked(validateChatId(input.remote[key]));
    if (!Number.isSafeInteger(input.remote.causalDepth) || input.remote.causalDepth < 1 || input.remote.causalDepth > 8) failure('causal_limit', 'This conversation chain reached its maximum hop count');
  }
  async function sendCommand(caller, input, legacyCompletion = null, proof) {
    requireCaller(caller);
    const assertLegacyAdmission = () => {
      if (legacyCompletion?.canAdmit && legacyCompletion.canAdmit() !== true) failure('capability_unavailable', 'Legacy completion admission is closing');
    };
    assertLegacyAdmission();
    if (legacyCompletion && (caller.actor !== 'system' || !input?.delivery)) failure('policy_denied', 'Legacy completions require the trusted task delivery ingress');
    fields(input, ['chatId', 'message', 'mode', 'clientRequestId', 'images', 'fluid', 'intent', 'replyToCommandId', 'delivery', 'executionId', 'leadUpdate', 'requiresEdits', 'remote']);
    checkRemote(caller, input);
    if (input.leadUpdate !== undefined) {
      if (caller.actor !== 'system' || input.delivery || legacyCompletion || input.mode !== 'queue') failure('policy_denied', 'Only the Lead delivery can queue chat updates');
      fields(input.leadUpdate, ['deliveryId', 'events']);
      checked(validateChatId(input.leadUpdate.deliveryId));
    }
    if (input.intent !== undefined) {
      if (caller.actor !== 'human' || input.mode === 'steer') failure('policy_denied', 'Only human sends can select per-turn context');
      input = { ...input, intent: checked(validateChatSendIntent(input.intent)) };
    }
    if (input.fluid !== undefined) {
      if (caller.actor !== 'human' || legacyCompletion) failure('policy_denied', 'Only a person can attach a screen recording');
      input = { ...input, fluid: checked(validateChatFluidRefs(input.fluid)) };
      if (!input.fluid.length) { const { fluid: _none, ...rest } = input; input = rest; }
    }
    // A recording is a message on its own: the text may be empty when one is attached.
    if (typeof input.message !== 'string' || (!input.message.trim() && !input.fluid?.length) || input.message.length > 120000) failure('invalid_request', 'Expected a nonempty message of at most 120000 characters');
    if (input.delivery && caller.actor !== 'system') failure('policy_denied', 'Only task delivery can provide result provenance');
    if (caller.actor === 'system' && !input.delivery && !input.leadUpdate && !input.remote) failure('policy_denied', 'System input requires an explicit delivery');
    if (input.delivery) {
      fields(input.delivery, ['runId', 'deliveryId', 'causalRootId', 'causalDepth', 'cancellationEpoch']);
      for (const key of ['runId', 'deliveryId']) checked(validateChatId(input.delivery[key]));
      if (input.delivery.cancellationEpoch !== undefined && (!Number.isSafeInteger(input.delivery.cancellationEpoch) || input.delivery.cancellationEpoch < 0)) failure('invalid_request', 'Invalid completion cancellation epoch');
      if (input.delivery.causalDepth !== undefined && (!Number.isSafeInteger(input.delivery.causalDepth) || input.delivery.causalDepth < 0 || input.delivery.causalDepth > 256)) failure('invalid_request', 'Invalid completion causal depth');
    }
    const requestedMode = input.mode ?? 'auto';
    if (!['auto', 'queue', 'steer'].includes(requestedMode)) failure('invalid_request', 'Unsupported send mode');
    checked(validateChatId(input.chatId));
    // Pin before asynchronous verification, but hash the caller's original request
    // so replay after consumption (even during another turn) cannot send again.
    const candidate = active.get(input.chatId);
    const key = keyFor(input), intent = hashChatPayload({ ...input, mode: requestedMode, clientRequestId: key,
      ...(legacyCompletion ? { legacyCompletion: true, retainOnly: legacyCompletion.retainOnly } : {}) });
    // The policy snapshots below share one catalog read (withChatReadScope).
    return serialized(input.chatId, () => withChatReadScope(async () => {
      assertLegacyAdmission();
      const previous = await replay(caller, input, key, intent);
      if (previous) return previous;
      enabled(caller, input);
      let { target, source, sibling, lead } = await authorizeWithSource(caller, input.chatId, 'send', true);
      // Another computer's message runs with its sender's permission level at most.
      const capped = row => input.remote ? { ...row, policy: capChatPermissionLevel(row.policy, input.remote.permissionLevel) } : row;
      target = capped(target);
      const route = teamRoute(input, target, lead || sibling || input.remote, candidate);
      verifyOrdinaryAction(caller, 'send', input, target, proof, source, sibling, route);
      if (source?.chat.lead ? typeof input.requiresEdits !== 'boolean' : input.requiresEdits !== undefined) {
        failure('invalid_request', 'Only workspace Lead follow-ups require a boolean requires_edits decision');
      }
      if (input.requiresEdits && !target.chat.worktreeRoot) {
        failure('workspace_denied', 'This chat is in Local. Start a new chat with chat_create and requires_edits: true for edits. No message was sent.');
      }
      const epoch = repository.getCancellationEpoch(input.chatId);
      const adopting = target.chat.chatCommandVersion !== 1;
      // Never absorb the person's reply into a system wake (or lend a peer the
      // person's authority). Capture a normal send, including role and policy,
      // but keep the original request hash for retries after the wake settles.
      const live = active.get(input.chatId);
      const human = caller.actor === 'human' && ['renderer', 'device', 'cli'].includes(caller.ingress);
      const separate = target.chat.lead && human && requestedMode === 'steer'
        && (candidate !== live || !isHumanTurn(live?.command));
      const mode = separate ? 'queue' : route?.mode ?? requestedMode;
      if (mode === 'steer' && target.chat.lead && !human && isHumanTurn(live?.command)) {
        failure('policy_denied', 'Send a separate message rather than steering a human Lead turn');
      }
      if (adopting) {
        if (caller.actor !== 'human' || mode === 'steer') failure('capability_unavailable', 'This conversation has not started on the server yet');
        const blocker = adoptionBlocker(input.chatId);
        if (blocker) failure('capability_unavailable', blocker === 'legacy_history'
          ? 'This chat ran on the retired renderer engine and is read-only. Start a new chat to continue.'
          : `This chat cannot start on the server (${blocker}).`);
      }
      const workspacePreparation = mode !== 'steer' && typeof captureWorkspacePreparation === 'function'
        ? await captureWorkspacePreparation(target) : null;
      if (!workspacePreparation && (target.chat.worktreeSetupRequired === true || target.chat.worktreeEnabled === true && !target.chat.worktreeRoot)) {
        failure('capability_unavailable', 'Finish worktree setup or explicitly choose Local before sending. Server admission cannot run in the unprepared checkout.');
      }
      if (target.chat.agentConversation?.capabilities?.canSend === false) failure('policy_denied', 'This conversation is inspect-only');
      if (legacyCompletion && (target.chat.chatCommandVersion !== 1 || mode !== 'queue')) failure('policy_denied', 'Legacy completions require an existing managed conversation and ordered delivery');
      if (legacyCompletion && (active.has(input.chatId) || externallyOwned(input.chatId) || repository.getLease(input.chatId)?.state === 'active' || firstRunnable(input.chatId))) failure('ownership_conflict', 'Legacy completion is deferred until the conversation is idle');
      if (!legacyCompletion && input.delivery?.cancellationEpoch !== undefined && input.delivery.cancellationEpoch !== epoch) failure('ownership_conflict', 'The automatic completion subscription was stopped');
      if (mode === 'steer' && (!live || !live.host.supportsSteer || live.controller.signal.aborted
           || ordinaryPeer(caller, target) && live.execution.executionId !== (route?.executionId ?? input.executionId))) {
        failure('steer_unsupported', 'This conversation has no active turn that supports steering. To request a separate follow-up, send a new message with mode queue if authorized.');
      }
      if (queued(input.chatId).length >= maxPendingCommands) failure('queue_full', 'This conversation has too many pending inputs');
      const modelSelection = mode === 'steer' ? live.command.modelSelection : await selectionFor(target, caller, input);
      const nativeExecution = mode !== 'steer' && target.chat.lead ? { version: 1, requestedMode: 'minnow', effectiveMode: 'minnow' }
        : mode !== 'steer' && typeof captureNativeSelection === 'function'
        ? await captureNativeSelection(modelSelection) : undefined;
      let turnIntent = input.delivery ? delegatingTurnIntent(input.chatId, input.delivery.runId)
        : input.intent !== undefined ? await captureTurnIntent(input.intent, target.chat, input.message) : null;
      // A role (the workspace Lead) applies its instructions and clamp to every turn.
      if (mode !== 'steer' && typeof captureRoleIntent === 'function') turnIntent = await captureRoleIntent({ chat: target.chat, turnIntent, message: input.message }) ?? turnIntent;
      if (mode !== 'steer' && typeof beforeLeadWork === 'function') await beforeLeadWork({ caller, source, target, sibling });
      const captureTarget = turnIntent?.uiDesigner?.active
        ? { ...target, chat: { ...target.chat, workAgentAuto: false, workAgentId: turnIntent.uiDesigner.agentId } } : target;
      const capturedSettings = (caller.actor === 'human' && mode !== 'steer' || !target.profile) && typeof captureProfile === 'function'
        ? await captureProfile({ target: captureTarget, selection: modelSelection, caller, input }) : null;
      const capturedProfile = !target.profile ? capturedSettings : null;
      if (capturedProfile) target = { ...target, profile: { ...capturedProfile, chatId: input.chatId } };
      const { target: currentTarget, source: currentSource, sibling: currentSibling, lead: currentLead } = await authorizeWithSource(caller, input.chatId, 'send', true);
      if ((sibling || currentSibling) && !same(sibling, currentSibling)) failure('policy_denied', 'The teammate assignment changed');
      if (currentTarget.scope.projectId !== target.scope.projectId || currentTarget.scope.canonicalKey !== target.scope.canonicalKey ||
          target.checkoutIdentity && currentTarget.checkoutIdentity !== target.checkoutIdentity) {
        failure('workspace_denied', 'The conversation checkout changed before admission');
      }
      target = { ...target, policy: intersectChatPolicies(target.policy, currentTarget.policy) };
      if (route?.mode === 'steer' && !same(route, teamRoute(input, capped(currentTarget), currentLead || currentSibling || input.remote, candidate)))
        failure('steer_unsupported', 'The requested execution is no longer available for steering');
      verifyOrdinaryAction(caller, 'send', input, currentTarget, proof, currentSource, currentSibling, route);
      if (mode === 'steer' && (active.get(input.chatId) !== live || live.controller.signal.aborted)) {
        failure('steer_unsupported', 'The requested execution is no longer available for steering');
      }
      assertLegacyAdmission();
      if (!legacyCompletion && epoch !== repository.getCancellationEpoch(input.chatId)) failure('ownership_conflict', 'Input setup was stopped before admission');
      const commandId = hashId('command', producer(caller) + ':' + key);
      const fluid = input.fluid?.length ? admitFluidRefs(input.fluid, input.chatId) : null;
      const firstTitleSeed = !target.chat.agentConversation && target.chat.messageCount === 0
        ? input.intent?.titleSeed?.trim() || (String(target.chat.name ?? '').trim().toLowerCase() === 'new chat'
          ? firstTitleText(input.message) : '') : '';
      const command = checked(validateChatCommand({
        version: 1, commandId, chatId: input.chatId, kind: mode === 'steer' ? 'steer' : 'send',
        requestedAt: now(), provenance: provenance(caller, commandId, input),
        message: fluid ? messageWithFluid(input.message, fluid.placeholders) : input.message,
        ...(mode === 'steer' ? {} : { mode }), clientRequestId: key,
        ...(input.images ? { images: input.images } : {}), ...(fluid ? { fluid: fluid.refs } : {}),
        ...(input.intent ? { intent: input.intent } : {}), modelSelection,
        ...(target.profile ? { profileReference: { profileId: target.profile.profileId, profileVersion: target.profile.profileVersion } } : {}),
      }));
      const record = repository.atomic(() => {
        assertLegacyAdmission();
        if (legacyCompletion && (repository.getChat(input.chatId).chatCommandVersion !== 1 || active.has(input.chatId) || externallyOwned(input.chatId)
          || repository.getLease(input.chatId)?.state === 'active' || firstRunnable(input.chatId))) failure('ownership_conflict', 'Legacy completion is deferred until the conversation is idle');
        if (!legacyCompletion && input.delivery && (repository.getChat(input.chatId).subAgentAutoResumeBlocked === true
          || input.delivery.cancellationEpoch !== undefined && repository.getCancellationEpoch(input.chatId) !== input.delivery.cancellationEpoch)) {
          failure('ownership_conflict', 'The automatic completion subscription was stopped');
        }
        if (caller.actor === 'human') repository.setAutoResumeBlocked(input.chatId, false);
        if (adopting) {
          const blocker = adoptionBlocker(input.chatId);
          if (blocker) failure('ownership_conflict', `The conversation changed before its first send (${blocker})`);
          repository.ensureManagedChat(input.chatId, { projectId: target.scope.projectId, ...(capturedProfile ? { profile: capturedProfile } : {}) });
        } else if (capturedProfile) repository.saveProfile(input.chatId, capturedProfile);
        if (workspacePreparation) admitWorkspacePreparation(input.chatId, workspacePreparation);
        const causal = input.remote ? { causalRootId: input.remote.causalRootId, causalDepth: input.remote.causalDepth, agentCoordination: true }
          : caller.actor === 'system' ? { causalRootId: command.provenance.causalRootId, causalDepth: input.delivery?.causalDepth ?? 0 }
          : admitCausality?.({ caller, command }) ?? { causalRootId: command.provenance.causalRootId, causalDepth: 0 };
        const acceptedCommand = checked(validateChatCommand({ ...command, provenance: { ...command.provenance, causalRootId: causal.causalRootId } }));
        // A queued reply (including an unconsumed steer) can outlive the
        // assignment it joined. Pin that command at admission, never infer
        // ownership from the last message of an idle chat. This is only for
        // routing questions; the reply keeps its own provenance and policy.
        // A separate auto send can coincide with ongoing work (e.g. a new
        // issue context). Only explicit queue/steer delivery joins that work.
        const work = currentTarget.chat.startedByLead && requestedMode !== 'auto' && isHumanTurn(acceptedCommand)
          ? firstRunnable(input.chatId) : null;
        const questionAssignmentId = work?.effectiveCommand.provenance.actor === 'agent'
          ? work.commandId : work && work.command.message === work.effectiveCommand.message && work.captured.questionAssignmentId;
        const admitted = repository.admitCommand(acceptedCommand, { producerId: producer(caller), requestKey: key, captured: {
          requestIntentHash: intent, policy: target.policy, scope: target.scope, projectId: target.scope.projectId,
          ...(questionAssignmentId && { questionAssignmentId }),
          ...(sibling && { siblingLeadId: sibling.leadChatId }),
          ...(target.checkoutIdentity ? { checkoutIdentity: target.checkoutIdentity } : {}),
          cancellationEpoch: epoch, ...causal,
          ...(workspacePreparation ? { workspacePreparation } : {}),
          ...(nativeExecution ? { nativeExecution } : {}),
          ...(legacyCompletion ? { legacyCompletion: true } : {}),
          ...(input.delivery ? { delivery: input.delivery } : {}),
          ...(target.profile ? { profile: target.profile } : {}),
          ...(capturedSettings ? { turnSettings: capturedSettings.snapshot } : {}),
          ...(turnIntent ? { turnIntent } : {}),
          ...(firstTitleSeed ? { titleUpdate: { name: firstTitleSeed.slice(0, 256), expectedName: target.chat.name } } : {}),
        } });
        if (admitted.captured.titleUpdate && input.intent?.deferTitleUntilTurnEnd !== true &&
            repository.getChat(input.chatId).name === admitted.captured.titleUpdate.expectedName) {
          repository.configureChat(input.chatId, { name: admitted.captured.titleUpdate.name });
        }
        if (legacyCompletion) {
          const message = repository.appendAdmittedResult(admitted.commandId);
          const retainOnly = legacyCompletion.retainOnly || repository.getChat(input.chatId).subAgentAutoResumeBlocked === true
            || epoch !== repository.getCancellationEpoch(input.chatId)
            || input.delivery.cancellationEpoch !== undefined && input.delivery.cancellationEpoch !== repository.getCancellationEpoch(input.chatId);
          return repository.updateCommand(admitted.commandId, { state: retainOnly ? 'settled' : 'queued', messageId: message.messageId,
            ...(retainOnly ? { result: { disposition: 'local_only' } } : {}) });
        }
        return repository.updateCommand(admitted.commandId, {
          state: 'queued', ...(mode === 'steer' ? { executionId: live.execution.executionId } : {}),
        });
      });
      if (adopting) emit({ type: 'configuration', chatId: input.chatId });
      if (fluid) noteFluidSent(fluid.refs);
      // Wake only after durable admission. This signal never owns the
      // execution, permission waits or a tool's cancellation.
      if (mode === 'steer' && caller.actor === 'human' && record.state === 'queued') live.wake?.abort();
      announce(record);
      if (mode !== 'steer' && record.state === 'queued') schedule(input.chatId);
      return receipt(record);
    }));
  }
  const send = (caller, input, proof) => sendCommand(caller, input, null, proof);
  /**
   * Every chat runs on the server. A chat the renderer created is adopted by its
   * first human send while it is still an empty root; a chat that already has
   * history from the retired renderer engine stays read-only.
   */
  function adoptionBlocker(chatId) {
    const chat = repository.getChat(chatId);
    if (chat.chatCommandVersion === 1) return null;
    const db = repository.getDatabase();
    // A new root may carry one summary of the thread it forked from; any other
    // saved row is history from the retired renderer engine.
    if (db.prepare("SELECT 1 FROM messages WHERE chat_id=? AND json_extract(payload_json,'$.role')!='context' LIMIT 1").get(chatId)) return 'legacy_history';
    if (db.prepare('SELECT 1 FROM chat_loops WHERE chat_id=? LIMIT 1').get(chatId)
      || db.prepare('SELECT 1 FROM chat_sub_agent_runs WHERE chat_id=? LIMIT 1').get(chatId)) return 'legacy_controller_active';
    if (externallyOwned(chatId) || active.has(chatId) || repository.getLease(chatId)?.state === 'active' || queued(chatId).length) return 'legacy_owner_active';
    return newRootBlocker(chat);
  }
  const chooseWorkspace = (caller, input) => serialized(input.chatId, async () => {
    requireCaller(caller);
    if (typeof applyWorkspaceChoice !== 'function') failure('capability_unavailable', 'Workspace recovery is unavailable on this host');
    if (input.action !== 'local' && (active.has(input.chatId) || externallyOwned(input.chatId))) {
      failure('ownership_conflict', 'Finish the current chat activity before changing checkouts');
    }
    return applyWorkspaceChoice(caller, input);
  });
  // The authenticated host read adapter is the only caller. Serialize with
  // admission and recheck ownership after asynchronous filesystem verification.
  const recoverMissingWorktree = (chatId, workspacePath) => serialized(chatId, async () => {
    const busy = () => disposed || active.has(chatId) || externallyOwned(chatId) ||
      repository.getLease(chatId)?.state === 'active';
    if (typeof detachMissingWorktree !== 'function' || busy()) return false;
    const observed = await context.findMissingWorktree(chatId, workspacePath);
    return Boolean(observed && !busy() && detachMissingWorktree(observed));
  });
  /** A same-chat replay admits a fresh command in the same transaction as the rewind. */
  /**
   * "Compact now": fold every turn but the most recent ones into the
   * deterministic summary while the chat is idle. No completion call; the next
   * send projects through the new checkpoint.
   */
  async function compactHistory(caller, input) {
    requireCaller(caller);
    if (caller.actor !== 'human' || !['renderer', 'device'].includes(caller.ingress)) failure('caller_denied', 'Compaction requires an authenticated human');
    fields(input, ['chatId', 'clientRequestId']);
    checked(validateChatId(input.chatId)); checked(validateChatId(input.clientRequestId));
    const { chatId, clientRequestId } = input;
    const messageId = hashId('compact', [caller.scope.projectId, chatId, caller.ingress, clientRequestId].join(':'));
    return serialized(chatId, async () => {
      if (disposed) failure('capability_unavailable', 'Compaction is unavailable on this host');
      await authorize(caller, chatId, 'send');
      if (externallyOwned(chatId) || active.has(chatId)) failure('ownership_conflict', 'Wait for the current reply to finish before compacting');
      let status = '';
      let recentTurns = 0;
      const result = repository.atomic(() => {
        if (externallyOwned(chatId) || active.has(chatId)) failure('ownership_conflict', 'Wait for the current reply to finish before compacting');
        return repository.compactTranscript({ chatId, messageId, build: ({ messages, rowIds, compaction }) => {
          const config = resolveCompactionConfig(null, null);
          recentTurns = config.recentTurns;
          if (!messages.length) return null;
          const originals = new Map();
          messages.forEach((row, i) => originals.set(rowIds[i], row));
          const projected = projectMessages(messages, rowIds, compaction);
          const byRow = new Map();
          projected.messages.forEach((row, i) => byRow.set(row, projected.ids[i] ?? null));
          const out = compactMessages({
            messages: projected.messages, limit: Number.MAX_SAFE_INTEGER, window: null, config,
            prev: compaction, trigger: 'manual',
            idOf: row => byRow.get(row), originalOf: id => originals.get(id),
          });
          if (!out.changed || !out.checkpoint) return null;
          status = formatCompactionStatus(out);
          return { checkpoint: out.checkpoint, notice: {
            role: 'context', policy: 'compact', droppedTurns: out.droppedTurns,
            ...(out.droppedRounds > 0 ? { droppedRounds: out.droppedRounds } : {}),
            summaryText: out.checkpoint.summary, createdAt: now(),
            compaction: toPersistedCompaction(out.checkpoint),
          } };
        } });
      });
      if (!result) failure('invalid_request', `Nothing to compact: the last ${recentTurns} turn${recentTurns === 1 ? '' : 's'} always stay in context`);
      return { chatId, ...result, status };
    });
  }

  async function rewriteHistory(caller, input) {
    requireCaller(caller);
    if (caller.actor !== 'human' || !['renderer', 'device'].includes(caller.ingress)) failure('caller_denied', 'History changes require an authenticated human');
    fields(input, ['chatId', 'action', 'index', 'expectedHistoryDigest', 'clientRequestId', 'message', 'text', 'currentModel']);
    checked(validateChatId(input.chatId)); checked(validateChatId(input.clientRequestId));
    const { chatId, action, index, expectedHistoryDigest, clientRequestId } = input;
    if (!['delete', 'edit', 'replay'].includes(action) || !Number.isSafeInteger(index) || index < 0 ||
        typeof expectedHistoryDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHistoryDigest)) failure('invalid_request', 'Choose a message from the observed history');
    if (action === 'edit' ? typeof input.message !== 'string' || !input.message.trim() || input.message.length > 120000 ||
        typeof input.text !== 'string' || input.text.length > 120000 : 'message' in input || 'text' in input) failure('invalid_request', 'Invalid edited message');
    if ('currentModel' in input && (action !== 'replay' || input.currentModel !== true)) failure('invalid_request', 'Only a replay can use the current model');
    const receiptId = hashId('history', [caller.scope.projectId, chatId, caller.ingress, clientRequestId].join(':'));
    const intentHash = hashChatPayload(input);
    return serialized(chatId, async () => {
      await authorize(caller, chatId, 'read');
      const prior = repository.getOutbox(receiptId);
      if (prior) {
        if (prior.kind !== 'conversation.history_rewritten' || prior.payload.intentHash !== intentHash) failure('idempotency_conflict', 'History request identity was reused');
        return { ...prior.payload.receipt, replayed: true };
      }
      if (disposed || !feature()?.recoveryEnabled) failure('capability_unavailable', 'History changes are unavailable on this host');
      const target = await authorize(caller, chatId, 'send');
      if (target.chat.historyDigest !== expectedHistoryDigest) failure('stale_revision', 'The conversation changed. Review the messages and try again.');
      const epoch = repository.getCancellationEpoch(chatId);
      const assertIdle = () => {
        if (disposed || externallyOwned(chatId) || active.has(chatId) || repository.getCancellationEpoch(chatId) !== epoch) {
          failure('ownership_conflict', 'The conversation became active or was stopped while preparing the history change');
        }
      };
      assertIdle();
      let replacement;
      if (action !== 'delete') {
        if (target.chat.worktreeSetupRequired || target.chat.worktreeEnabled && !target.chat.worktreeRoot) {
          failure('capability_unavailable', 'Finish worktree setup or choose Local before replaying a message');
        }
        const anchor = repository.readTranscript(chatId)?.messages[index];
        if (anchor?.role !== 'user' || anchor.steer || anchor.hiddenFromTranscript || anchor.provenance && anchor.provenance.actor !== 'human') {
          failure('invalid_request', 'Replay from a visible human message');
        }
        const source = anchor.commandId ? repository.getCommand(anchor.commandId) : null;
        // Fork prefixes can reference another chat’s immutable settled command.
        if (source && (source.command.kind !== 'send' || !['settled', 'failed', 'cancelled'].includes(source.state))) {
          failure('ownership_conflict', 'The selected message is still running');
        }
        // A replay keeps the message's own model, unless a retry was asked to follow a switch made since.
        const bound = target.profile?.snapshot?.modelSelection ?? target.chat;
        const original = source?.command.modelSelection;
        const switched = input.currentModel === true && original && (bound.providerId !== original.providerId || bound.modelId !== original.modelId);
        const selection = original && !switched ? original : await selectionFor(target, caller, input);
        const native = await captureNativeSelection?.(selection);
        if (native?.requestedMode === 'native' || source?.captured.nativeExecution?.requestedMode === 'native') {
          failure('capability_unavailable', 'Switch away from native tool execution before replaying this message');
        }
        const sourceProfile = source?.captured.profile ?? (source?.command.profileReference && repository.getProfile(
          source.command.profileReference.profileId, source.command.profileReference.profileVersion)) ?? target.profile;
        const turnSettings = source?.captured.turnSettings ?? sourceProfile?.snapshot;
        const policy = turnSettings?.policy
          ? intersectChatPolicies(createChatPolicy(turnSettings.policy), target.currentPolicy, caller.policy)
          : intersectChatPolicies(target.policy, caller.policy);
        if (policy.modeId !== target.policy.modeId) failure('policy_denied', 'The original message’s mode is unavailable for replay');
        // Promoted legacy rows have no command snapshot. Re-resolve their saved
        // skill identity so /ask and /plan still apply their turn clamps.
        const legacySkill = !source && typeof anchor.content === 'string' ? /^\[skill:[ \t]*([a-z0-9][a-z0-9-]*)[ \t]*\]\r?$/im.exec(anchor.content) : null;
        const intent = source?.effectiveCommand.intent ?? { version: 1,
          ...(legacySkill ? { skill: { id: legacySkill[1].toLowerCase(), source: 'slash', input: anchor.content.replace(legacySkill[0], '').trim() } } : {}),
          ...(anchor.issue ? { issue: anchor.issue } : {}), ...(anchor.codeMap ? { codeMap: anchor.codeMap } : {}) };
        const editedIntent = action === 'edit' && intent.skill ? { ...intent, skill: { ...intent.skill, input: input.text.trim() } } : intent;
        const message = action === 'edit' ? input.message : source?.effectiveCommand.message ?? anchor.content;
        const turnIntent = action === 'edit' || !source?.captured.turnIntent
          ? await captureTurnIntent(editedIntent, target.chat, message) : source.captured.turnIntent;
        const commandId = hashId('command', receiptId);
        const command = checked(validateChatCommand({ version: 1, commandId, chatId, requestedAt: now(), kind: 'send', mode: 'auto',
          clientRequestId, provenance: provenance(caller, commandId, input), message, intent: editedIntent, modelSelection: selection,
          ...(anchor.images?.length ? { images: anchor.images } : {}), ...(anchor.fluid?.length ? { fluid: anchor.fluid } : {}),
          ...(target.chat.profileReference ? { profileReference: target.chat.profileReference } : {}),
        }));
        const current = await authorize(caller, chatId, 'send');
        if (current.scope.projectId !== target.scope.projectId || current.scope.canonicalKey !== target.scope.canonicalKey ||
            target.checkoutIdentity && current.checkoutIdentity !== target.checkoutIdentity) failure('workspace_denied', 'The checkout changed while preparing the replay');
        const savedClamp = source?.captured.turnIntent?.turnClamp;
        const currentPolicy = intersectChatPolicies(policy, current.policy,
          ...(savedClamp ? [createChatPolicy({ ...policy, turnClamp: savedClamp })] : []));
        if (!currentPolicy.workspaceIds.includes(current.scope.workspaceId) || !currentPolicy.capabilities.includes('execution.host')) {
          failure('policy_denied', 'The selected message cannot run in the current checkout with its saved permissions');
        }
        if (currentPolicy.modeId !== policy.modeId) failure('policy_denied', 'The original message’s mode is unavailable for replay');
        replacement = { command, captured: { requestIntentHash: intentHash, policy: currentPolicy, scope: current.scope,
          projectId: current.scope.projectId, cancellationEpoch: epoch, turnIntent,
          ...(turnSettings ? { turnSettings: { ...turnSettings, policy: currentPolicy } } : {}),
          ...(target.profile ? { profile: target.profile } : {}), ...(current.checkoutIdentity ? { checkoutIdentity: current.checkoutIdentity } : {}),
        } };
      }
      const result = repository.atomic(() => {
        assertIdle();
        const revision = repository.rewriteHistory({ chatId, index, expectedHistoryDigest });
        if (replacement) {
          repository.setAutoResumeBlocked(chatId, false);
          repository.admitCommand(replacement.command, { producerId: hashId('producer', receiptId), requestKey: clientRequestId, captured: replacement.captured });
          repository.updateCommand(replacement.command.commandId, { state: 'queued' });
        }
        const receipt = { chatId, action, index, clientRequestId, revision, commandId: replacement?.command.commandId ?? null, replayed: false };
        repository.putOutbox({ outboxId: receiptId, chatId, kind: 'conversation.history_rewritten', payload: { intentHash, receipt } });
        const claim = repository.claimOutbox(receiptId, 'history-receipt'); repository.finishOutbox(receiptId, claim);
        return receipt;
      });
      if (result.commandId) { announce(repository.getCommand(result.commandId)); schedule(chatId); }
      return result;
    });
  }
  /** Replay into a new canonical branch; the source transcript is immutable. */
  async function fork(caller, input) {
    requireCaller(caller);
    if (caller.actor !== 'human' || !['renderer', 'device', 'cli'].includes(caller.ingress)) failure('caller_denied', 'Fork requires an authenticated human');
    fields(input, ['chatId', 'messageId', 'expectedRevision', 'message', 'selection', 'clientRequestId']);
    checked(validateChatId(input.chatId)); checked(validateChatId(input.messageId)); checked(validateChatId(input.clientRequestId));
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) failure('invalid_request', 'Fork requires the observed conversation revision');
    const receiptId = hashId('fork', [caller.scope.projectId, input.chatId, caller.ingress, input.clientRequestId].join(':'));
    const intentHash = hashChatPayload(input);
    const previous = () => {
      const prior = repository.getOutbox(receiptId);
      if (!prior) return null;
      if (prior.kind !== 'conversation.forked' || prior.payload.intentHash !== intentHash) failure('idempotency_conflict', 'Fork receipt was reused');
      return { ...prior.payload.receipt, replayed: true };
    };
    return serialized(input.chatId, async () => {
      let target = await authorize(caller, input.chatId, 'read');
      const replayed = previous(); if (replayed) return replayed;
      target = await authorize(caller, input.chatId, 'send');
      if (disposed || !feature()?.recoveryEnabled) failure('capability_unavailable', 'Canonical forks are unavailable on this host');
      if (target.chat.chatCommandVersion !== 1 || target.chat.agentConversation) failure('capability_unavailable', 'Canonical forks currently require an ordinary server-owned root');
      if (target.chat.revision !== input.expectedRevision) failure('stale_revision', 'The source conversation changed');
      if (externallyOwned(input.chatId) || active.has(input.chatId)) failure('ownership_conflict', 'Finish or stop source work before forking');
      const anchor = repository.readMessageByIdentity(input.chatId, input.messageId);
      const source = anchor?.message.commandId ? repository.getCommand(anchor.message.commandId) : null;
      if (!anchor || anchor.message.role !== 'user' || anchor.message.provenance?.actor !== 'human') failure('invalid_request', 'Fork from a saved human message');
      if (!source || source.chatId !== input.chatId || source.command.kind !== 'send') failure('capability_unavailable', 'This historical message has no canonical replay snapshot');
      if (!['settled', 'failed', 'cancelled'].includes(source.state)) failure('ownership_conflict', 'The source message is not settled');
      const originalProfile = source.captured.profile ?? (source.command.profileReference ? repository.getProfile(source.command.profileReference.profileId, source.command.profileReference.profileVersion) : null);
      const profile = originalProfile && { ...originalProfile, snapshot: source.captured.turnSettings ?? originalProfile.snapshot };
      if (!profile?.snapshot?.policy || !source.command.modelSelection) failure('capability_unavailable', 'The original prompt and model snapshot are required for replay');
      const policy = intersectChatPolicies(createChatPolicy(profile.snapshot.policy), target.currentPolicy, caller.policy);
      if (policy.modeId !== profile.snapshot.policy.modeId) failure('policy_denied', 'The original mode is no longer available for this replay');
      let selection = source.command.modelSelection;
      if (Object.hasOwn(input, 'selection')) {
        selection = checked(validateModelSelection(input.selection));
        const resolved = typeof resolveModelSelection === 'function'
          ? await resolveModelSelection({ target, caller, input, selection: { ...selection, options: selection.options ?? {} } })
          : await resolveAgentModelSelection({ target: selection }, { workspacePath: target.scope.canonicalKey });
        selection = checked(validateModelSelection(resolved?.selection ?? resolved));
      }
      const current = await authorize(caller, input.chatId, 'send');
      if (current.scope.projectId !== target.scope.projectId || current.scope.canonicalKey !== target.scope.canonicalKey ||
          target.checkoutIdentity && current.checkoutIdentity !== target.checkoutIdentity) failure('workspace_denied', 'Source checkout changed during fork');
      const currentPolicy = intersectChatPolicies(policy, current.currentPolicy);
      if (currentPolicy.modeId !== policy.modeId) failure('policy_denied', 'The original mode was revoked during fork');
      const chatId = hashId('branch', receiptId), commandId = hashId('command', receiptId);
      const nextProfile = { profileId: hashId('profile', receiptId), profileVersion: 1,
        snapshot: { ...profile.snapshot, policy: currentPolicy, modelSelection: selection, exactModel: selection.providerId !== 'minnow-router' } };
      const command = checked(validateChatCommand({ version: 1, commandId, chatId, requestedAt: now(), kind: 'send', mode: 'auto',
        clientRequestId: input.clientRequestId, provenance: provenance(caller, commandId, input),
        message: input.message === undefined ? source.effectiveCommand.message : input.message,
        ...(source.effectiveCommand.images ? { images: source.effectiveCommand.images } : {}),
        ...(source.effectiveCommand.fluid ? { fluid: source.effectiveCommand.fluid } : {}),
        ...(source.effectiveCommand.intent ? { intent: source.effectiveCommand.intent } : {}),
        modelSelection: selection, profileReference: { profileId: nextProfile.profileId, profileVersion: 1 } }));
      const receipt = repository.atomic(() => {
        const replayed = previous(); if (replayed) return replayed;
        if (disposed || externallyOwned(input.chatId) || active.has(input.chatId)) failure('ownership_conflict', 'The source became active during fork');
        const created = repository.forkChat({ sourceChatId: input.chatId, messageId: input.messageId, expectedRevision: input.expectedRevision,
          projectId: current.scope.projectId, profile: nextProfile, chat: {
            id: chatId, name: `Fork: ${current.chat.name || 'Chat'}`.slice(0, 256), workspacePath: current.chat.workspacePath,
            worktreeRoot: current.chat.worktreeRoot, gitBranch: current.chat.gitBranch, modeId: currentPolicy.modeId,
            providerId: selection.providerId, modelId: selection.modelId,
            workAgentId: current.chat.workAgentId, workAgentAuto: current.chat.workAgentAuto,
            codeMapInjection: current.chat.codeMapInjection,
            contextDocumentsInjection: current.chat.contextDocumentsInjection, memoryEnabled: current.chat.memoryEnabled,
          } });
        const record = repository.admitCommand(command, { producerId: hashId('producer', receiptId), requestKey: input.clientRequestId, captured: {
          requestIntentHash: intentHash, policy: currentPolicy, scope: current.scope, projectId: current.scope.projectId,
          ...(current.checkoutIdentity ? { checkoutIdentity: current.checkoutIdentity } : {}),
          cancellationEpoch: 0, profile: { ...nextProfile, chatId }, forkOrigin: created.origin,
          ...(source.captured.turnIntent ? { turnIntent: source.captured.turnIntent } : {}),
        } });
        const admitted = repository.updateCommand(record.commandId, { state: 'queued' });
        const result = { chatId, sourceChatId: input.chatId, sourceMessageId: input.messageId, commandId: admitted.commandId,
          revision: created.chat.revision, disposition: 'queued', link: '#/app/code/chat?chatId=' + encodeURIComponent(chatId), replayed: false };
        repository.putOutbox({ outboxId: receiptId, chatId, kind: 'conversation.forked', payload: { intentHash, receipt: result } });
        const claim = repository.claimOutbox(receiptId, 'fork-receipt'); repository.finishOutbox(receiptId, claim);
        return result;
      });
      if (!receipt.replayed) { announce(repository.getCommand(receipt.commandId)); schedule(receipt.chatId); }
      return receipt;
    });
  }
  /** Human changes bind future admissions only, never an already captured turn. */
  async function configure(caller, input) {
    requireCaller(caller);
    if (disposed) failure('capability_unavailable', 'The conversation service is stopping');
    if (caller.actor !== 'human' || !['renderer', 'device', 'cli'].includes(caller.ingress)) failure('caller_denied', 'Conversation configuration requires an authenticated human');
    fields(input, ['chatId', 'action', 'selection', 'modeId', 'name', 'expectedName', 'pinned', 'archived', 'expectedProfileVersion', 'clientRequestId']);
    if (input.expectedName !== undefined && (typeof input.expectedName !== 'string' || input.expectedName.length > 256 || input.name === undefined)) failure('invalid_request', 'An expected name requires a bounded title update');
    if (input.action !== undefined && input.action !== 'configure') failure('invalid_request', 'Unsupported configuration action');
    checked(validateChatId(input.chatId));
    checked(validateChatId(input.clientRequestId));
    const executionChange = Object.hasOwn(input, 'selection') || input.modeId !== undefined;
    if (input.expectedProfileVersion !== undefined && (!Number.isSafeInteger(input.expectedProfileVersion) || input.expectedProfileVersion < 0)) failure('invalid_request', 'Invalid profile revision');
    const receiptId = hashId('config', [caller.scope.projectId, input.chatId, caller.ingress, input.clientRequestId].join(':'));
    const { chatId: _chatId, ...intent } = input;
    const intentHash = hashChatPayload(intent);
    const replay = () => {
      const prior = repository.getOutbox(receiptId);
      if (!prior) return null;
      if (prior.kind !== 'configuration.receipt' || prior.payload.intentHash !== intentHash) failure('idempotency_conflict', 'Configuration receipt was reused');
      return { ...prior.payload.result, replayed: true };
    };
    return serialized(input.chatId, async () => {
      let target = await authorize(caller, input.chatId, 'read');
      if (target.chat.chatCommandVersion !== 1) failure('capability_unavailable', 'This conversation uses the existing settings controls');
      const previous = replay(); if (previous) return previous;
      target = await authorize(caller, input.chatId, 'send');
      if (executionChange && input.expectedProfileVersion === undefined) failure('invalid_request', 'Execution configuration requires the observed profile revision');
      const profileVersion = target.profile?.profileVersion ?? 0;
      if (input.expectedProfileVersion !== undefined && input.expectedProfileVersion !== profileVersion) failure('stale_revision', 'Conversation profile changed');
      if (Object.hasOwn(input, 'selection') && target.chat.agentConversation?.capabilities?.canChooseModel === false) failure('policy_denied', 'This conversation does not permit model changes');
      const patch = {};
      if (input.modeId !== undefined) {
        if (!['general', 'build', 'plan', 'debug'].includes(input.modeId)) failure('invalid_request', 'Invalid conversation mode');
        if (target.chat.agentConversation?.capabilities?.canSend === false) failure('policy_denied', 'This conversation is inspect-only');
        patch.modeId = input.modeId;
      }
      if (input.name !== undefined) {
        if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 256) failure('invalid_request', 'Invalid conversation name');
        patch.name = input.name.trim();
      }
      for (const key of ['pinned', 'archived']) if (input[key] !== undefined) {
        if (typeof input[key] !== 'boolean') failure('invalid_request', 'Invalid conversation presentation setting');
        patch[key] = input[key];
      }
      let selection = target.profile?.snapshot?.modelSelection ?? { providerId: target.chat.providerId, modelId: target.chat.modelId };
      if (Object.hasOwn(input, 'selection')) {
        const requested = checked(validateModelSelection(input.selection));
        const resolved = typeof resolveModelSelection === 'function'
          ? await resolveModelSelection({ target, caller, input, selection: { ...requested, options: requested.options ?? {} } })
          : await resolveAgentModelSelection({ target: { ...requested, options: requested.options ?? {} } }, { workspacePath: target.scope.canonicalKey });
        selection = checked(validateModelSelection(resolved?.selection ?? resolved));
        Object.assign(patch, { providerId: selection.providerId, modelId: selection.modelId });
      }
      // Mode prompts and grants must both be recaptured from server settings.
      // Editing only the mode label would retain the old immutable prompt.
      let snapshot = target.profile?.snapshot;
      if (input.modeId !== undefined || executionChange && !snapshot) {
        if (typeof captureProfile !== 'function') failure('capability_unavailable', 'This server cannot capture updated conversation configuration');
        const captured = await captureProfile({ target: { ...target, chat: { ...target.chat, ...patch } }, selection, caller, input });
        snapshot = captured?.snapshot;
        if (!snapshot?.policy) failure('capability_unavailable', 'Updated conversation configuration is incomplete');
      }
      const current = await authorize(caller, input.chatId, 'send');
      if (current.scope.projectId !== target.scope.projectId || current.scope.canonicalKey !== target.scope.canonicalKey ||
          target.checkoutIdentity && current.checkoutIdentity !== target.checkoutIdentity) failure('workspace_denied', 'Conversation checkout changed during configuration');
      if ((current.profile?.profileVersion ?? 0) !== profileVersion) failure('stale_revision', 'Conversation profile changed');
      let next;
      if (executionChange) {
        const policy = createChatPolicy(snapshot?.policy ?? current.policy);
        // A human may change an ordinary root's mode. Delegated profiles remain
        // bounded by their captured role; a mode label cannot promote a child.
        // A model-only update copies the saved ceiling. Live restrictions are
        // still intersected at admission and dispatch.
        if (current.chat.agentConversation && (input.modeId !== undefined || !target.profile?.snapshot?.policy)) {
          assertChatPolicyWithinCeiling(policy, current.policy);
        }
        next = { profileId: current.profile?.profileId ?? `profile-${input.chatId}`, profileVersion: profileVersion + 1,
          snapshot: { ...snapshot, policy, modelSelection: selection, exactModel: selection.providerId !== 'minnow-router' } };
      }
      const result = repository.atomic(() => {
        const prior = replay(); if (prior) return prior;
        if (input.expectedName !== undefined && repository.getChat(input.chatId).name !== input.expectedName) failure('stale_revision', 'Conversation title changed');
        const chat = repository.configureChat(input.chatId, patch, { expectedProfileVersion: profileVersion, ...(next ? { profile: next } : {}) });
        const result = { chatId: input.chatId, profileReference: chat.profileReference, disposition: 'settled' };
        repository.putOutbox({ outboxId: receiptId, chatId: input.chatId, kind: 'configuration.receipt', payload: { intentHash, result } });
        const claim = repository.claimOutbox(receiptId, 'configuration-receipt'); repository.finishOutbox(receiptId, claim);
        return result;
      });
      emit({ type: 'configuration', chatId: input.chatId });
      return result;
    });
  }
  function admitLegacyCompletion(caller, input, options = {}) {
    fields(input, ['chatId', 'message', 'clientRequestId', 'delivery', 'retainOnly']);
    if (options.canAdmit !== undefined && typeof options.canAdmit !== 'function') failure('invalid_request', 'Invalid legacy admission guard');
    if (input.retainOnly !== undefined && typeof input.retainOnly !== 'boolean') failure('invalid_request', 'Invalid legacy completion disposition');
    const { retainOnly = false, ...command } = input;
    return sendCommand(caller, { ...command, mode: 'queue' }, { retainOnly, canAdmit: options.canAdmit });
  }
  async function control(caller, input, kind) {
    requireCaller(caller);
    fields(input, ['chatId', 'targetCommandId', 'expectedRevision', 'message', 'clientRequestId']);
    if (caller.actor !== 'human') failure('policy_denied', 'Queue editing is a human conversation control');
    const key = keyFor(input), intent = hashChatPayload({ ...input, kind, clientRequestId: key });
    return serialized(input.chatId, async () => {
      const previous = await replay(caller, input, key, intent); if (previous) return previous;
      const target = await authorize(caller, input.chatId, 'send');
      const original = repository.getCommand(input.targetCommandId);
      if (!original || original.chatId !== input.chatId) failure('command_not_found', 'Queued input does not belong to this conversation');
      if (original.runId && original.executionId && kind !== 'remove_queued') failure('stale_revision', 'Task input was already consumed by an attempt');
      const running = active.get(input.chatId);
      const live = target.chat.lead && running && (!isHumanTurn(running.command) || !isHumanTurn(original.effectiveCommand))
        ? null : running;
      if (kind === 'push_queued' && live) {
        if (!live.host.supportsSteer || live.controller.signal.aborted) failure('steer_unsupported', 'The active turn does not support steering. To request a separate follow-up, send a new message with mode queue if authorized.');
        if (!same(original.effectiveCommand.modelSelection, live.command.modelSelection)) {
          failure('options_unsupported', 'This queued input uses a different captured model; keep it queued or stop and switch');
        }
      }
      const commandId = hashId('command', producer(caller) + ':' + key);
      const command = checked(validateChatCommand({
        version: 1, commandId, chatId: input.chatId, kind, requestedAt: now(),
        provenance: provenance(caller, commandId, {}), clientRequestId: key,
        targetCommandId: input.targetCommandId, expectedRevision: input.expectedRevision,
        ...(kind === 'edit_queued' ? { message: input.message } : {}),
      }));
      const result = repository.atomic(() => {
        const admitted = repository.admitCommand(command, { producerId: producer(caller), requestKey: key,
          captured: { requestIntentHash: intent, projectId: target.scope.projectId } });
        let updated;
        if (kind === 'edit_queued') updated = repository.editQueuedCommand(input.targetCommandId, input);
        else if (kind === 'push_queued') updated = repository.promoteQueuedCommand(input.targetCommandId, {
          expectedRevision: input.expectedRevision, ...(live ? { executionId: live.execution.executionId } : {}),
        });
        else {
          if (!PENDING.includes(original.state) || original.revision !== input.expectedRevision) failure('stale_revision', 'Queued input changed or was consumed');
          const execution = original.executionId && repository.getExecution(original.executionId);
          if (execution?.commandId === original.commandId && execution.status === 'waiting_for_host') {
            const lease = repository.getLease(input.chatId);
            if (lease?.executionId !== execution.executionId || lease.state !== 'released' || active.has(input.chatId) || externallyOwned(input.chatId)) {
              failure('ownership_conflict', 'Wait for the paused execution to stop before removing its input');
            }
            repository.recoverExecution(execution.executionId, { fence: lease, status: 'stopped',
              quiescence: { verified: true, source: 'queue-removal/released-host-wait', checkedAt: now() } });
          }
          updated = repository.updateCommand(input.targetCommandId, { state: 'cancelled', result: { disposition: 'removed', removedByCommandId: commandId } }, { expectedRevision: input.expectedRevision });
        }
        return repository.updateCommand(admitted.commandId, { state: 'settled', result: {
          disposition: kind === 'push_queued' && live ? 'steered' : 'settled',
          targetCommandId: updated.commandId, targetRevision: updated.revision,
        } });
      });
      announce(result);
      if (kind === 'push_queued' && live) live.wake?.abort();
      if (kind === 'push_queued' && !live) schedule(input.chatId);
      return receipt(result);
    });
  }
  async function stop(caller, input, proof) {
    requireCaller(caller);
    fields(input, ['chatId', 'executionId', 'runId', 'scope', 'clientRequestId', 'expectedLegacyOwnerId', 'remote']);
    checkRemote(caller, input);
    if (input.expectedLegacyOwnerId !== undefined) {
      if (caller.actor !== 'human') failure('policy_denied', 'Only human Stop controls may pin a legacy owner');
      checked(validateChatId(input.expectedLegacyOwnerId));
    }
    const scope = input.scope ?? 'turn', key = keyFor(input);
    const agentsOnly = scope === 'agents', subtree = scope === 'tree' || agentsOnly;
    if (agentsOnly && caller.actor !== 'human') failure('policy_denied', 'Stopping only delegated agents requires an explicit human control');
    const intent = hashChatPayload({ ...input, scope, clientRequestId: key });
    const previous = await replay(caller, input, key, intent);
    if (previous) {
      if (PENDING.includes(previous.state)) await drainControls(input.chatId);
      return receipt(repository.getCommand(previous.commandId), true);
    }
    const { target, source } = await authorizeWithSource(caller, input.chatId, 'stop', true);
    if (ordinaryPeer(caller, target) && (scope !== 'turn' || !input.executionId)) {
      failure('invalid_request', 'Stopping an ordinary chat requires turn scope and its exact execution ID');
    }
    verifyOrdinaryAction(caller, 'stop', input, target, proof, source);
    if (subtree && typeof cancelTree !== 'function') {
      failure('capability_unavailable', 'Stopping an agent subtree requires the task cancellation adapter');
    }
    const commandId = hashId('command', producer(caller) + ':' + key);
    const command = checked(validateChatCommand({
      version: 1, commandId, chatId: input.chatId, kind: 'stop', scope, requestedAt: now(),
      provenance: provenance(caller, commandId, { remote: input.remote }), clientRequestId: key,
      ...(input.executionId ? { executionId: input.executionId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
    }));
    const current = active.get(input.chatId), external = current ? null : externalOwner(input.chatId);
    // A turn paused for its host has no live owner, but a Stop pinned to its exact
    // execution must still hold the chat's input before the host reconnects.
    const latest = current || external ? null : repository.getLatestExecution(input.chatId);
    const hostWaiting = latest?.status === 'waiting_for_host' ? latest : null;
    const owner = current?.execution ?? external ?? hostWaiting;
    const pinned = (!input.executionId || owner?.executionId === input.executionId)
      && (!input.runId || owner?.runId === input.runId)
      && (input.expectedLegacyOwnerId === undefined || !current && external?.ownerId === input.expectedLegacyOwnerId);
    if (pinned && !agentsOnly && !current && externallyOwned(input.chatId) && (!external || typeof stopExternalOwner !== 'function')) {
      failure('capability_unavailable', 'The active legacy turn cannot be stopped without its bound owner adapter');
    }
    const requested = repository.atomic(() => {
      const cancellationEpoch = repository.getCancellationEpoch(input.chatId) + (pinned ? 1 : 0);
      const admitted = repository.admitCommand(command, { producerId: producer(caller), requestKey: key,
        captured: { requestIntentHash: intent, projectId: target.scope.projectId, cancellationEpoch, stopPinned: pinned,
          ...(input.expectedLegacyOwnerId ? { expectedLegacyOwnerId: input.expectedLegacyOwnerId } : {}),
          ...(external && pinned && !agentsOnly ? { externalOwner: external } : {}) } });
      if (pinned) {
        repository.advanceCancellationEpoch(input.chatId);
        if (!agentsOnly) repository.holdQueuedCommands(input.chatId, { throughPosition: admitted.position });
        if (current && !agentsOnly) {
          repository.requeueUnconsumedSteers(input.chatId, current.execution.executionId);
          repository.updateExecution(current.execution.executionId, { status: 'stopping' }, { fence: current.fence });
        }
      }
      return repository.updateCommand(admitted.commandId, { state: pinned && (subtree || external) ? 'queued' : 'settled', held: false, result: {
        disposition: current && pinned && !agentsOnly ? 'stopping' : 'settled', stopRequested: Boolean(current && pinned && !agentsOnly),
        executionId: current && pinned && !agentsOnly ? current.execution.executionId : null,
      } });
    });
    if (pinned && current && !agentsOnly) current.controller.abort(new ChatContractError('ownership_conflict', 'Conversation stopped'));
    announce(requested);
    if (pinned && (subtree || external)) await drainControls(input.chatId);
    return receipt(repository.getCommand(commandId));
  }
  async function applyControls(chatId) {
    const controls = queued(chatId).filter((record) => !record.held && record.effectiveCommand.kind === 'stop' && record.captured.stopPinned);
    for (const record of controls) {
      let result = { ...record.result };
      try {
        if (record.captured.externalOwner && !result.externalStopDispatched) {
          if (typeof stopExternalOwner !== 'function') return false;
          const response = await stopExternalOwner({ chatId, commandId: record.commandId, owner: record.captured.externalOwner,
            requestedAt: record.command.requestedAt });
          if (!response || typeof response.stopRequested !== 'boolean') failure('internal_error', 'Legacy stop adapter did not confirm its bound owner');
          result = { ...result, externalStopDispatched: true, stopRequested: response.stopRequested };
          repository.updateCommand(record.commandId, { result });
        }
        if (['tree', 'agents'].includes(record.effectiveCommand.scope) && !result.subtreeStopDispatched) {
          if (typeof cancelTree !== 'function') return false;
          await cancelTree({ chatId, commandId: record.commandId, cancellationEpoch: record.captured.cancellationEpoch,
            throughPosition: record.position, record });
          result.subtreeStopDispatched = true;
        }
      } catch (error) {
        announce(repository.updateCommand(record.commandId, { state: 'queued', error: publicError(error) }));
        return false;
      }
      announce(repository.updateCommand(record.commandId, { state: 'settled', result: {
        ...result, disposition: 'settled',
      } }));
    }
    return true;
  }
  function drainControls(chatId) {
    const current = controlDrains.get(chatId); if (current) return current;
    const promise = applyControls(chatId);
    controlDrains.set(chatId, promise);
    promise.finally(() => { if (controlDrains.get(chatId) === promise) controlDrains.delete(chatId); }).catch(() => {});
    return promise;
  }
  function consumeSteers(executionId, fence) {
    const entry = [...active.values()].find((value) => value.execution.executionId === executionId);
    if (!entry || entry.controller.signal.aborted) return null;
    const updates = [];
    const consumed = repository.atomic(() => {
      repository.assertFence(entry.command.chatId, fence);
      if (!same({ executionId: fence.executionId, ownerId: fence.ownerId, epoch: fence.epoch },
        { executionId: entry.fence.executionId, ownerId: entry.fence.ownerId, epoch: entry.fence.epoch })) {
        failure('ownership_conflict', 'Steering belongs to another execution');
      }
      const items = queued(entry.command.chatId).filter((row) => !row.held && row.executionId === executionId && row.effectiveCommand.kind === 'steer');
      const messages = [], rowIds = [];
      for (const record of items) {
        const command = record.effectiveCommand;
        const messageId = inputMessageId(command.commandId);
        const prior = repository.readMessageByIdentity(command.chatId, messageId)?.message;
        const createdAt = prior ? prior.createdAt : command.requestedAt;
        const message = { role: 'user', content: command.message, commandId: command.commandId,
          messageId, provenance: command.provenance, steer: true, ...(typeof createdAt === 'number' ? { createdAt } : {}),
          ...(command.images?.length ? { images: command.images } : {}), ...(command.fluid?.length ? { fluid: command.fluid } : {}) };
        const appended = repository.appendMessage(command.chatId, message, { fence, messageId, commandId: command.commandId });
        const updated = repository.updateCommand(command.commandId, { state: 'settled', messageId, result: { disposition: 'steered', executionId } });
        updates.push(updated); messages.push(message); rowIds.push(appended.rowId);
      }
      return { messages, rowIds };
    });
    if (entry.wake?.signal.aborted) entry.wake = new AbortController();
    for (const updated of updates) announce(updated);
    return consumed.messages.length ? consumed : null;
  }
  async function chooseHost(record, target, execution) {
    const required = execution?.result?.failure?.requiredCapabilities ?? record.captured.requiredCapabilities ?? [];
    for (const host of hosts.values()) {
      if (required.some((name) => !(host.capabilities ?? []).includes(name))) continue;
      if (typeof host.canRun === 'function' && !await host.canRun({ command: record.effectiveCommand, target, execution })) continue;
      return host;
    }
    return null;
  }
  function firstRunnable(chatId) {
    return repository.listCommands({ chatId, states: [...PENDING, 'running'], limit: 1000 })
      .find(record => !record.held && record.effectiveCommand.kind === 'send');
  }
  async function runExecution(entry) {
    const { command, execution, fence, host, controller } = entry;
    const chatId = command.chatId, executionId = execution.executionId;
    let result;
    try {
      try {
        if (!controller.signal.aborted) repository.markExecutionActivated(executionId, { fence });
        entry.wake = new AbortController();
        result = controller.signal.aborted ? { outcome: 'crashed', error: 'Conversation stopped' }
          : await host.execute({ command, execution, fence, signal: controller.signal,
            steerSignal: () => entry.wake.signal,
            takeSteers: () => consumeSteers(executionId, fence) });
        if (!result || !['pass', 'fail', 'blocked', 'no_report', 'crashed', 'timeout'].includes(result.outcome)) {
          result = { outcome: 'crashed', error: 'Execution host returned an invalid turn result' };
        }
      } catch (error) {
        result = { outcome: 'crashed', error: error instanceof ChatContractError ? error.message : 'Conversation execution failed',
          ...(error?.code === 'capability_unavailable' ? { failure: { waitingForHost: true, code: error.code } } : {}) };
      }
      if (controller.signal.aborted) result = { ...result, failure: { ...result.failure, stopped: true } };
      const unresolved = repository.listUnsettledToolInvocations(executionId);
      const recovery = unresolved.length > 0 || result?.failure?.recoveryRequired === true
        || repository.getExecution(executionId)?.status === 'recovery_required';
      if (recovery) result = { ...result, outcome: 'crashed', error: typeof result.error === 'string' && result.error.trim() ? result.error : 'A tool effect needs explicit recovery',
        failure: { ...result.failure, recoveryRequired: true } };
      const waiting = !controller.signal.aborted && result?.failure?.waitingForHost === true;
      const status = recovery ? 'recovery_required' : waiting ? 'waiting_for_host'
        : controller.signal.aborted ? 'stopped' : ['crashed', 'timeout'].includes(result?.outcome) ? 'failed' : 'completed';
      const updated = repository.atomic(() => {
        const settled = repository.updateExecution(executionId, { status, result }, { fence });
        if (settled.settledAt != null || status === 'recovery_required') {
          const input = repository.readMessageByIdentity(chatId, inputMessageId(command.commandId));
          if (input?.message.role === 'user') {
            repository.patchMessage(chatId, input.rowId, {
              workStatus: status,
              ...(settled.settledAt != null ? { workDurationMs: Math.max(0, settled.settledAt - (settled.activatedAt ?? settled.createdAt)) } : {}),
            }, { fence, expectedHash: input.rowHash });
          }
        }
        repository.requeueUnconsumedSteers(chatId, executionId, { held: controller.signal.aborted || recovery });
        const state = entry.taskOwned ? waiting ? 'waiting_for_host' : 'queued'
          : waiting ? 'waiting_for_host' : status === 'completed' ? 'settled' : status === 'stopped' ? 'cancelled' : 'failed';
        const updated = repository.updateCommand(command.commandId, { state,
          held: entry.taskOwned && (controller.signal.aborted || recovery),
          result: entry.taskOwned ? { ...result, disposition: 'task_pending', executionId } : result,
          error: recovery ? { code: 'recovery_required', message: result.error, retryable: false } : null });
        const title = updated.captured.titleUpdate;
        if (status === 'completed' && command.intent?.deferTitleUntilTurnEnd && title && repository.getChat(chatId).name === title.expectedName) {
          repository.configureChat(chatId, { name: title.name });
        }
        if (!recovery) repository.releaseLease(chatId, fence);
        return updated;
      });
      announce(updated, 'execution');
      return result;
    } finally {
      clearInterval(entry.renewal);
      entry.externalSignal?.removeEventListener('abort', entry.abort);
      controller.signal.removeEventListener('abort', entry.activateIfStopped);
      if (active.get(chatId) === entry) active.delete(chatId);
    }
  }
  async function reserveExecution(record, target, { task, signal } = {}) {
    const capturedScope = record.captured?.scope;
    const capturedProject = record.captured?.projectId ?? repository.getChatProjectId(record.chatId);
    if (capturedProject && capturedProject !== target.scope.projectId || capturedScope &&
      (capturedScope.workspaceId !== target.scope.workspaceId || capturedScope.canonicalKey !== target.scope.canonicalKey) ||
      record.captured?.checkoutIdentity && record.captured.checkoutIdentity !== target.checkoutIdentity) {
      const held = repository.atomic(() => {
        const fresh = repository.getCommand(record.commandId);
        return fresh && PENDING.includes(fresh.state) ? repository.updateCommand(record.commandId, { state: 'waiting_for_host', held: true,
          error: { code: 'workspace_denied', message: 'The original conversation checkout changed. Restore its registered checkout before resuming this input.', retryable: true } }) : null;
      });
      if (held) announce(held);
      return { deferred: true, reason: 'workspace_changed' };
    }
    const chatId = record.chatId;
    const deferred = reason => ({ deferred: true, reason });
    if (disposed || signal?.aborted) return deferred('stopping');
    const current = active.get(chatId);
    if (current) {
      if (task && current.command.commandId === record.commandId && current.execution.runId === task.runId
        && current.execution.attemptId === task.attemptId) return current.handle;
      return deferred('owned');
    }
    if (externallyOwned(chatId) || repository.getLease(chatId)?.state === 'active') return deferred('owned');
    if (repository.getLatestExecution(chatId)?.status === 'recovery_required') return deferred('recovering');
    const previous = record.executionId ? repository.getExecution(record.executionId) : null;
    const host = await chooseHost(record, target, previous);
    if (!host) return deferred('waiting_for_host');
    const priorAttempt = task ? repository.findAttemptExecution(task.runId, task.attemptId) : null;
    const executionId = task ? priorAttempt?.result?.failure?.unstartedReservation === true
      ? hashId('execution', record.commandId + ':' + task.runId + ':' + task.attemptId + ':' + id())
      : priorAttempt?.executionId ?? hashId('execution', record.commandId + ':' + task.runId + ':' + task.attemptId)
      : previous && !['completed', 'failed', 'stopped', 'recovery_required'].includes(previous.status)
        ? previous.executionId : hashId('execution', record.commandId + ':' + id());
    const existing = repository.getExecution(executionId);
    if (existing && ['completed', 'failed', 'stopped', 'recovery_required'].includes(existing.status)) return deferred('attempt_settled');
    const policy = record.captured.policy
      ? intersectChatPolicies(createChatPolicy(record.captured.policy), target.currentPolicy) : target.policy;
    if (!policy.capabilities.includes('execution.host')) return deferred('capability_unavailable');
    let fence, execution, accepted;
    repository.atomic(() => {
      const fresh = repository.getCommand(record.commandId);
      if (disposed || signal?.aborted) { accepted = deferred('stopping'); return; }
      if (active.has(chatId) || externallyOwned(chatId) || repository.getLease(chatId)?.state === 'active') { accepted = deferred('owned'); return; }
      if (repository.getLatestExecution(chatId)?.status === 'recovery_required') { accepted = deferred('recovering'); return; }
      if (hosts.get(host.id) !== host) { accepted = deferred('waiting_for_host'); return; }
      if (!fresh || fresh.revision !== record.revision || firstRunnable(chatId)?.commandId !== record.commandId) { accepted = deferred('command_changed'); return; }
      if (disposedDelivery(fresh)) {
        repository.updateCommand(fresh.commandId, { state: 'cancelled', result: { disposition: 'subscription_disposed' } });
        accepted = deferred('command_changed'); return;
      }
      if (task && fresh.runId && fresh.runId !== task.runId) failure('ownership_conflict', 'Command belongs to another task');
      repository.ensureManagedChat(chatId, { projectId: target.scope.projectId });
      if (record.effectiveCommand.provenance.actor === 'human') repository.setAutoResumeBlocked(chatId, false);
      execution = existing ?? repository.createExecution({ chatId, executionId, commandId: record.commandId, kind: host.kind,
        ...(task ? task : {}), captured: {
          ...record.captured, policy, scope: record.captured.scope ?? target.scope, projectId: record.captured.projectId ?? target.scope.projectId,
          cancellationEpoch: repository.getCancellationEpoch(chatId), modelSelection: record.effectiveCommand.modelSelection,
          profileReference: record.effectiveCommand.profileReference, hostId: host.id,
          ...(task ? { taskOwned: true, completionPolicy: record.captured.completionPolicy ?? { version: 1, kind: 'local_only' } } : {}),
        } });
      fence = repository.claimExecution({ chatId, executionId, ownerId: host.id, kind: host.kind, leaseMs });
      execution = repository.getExecution(executionId);
      accepted = repository.updateCommand(record.commandId, { state: 'running', executionId,
        ...(task ? { runId: task.runId } : {}), messageId: inputMessageId(record.commandId), error: null });
    });
    if (accepted?.deferred) return accepted;
    const controller = new AbortController();
    let resolveFinished, rejectFinished;
    const finished = new Promise((resolve, reject) => { resolveFinished = resolve; rejectFinished = reject; });
    finished.catch(() => {});
    const entry = { command: record.effectiveCommand, execution, fence, host, controller, taskOwned: Boolean(task),
      externalSignal: signal, activated: false, finished };
    const activate = () => {
      if (!entry.activated) {
        entry.activated = true;
        void runExecution(entry).then(resolveFinished, rejectFinished);
      }
      return finished;
    };
    entry.activateIfStopped = () => { if (!entry.activated) void activate(); };
    entry.abort = () => controller.abort(signal?.reason ?? new ChatContractError('ownership_conflict', 'Conversation stopped'));
    entry.handle = { chatId, commandId: record.commandId, ...(task ? task : {}), executionId,
      activate, stop: () => controller.abort(new ChatContractError('ownership_conflict', 'Conversation stopped')), finished };
    active.set(chatId, entry);
    controller.signal.addEventListener('abort', entry.activateIfStopped, { once: true });
    signal?.addEventListener('abort', entry.abort, { once: true });
    entry.renewal = setInterval(() => {
      try { repository.renewLease(chatId, fence, leaseMs); }
      catch (error) { controller.abort(error); }
    }, Math.max(10, Math.floor(leaseMs / 3)));
    entry.renewal.unref?.();
    announce(accepted, 'execution');
    if (signal?.aborted) entry.abort();
    return entry.handle;
  }
  async function startAdmittedChildTask(input) {
    fields(input, ['commandId', 'runId', 'attemptId', 'signal']);
    for (const key of ['commandId', 'runId', 'attemptId']) checked(validateChatId(input[key]));
    if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) failure('invalid_request', 'Invalid task cancellation signal');
    const record = repository.getCommand(input.commandId);
    if (!record) failure('command_not_found', 'Task command does not exist');
    if (['settled', 'failed', 'cancelled'].includes(record.state) || record.held) return { deferred: true, reason: 'command_settled_or_held' };
    const target = await context.resolveTarget(record.chatId);
    if (!target.chat.agentConversation || target.chat.agentConversation.capabilities?.canSend === false) {
      failure('policy_denied', 'Only a persistent delegated conversation may reserve a task attempt');
    }
    if (record.runId && record.runId !== input.runId) failure('ownership_conflict', 'Command belongs to another task');
    return reserveExecution(record, target, { task: { runId: input.runId, attemptId: input.attemptId }, signal: input.signal });
  }
  function settleChildTask({ commandId, runId, result, error } = {}) {
    let unchanged = false;
    checked(validateChatId(commandId)); checked(validateChatId(runId));
    const terminal = checked(validateChatTaskResult(result));
    const state = terminal.status === 'completed' ? 'settled' : terminal.status === 'cancelled' ? 'cancelled' : 'failed';
    const issue = error === undefined ? null : checked(validateChatError(error));
    const settled = repository.atomic(() => {
      const record = repository.getCommand(commandId);
      if (!record) failure('command_not_found', 'Task command does not exist');
      // Published receipts outlive deleted child shells and their relations.
      // Exact replay needs no new authority and must not schedule that chat.
      if (record.runId === runId && terminal.runId === runId && terminal.childChatId === record.chatId
        && record.state === state
        && same(record.result, terminal) && same(record.error, issue)) { unchanged = true; return record; }
      const relation = repository.getRelation(record.chatId);
      const mismatches = Object.entries({ relation: !!relation, commandRun: record.runId === runId, resultRun: terminal.runId === runId,
        child: terminal.childChatId === record.chatId, journalOwner: terminal.journalOwnerId === relation?.journalOwnerId })
        .filter(([, matches]) => !matches).map(([field]) => field);
      if (mismatches.length) throw new ChatContractError('ownership_conflict', 'Task publication does not match the admitted child command (' + mismatches.join(', ') + ')', { path: 'task.publication' });
      if (['settled', 'cancelled'].includes(record.state) && ['steered', 'removed'].includes(record.result?.disposition)) { unchanged = true; return record; }
      if (!['settled', 'failed', 'cancelled'].includes(record.state) && (active.has(record.chatId)
        || repository.getLease(record.chatId)?.state === 'active')) failure('ownership_conflict', 'Task execution must settle before terminal publication');
      if (terminal.executionId) {
        const execution = repository.getExecution(terminal.executionId);
        if (!execution || execution.chatId !== record.chatId || execution.runId !== runId
          || (terminal.attemptId && execution.attemptId !== terminal.attemptId)) failure('ownership_conflict', 'Task result references another execution');
      }
      return repository.updateCommand(commandId, { state, result: terminal, error: issue, held: false });
    });
    if (!unchanged) { announce(settled, 'execution'); schedule(settled.chatId); }
    return receipt(settled);
  }
  async function pump(chatId) {
    while (!disposed) {
      if (!await drainControls(chatId) || active.has(chatId) || externallyOwned(chatId)) return;
      const pending = firstRunnable(chatId);
      if (!pending) return;
      let target;
      try { target = await context.resolveTarget(chatId); }
      catch (error) {
        announce(repository.updateCommand(pending.commandId, { state: 'failed', error: publicError(error) })); continue;
      }
      if (disposedDelivery(pending)) {
        announce(repository.updateCommand(pending.commandId, { state: 'cancelled', result: { disposition: 'subscription_disposed' } })); continue;
      }
      if (target.chat.agentConversation) {
        if (typeof admitChildTask !== 'function') {
          if (pending.state !== 'waiting_for_host') announce(repository.updateCommand(pending.commandId, { state: 'waiting_for_host',
            error: { code: 'capability_unavailable', message: 'The agent task scheduler is unavailable', retryable: true } }));
        } else {
          const task = await admitChildTask({ record: pending, target });
          if (task?.runId) {
            const current = repository.getCommand(pending.commandId);
            if (current.runId && current.runId !== task.runId) failure('ownership_conflict', 'Command already belongs to another task');
            if (!current.runId) repository.updateCommand(current.commandId, { runId: task.runId });
          }
        }
        return;
      }
      // A chat that also lives in another app starts from what was said there, and waits its turn.
      if (!await beforeTurn(chatId)) return;
      const reservation = await reserveExecution(pending, target);
      if (reservation.deferred) {
        if (reservation.reason === 'command_changed') continue;
        if (reservation.reason === 'workspace_changed') return;
        if (['waiting_for_host', 'capability_unavailable'].includes(reservation.reason) && pending.state !== 'waiting_for_host') {
          announce(repository.updateCommand(pending.commandId, { state: 'waiting_for_host',
            ...(reservation.reason === 'capability_unavailable' ? { error: { code: 'capability_unavailable',
              message: 'This execution configuration is currently disabled', retryable: true } } : {}) }));
        }
        return;
      }
      const result = await reservation.activate();
      if (result.failure?.waitingForHost || result.failure?.recoveryRequired) return;
    }
  }
  function kick(chatId) {
    checked(validateChatId(chatId));
    const current = pumps.get(chatId);
    if (current) { requestedPumps.add(chatId); return current; }
    const promise = Promise.resolve().then(async () => {
      do { requestedPumps.delete(chatId); await pump(chatId); }
      while (!disposed && requestedPumps.delete(chatId));
    }).finally(() => { if (pumps.get(chatId) === promise) pumps.delete(chatId); });
    pumps.set(chatId, promise); backgroundErrors.delete(chatId);
    promise.catch((error) => {
      backgroundErrors.set(chatId, error);
      emit({ type: 'execution_error', chatId, status: 'recovery_required' });
      onError(error);
    }).catch(() => {});
    return promise;
  }
  const ordinaryRoot = createOrdinaryRootAdmission({ repository, context, enabled, ordinaryFeature, now, requireCaller, producer,
    keyFor, provenance, selectionFor, captureProfile, captureNativeSelection, defaultOrdinaryModel,
    captureWorkspacePreparation, admitWorkspacePreparation, admitCausality, emit, announce, schedule, leadCreation });
  const retryAssignedWorktree = (caller, input, signal) => serialized(input.chatId, async () => {
    requireCaller(caller);
    enabled(caller);
    if (typeof retryWorkspacePreparation !== 'function') failure('capability_unavailable', 'Worktree retry is unavailable on this host');
    const target = await context.resolveTarget(input.chatId, { workspaceRecovery: true });
    const source = await context.resolveTarget(caller.chatId);
    requireCaller(caller);
    enabled(caller);
    signal?.throwIfAborted();
    assertChatToolAllowed(caller.policy, 'chat_retry_worktree', { chat_id: input.chatId }, { currentPolicy: source.policy });
    const assignment = ordinaryRoot.ordinaryAssignment(caller, source, target, 'retry');
    if (!assignment) failure('policy_denied', 'Only the assigned chat’s Full access manager may retry this worktree');
    const setup = repository.getChat(input.chatId).workspacePreparation;
    const first = repository.getCommand(assignment.commandId);
    if (setup?.intent?.id !== input.expectedIntentId || setup.status !== 'pending' && !['failed', 'cancelled'].includes(setup.status) ||
        !['failed', 'cancelled'].includes(first?.state)) {
      failure('stale_revision', 'Retry requires the currently failed or cancelled setup. Read the chat and check its state.');
    }
    try { await retryWorkspacePreparation({ ...input, signal }); }
    catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof ChatContractError) && error?.name !== 'AbortError') throw error;
      const latest = repository.getChat(input.chatId).workspacePreparation;
      if (latest?.intent?.id === input.expectedIntentId && ['failed', 'cancelled'].includes(latest.status)) {
        return { chatId: input.chatId, commandId: assignment.commandId, status: latest.status };
      }
      throw error;
    }
    return { chatId: input.chatId, commandId: assignment.commandId, status: 'ready' };
  });
  const service = {
    async replayAgentAction(caller, operation, input) {
      requireCaller(caller);
      if (caller.actor !== 'agent' || !['send', 'stop'].includes(operation)) failure('caller_denied', 'Invalid agent receipt request');
      const key = keyFor(input);
      const prior = await replay(caller, input, key, hashChatPayload(input));
      if (!prior) return null;
      if (operation === 'stop' && PENDING.includes(prior.state)) await drainControls(input.chatId);
      return receipt(repository.getCommand(prior.commandId), true);
    },
    ...ordinaryRoot, retryAssignedWorktree,
    describeOrdinaryAction, verifyOrdinaryAction,
    leadAuthority: (caller, source, target) => leadAuthority(caller, source, target),
    siblingAuthority,
    send, configure, fork, rewriteHistory, compactHistory, chooseWorkspace, recoverMissingWorktree, admitLegacyCompletion, stop, startAdmittedChildTask, settleChildTask,
    stopExecution(executionId) {
      checked(validateChatId(executionId));
      const entry = [...active.values()].find(value => value.execution.executionId === executionId);
      if (!entry) return false;
      entry.controller.abort(new ChatContractError('ownership_conflict', 'Conversation stopped'));
      return true;
    },
    waitExecution(executionId) {
      checked(validateChatId(executionId));
      const entry = [...active.values()].find(value => value.execution.executionId === executionId);
      return entry?.finished ?? Promise.resolve(repository.getExecution(executionId)?.result);
    },
    editQueued: (caller, input) => control(caller, input, 'edit_queued'),
    removeQueued: (caller, input) => control(caller, input, 'remove_queued'),
    pushQueued: (caller, input) => control(caller, input, 'push_queued'),
    async readCommand(caller, commandId) {
      const record = repository.getCommand(commandId); if (!record) failure('command_not_found', 'Command does not exist');
      const target = await authorize(caller, record.chatId, 'read');
      if (ordinaryPeer(caller, target)) failure('policy_denied', 'Use the confirmed chat read or wait tools for another ordinary chat');
      return { ...receipt(record), command: record.command, effectiveCommand: record.effectiveCommand,
        ...(['settled', 'failed', 'cancelled'].includes(record.state) ? {
          assistantFinal: record.executionId ? repository.readExecutionFinalAssistant(record.executionId) : '',
        } : {}) };
    },
    async status(caller, chatId) {
      const target = await authorize(caller, chatId, 'read');
      if (ordinaryPeer(caller, target)) failure('policy_denied', 'Use the confirmed chat read or wait tools for another ordinary chat');
      const source = repository.getChat(chatId);
      const executionId = active.get(chatId)?.execution.executionId ?? source.agentExecution?.executionId;
      const execution = executionId ? repository.getExecution(executionId)
        : source.chatCommandVersion !== 1 ? repository.getLatestExecution(chatId) : null;
      return { chat: { id: source.id, name: source.name, workspacePath: source.workspacePath,
        workspacePreparation: source.workspacePreparation ?? null, worktreeRoot: source.worktreeRoot,
        worktreeEnabled: source.worktreeEnabled, worktreeSetupRequired: source.worktreeSetupRequired,
        revision: source.revision,
        providerId: source.providerId, modelId: source.modelId, modeId: source.modeId,
        messageCount: source.messageCount, lastMessageAt: source.lastMessageAt,
        ...(source.agentConversation ? { agentConversation: source.agentConversation } : {}),
        ...(source.chatCommandVersion ? { chatCommandVersion: source.chatCommandVersion } : {}) },
        execution: execution ? { executionId: execution.executionId, commandId: execution.commandId, runId: execution.runId,
          status: execution.status, createdAt: execution.createdAt, updatedAt: execution.updatedAt, settledAt: execution.settledAt } : null,
        pending: queued(chatId).map((record) => ({ ...receipt(record), kind: record.effectiveCommand.kind,
          preview: record.effectiveCommand.message?.slice(0, 240) ?? '' })) };
    },
    registerHost(host) {
      if (disposed || !host || !['server', 'renderer', 'cli', 'scheduler'].includes(host.kind) || typeof host.execute !== 'function') {
        throw new TypeError('A server-registered execution host is required');
      }
      checked(validateChatId(host.id));
      if (hosts.has(host.id)) failure('ownership_conflict', 'Execution host is already registered');
      hosts.set(host.id, host);
      for (const chatId of new Set(repository.listCommands({ states: PENDING, limit: 1000 }).map((record) => record.chatId))) schedule(chatId);
      return () => { if (hosts.get(host.id) === host) hosts.delete(host.id); };
    },
    kick, consumeSteers, drainControls,
    canResumeQuestionExecution,
    ownsExecution(executionId) { return [...active.values()].some(entry => entry.execution.executionId === executionId); },
    async idle(chatId) {
      while (true) {
        const pending = (chatId ? [pumps.get(chatId), admissions.get(chatId), controlDrains.get(chatId)]
          : [...pumps.values(), ...admissions.values(), ...controlDrains.values()]).filter(Boolean);
        for (const [observer, owner] of commandObservers) if (!chatId || owner === chatId) pending.push(observer);
        if (!pending.length) break;
        await Promise.all(pending);
      }
      const errors = chatId ? [backgroundErrors.get(chatId)] : [...backgroundErrors.values()];
      if (errors.find(Boolean)) throw errors.find(Boolean);
    },
    async recoverExecutions(verifyQuiescence) {
      if (typeof verifyQuiescence !== 'function') throw new TypeError('Runtime quiescence verifier is required');
      const recovered = [];
      for (const execution of repository.listExecutions({ statuses: [...ACTIVE, 'queued', 'waiting_for_host', 'stopping', 'recovery_required'], limit: 1000 })) {
        if (active.has(execution.chatId)) continue;
        const lease = repository.getLease(execution.chatId);
        if (!lease || lease.executionId !== execution.executionId || lease.state !== 'active') continue;
        const evidence = await verifyQuiescence(execution, lease);
        if (!evidence?.verified) continue;
        const result = repository.recoverExecution(execution.executionId, { fence: lease, quiescence: evidence });
        recovered.push(result);
        if (execution.commandId) {
          const command = repository.getCommand(execution.commandId);
          if (command && !['settled', 'failed', 'cancelled'].includes(command.state)) {
            const taskOwned = Boolean(execution.captured?.taskOwned || execution.runId && repository.getRelation(execution.chatId));
            announce(repository.updateCommand(command.commandId, { state: taskOwned ? 'queued' : 'failed',
              ...(taskOwned ? { held: result.status === 'recovery_required' } : {}), error: {
              code: result.status === 'recovery_required' ? 'recovery_required' : 'capability_unavailable',
              message: result.status === 'recovery_required' ? 'A tool effect needs explicit recovery' : 'Execution was interrupted; its committed conversation is preserved',
              retryable: false,
            } }));
          }
        }
      }
      return recovered;
    },
    notifyExecution(event) {
      const entry = active.get(event.chatId);
      if (entry?.execution.executionId === event.executionId) emit({ type: 'execution', chatId: event.chatId, executionId: event.executionId, status: event.status });
    },
    async dispose() {
      disposed = true;
      for (const entry of active.values()) entry.controller.abort(new Error('Conversation host is shutting down'));
      while (true) {
        const pending = [...pumps.values(), ...admissions.values(), ...controlDrains.values(), ...commandObservers.keys(),
          ...[...active.values()].map(entry => entry.finished)];
        if (!pending.length) break;
        await Promise.allSettled(pending);
      }
      hosts.clear();
    },
  };
  return service;
}
