import { createHash } from 'node:crypto';
import { createChatRepository } from './repository.js';
import { createChatContext } from './context.js';
import { createChatCommandService } from './service.js';
import { createChatPresentation } from './presentation.js';
import { createChatRequestService } from './requests.js';
import { createServerChatExecutionHost } from './execution-host.js';
import { createChatHostCapabilities } from './host-capabilities.js';
import { prepareChatExecution, resolveChatPolicyInput, captureChatProfile, captureChatTurnIntent } from './preparation.js';
import { createChatTaskDelivery } from './task-delivery.js';
import { createLeadStore, createLeadDelivery, leadWatchAuthority, leadSiblingAuthority, assertLeadCanStartWork, withoutLeadClamp } from './lead.js';
import { createLinkedChats } from '../chat-import/linked.js';
import { createLeadSharing } from './lead-sharing.js';
import { createChatCausality } from './causality.js';
import { createChatQuestionRecovery } from './question-recovery.js';
import { createChatCheckpointCoordinator } from './checkpoints.js';
import { createChatNativeExecution } from './native-execution.js';
import { resolveChatFolders } from './workspace-folders.js';
import { subscribeNativePolicyChanges } from './native-policy-monitor.js';
import { getMinnowHome } from '../config/home.js';
import { readConfigJson } from '../config/store.js';
import { getAgentCliProviderConfig } from '../providers/store.js';
import { createChatWorkspacePreparation } from './workspace-preparation.js';
import { createChatRecovery } from './recovery.js';
import { createLegacyResultDelivery } from './legacy-result-delivery.js';
import { setProductionCanonicalDelivery } from '../sub-agents/runtime.js';
import { observePersistentAgentTurn } from './task-bridge.js';
import { createChatRunnerDeps } from './runner-deps.js';
import { resolveAgentModelSelection } from './model-selection.js';
import { executeConversationTool } from './conversation-tools.js';
import { isLeadRepoUpdate, leadNames } from './lead-catalog.js';
import { injectLeadQuestions } from './lead-questions.js';
import { isHumanTurn } from './ordinary-consent.js';
import { createInProcessToolDispatch } from '../runner/tool-dispatch.js';
import { createChatPolicy, intersectChatPolicies, assertChatToolAllowed, chatFilesystemCeiling, ChatPolicyError, isChatToolDenial } from './policy.js';
import { getChatPermissionGrants } from './permission-grants.js';
import { assertCallerCanTarget, assertExecutionCaller, createChatCaller } from './caller.js';
import { ChatContractError } from './contracts.js';
import { leadHost as connectedComputers, startLeadExchange } from '../computers/lead-exchange.js';
import { listGenerationStates } from '../generations/store.js';

const normalStatuses = ['running', 'loading_model'];
const terminalTools = new Set(['execute_command', 'run_javascript', 'run_python']);
/**
 * How long an interrupted call's own process may keep running before recovery
 * stops it. Nothing will ever read its result, and while it runs the chat and
 * its checkout stay locked. The grace lets a short command (a commit, an
 * install) finish instead of being cut off mid-write.
 */
export const INTERRUPTED_RUN_GRACE_MS = 60_000;
const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 40);
let productionFactory, production, productionPromise;
export function setProductionChatRuntimeFactory(factory) { productionFactory = factory; production = undefined; productionPromise = undefined; }
export function peekProductionChatRuntime() { return production; }
export function publishProductionChatRuntime(runtime) { production = runtime; }
export function getProductionChatRuntime() {
  if (!productionFactory) throw new ChatContractError('capability_unavailable', 'The conversation runtime is not configured');
  productionPromise ??= Promise.resolve().then(productionFactory).then(runtime => { production = runtime; return runtime; }).catch(error => { productionPromise = undefined; throw error; });
  return productionPromise;
}

/** One production command service and host, shared by every transport. */
export function createProductionChatRuntime({ turns, stopExternalOwner, repository = createChatRepository(),
  preparationAdapters, modelAdapters, prepare = prepareChatExecution, createRunnerDeps = createChatRunnerDeps,
  generations = listGenerationStates, enableChatWorktree, now = Date.now,
  leadHost = connectedComputers } = {}) {
  let ready = false, taskAdapter, taskDelivery, causality, questionRecovery, leadDelivery, leadExchange;
  const leads = createLeadStore(repository.getDatabase(), { now });
  const stricterClamp = (a, b) => [a, b].includes('read-only') ? 'read-only' : [a, b].includes('plans') ? 'plans' : 'lead';
  let removeLegacyDelivery;
  let releaseReady;
  const startupReady = new Promise(resolve => { releaseReady = resolve; });
  async function awaitReady({ signal }) {
    if (ready) return;
    signal.throwIfAborted();
    let abort;
    try { await Promise.race([startupReady, new Promise((_, reject) => {
      abort = () => reject(signal.reason ?? new DOMException('Stopped', 'AbortError'));
      signal.addEventListener('abort', abort, { once: true });
    })]); } finally { if (abort) signal.removeEventListener('abort', abort); }
  }
  preparationAdapters = {
    readTranscript: async chatId => repository.readTranscript(chatId),
    readProfile: async reference => repository.getProfile(reference.profileId, reference.profileVersion),
    ...preparationAdapters,
  };
  const legacyContexts = new Map();
  const legacyCallers = new WeakSet();
  const requestNotifications = new Set();
  const executionWaits = new Map();
  const toolHandlers = new Map();
  const recoveryTimers = new Map();
  const manualRecovery = new Map();
  /** executionId → when its interrupted processes were first seen still running. */
  const interruptedRunsSeen = new Map();
  let disposing = false;
  const resolvePolicyInput = (chat, scope, registry) => resolveChatPolicyInput(chat, scope, {
    adapters: preparationAdapters,
    workspaceIds: registry.entries.filter(row => row.projectId === scope.projectId && !row.revoked).map(row => row.workspaceId),
  });
  const context = createChatContext({ repository, resolvePolicyInput });
  function assertExecutionScope(execution, target, prepared) {
    const captured = execution.captured ?? {}, scope = captured.scope;
    const checkoutIdentity = prepared?.checkoutIdentity ?? captured.checkoutIdentity;
    if (captured.projectId && captured.projectId !== target.scope.projectId || scope &&
      (scope.workspaceId !== target.scope.workspaceId || scope.canonicalKey !== target.scope.canonicalKey) ||
      checkoutIdentity && checkoutIdentity !== target.checkoutIdentity) {
      throw new ChatContractError('workspace_denied', 'The original execution checkout changed; this operation cannot use a replacement project');
    }
    return target;
  }
  const presentation = createChatPresentation({ repository,
    needsManualRecovery: (chatId, executionId) => {
      if (manualRecovery.get(chatId) === executionId) return true;
      // Interrupted work this process did not record itself (another boot,
      // an import) still needs a reconciler, or the chat waits forever.
      if (ready) scheduleInterruptedRecovery(chatId);
      return false;
    } });
  const requests = createChatRequestService({ repository,
    assertLegacyOwner: caller => isExternalExecutionActive(caller),
    authorizeResponse(request, input) {
      if (input?.caller?.actor !== 'human' || input.target?.chat.id !== request.chatId) return false;
      assertCallerCanTarget(input.caller, input.target, { operation: 'respond', currentPolicy: input.target.currentPolicy, registry: input.target.registry });
      return true;
    },
    onChange: request => {
      if (repository.getChatProjectId(request.chatId)) { presentation.changed(request.chatId); return; }
      const notification = context.resolveTarget(request.chatId).then(target => presentation.externalRequestChanged({
        chatId: request.chatId, projectId: target.scope.projectId,
      }));
      requestNotifications.add(notification);
      notification.finally(() => requestNotifications.delete(notification)).catch(() => {});
      return notification;
    },
  });
  const capabilities = createChatHostCapabilities({ repository,
    resolveProject: async input => {
      const target = await context.resolveTarget(input.chatId);
      return { projectId: target.scope.projectId, workspaceRoot: target.scope.canonicalKey };
    },
    beforeDispatch: async input => {
      const { assertChatToolAllowed } = await import('./policy.js');
      const target = await context.resolveTarget(input.chatId);
      const execution = repository.getExecution(input.executionId);
      if (!execution) throw new ChatContractError('ownership_conflict', 'The host tool execution is no longer available');
      assertExecutionScope(execution, target, input.prepared);
      assertChatToolAllowed(input.prepared.policy, input.name, input.args, { currentPolicy: target.currentPolicy, approvalGranted: true });
    },
    onChange: input => presentation.changed(input.chatId),
  });
  const getExternalOwner = chatId => {
    const setup = repository.getLease(chatId);
    if (setup?.ownerId === 'workspace-setup' && setup.state === 'active') {
      return { ownerId: setup.ownerId, executionId: setup.executionId };
    }
    const current = turns?.listLegacy?.().find(row => row.chatId === chatId) ?? turns?.list?.().find(row => row.chatId === chatId && row.hostId !== 'minnow-server');
    return current ? { ownerId: current.ownerId } : null;
  };
  const isExternalExecutionActive = caller => {
    const entry = legacyContexts.get(caller.executionId);
    return legacyCallers.has(caller) && entry?.caller === caller && entry.chatId === caller.chatId &&
      getExternalOwner(caller.chatId)?.ownerId === entry.ownerId && repository.getCancellationEpoch(caller.chatId) === entry.cancellationEpoch;
  };
  function expireLegacyOwner(chatId, ownerId, state = 'cancelled') {
    for (const entry of legacyContexts.values()) {
      if (entry.chatId === chatId && entry.ownerId === ownerId) requests.expireExecution(entry.executionId, chatId, state);
    }
  }
  const workspacePreparation = createChatWorkspacePreparation({ repository, context, enableWorktree: enableChatWorktree,
    onChange: chatId => presentation.changed(chatId) });
  const linkedChats = createLinkedChats({ repository, onChange: chatId => presentation.changed(chatId), kick: chatId => service.kick(chatId).catch(() => {}) });
  const service = createChatCommandService({ repository, context,
    defaultOrdinaryModel: async () => {
      const saved = await readConfigJson('default-model.json');
      const value = typeof saved?.value === 'string' ? saved.value.trim() : '';
      const separator = value.indexOf('\u001f');
      if (separator > 0 && separator < value.length - 1) {
        return { providerId: value.slice(0, separator), modelId: value.slice(separator + 1) };
      }
      if (value) throw new ChatContractError('invalid_request', 'The remembered model has no provider identity; choose a provider and model explicitly');
      return undefined;
    },
    captureNativeSelection: async selection => {
      if (selection.providerId !== 'codex-cli') return { version: 1, requestedMode: 'minnow', effectiveMode: 'minnow' };
      const provider = await getAgentCliProviderConfig('codex');
      const requested = provider.profile?.agentCli?.nativeCodingTools === true;
      return { version: 1, requestedMode: requested ? 'native' : 'minnow', effectiveMode: requested ? 'native' : 'minnow',
        providerId: selection.providerId, modelId: selection.modelId, cliVersion: '0.166.0', networkAccess: 'off' };
    },
    captureWorkspacePreparation: (target, options) => workspacePreparation.capture(target, undefined, options),
    admitWorkspacePreparation: (chatId, intent) => workspacePreparation.admit(chatId, intent),
    applyWorkspaceChoice: (caller, input) => workspacePreparation.applyChoice(caller, input),
    retryWorkspacePreparation: input => workspacePreparation.retry(input),
    detachMissingWorktree: workspacePreparation.detachMissingWorktree,
    canResumeQuestionExecution: executionId => questionRecovery?.canResume(repository.getExecution(executionId)) === true,
    admitCausality: input => causality.admit(input),
    hasExternalOwner: chatId => Boolean(getExternalOwner(chatId)) || generations().some(row => row.chatId === chatId &&
      ['pending', 'streaming'].includes(row.status) && repository.getLease(chatId)?.ownerId !== 'minnow-server'),
    getExternalOwner,
    stopExternalOwner: async input => {
      if (input.owner.ownerId === 'workspace-setup') {
        return { stopRequested: workspacePreparation.stopRetry(input.chatId, input.owner.executionId) };
      }
      if (typeof stopExternalOwner !== 'function') throw new ChatContractError('capability_unavailable', 'The renderer Stop adapter is unavailable');
      expireLegacyOwner(input.chatId, input.owner.ownerId);
      return stopExternalOwner(input);
    },
    isExternalExecutionActive,
    captureTurnIntent: (intent, chat, message) =>
      captureChatTurnIntent(intent, chat, message, { adapters: preparationAdapters }),
    // The workspace Lead: /lead's instructions and clamp on every turn of that chat.
    captureRoleIntent: async ({ chat, turnIntent, message }) => {
      if (!leads.getLeadRole(chat.id)) return null;
      let role;
      try {
        role = await captureChatTurnIntent({ version: 1, skill: { id: 'lead', source: 'pinned' } }, chat, message, { adapters: preparationAdapters });
      } catch (error) {
        // Without its instructions the Lead still never edits: keep the clamp.
        console.warn('[lead] /lead instructions unavailable:', error.message);
        role = { intent: { version: 1 }, skillBody: null, uiDesigner: null, turnClamp: 'lead' };
      }
      if (!turnIntent) return role;
      return { ...turnIntent, skillBody: [role.skillBody, turnIntent.skillBody].filter(Boolean).join('\n\n') || turnIntent.skillBody,
        turnClamp: stricterClamp(turnIntent.turnClamp, 'lead') };
    },
    leadAuthority: (caller, source, target) => leadWatchAuthority(leads, caller, source, target),
    siblingAuthority: (caller, source, target) => leadSiblingAuthority(leads, repository, context, caller, source, target),
    beforeLeadWork: ({ caller, source, target, sibling }) => {
      if (sibling) assertLeadCanStartWork(repository.getDatabase(), leads, sibling.leadChatId, target.chat.id);
      if (caller.actor === 'agent' && leadWatchAuthority(leads, caller, source, target)) {
        assertLeadCanStartWork(repository.getDatabase(), leads, caller.chatId, target.chat.id);
      }
    },
    leadCreation: {
      leadFor(caller, source) {
        if (caller.actor !== 'agent' || leads.getLeadRole(caller.chatId)?.projectId !== source.scope.projectId) return null;
        return {
          withoutClamp: withoutLeadClamp,
          assertCanStartWork: () => assertLeadCanStartWork(repository.getDatabase(), leads, caller.chatId),
          watch: input => leads.putWatch({ ...input, leadChatId: caller.chatId }),
        };
      },
    },
    captureProfile: async ({ target, selection }) => ({
      profileId: 'profile-' + digest(target.chat.id), profileVersion: 1,
      // Once a selection holds the thinking choice, the row only echoes the last
      // turn. Capturing it too would keep "Off" in force after a later change.
      snapshot: await captureChatProfile(target.profile || selection?.options?.thinkingMode
        ? { ...target.chat, thinkingMode: undefined } : target.chat, target.scope, { adapters: preparationAdapters,
        workspaceIds: target.currentPolicy.workspaceIds, modelSelection: selection }),
    }),
    resolveModelSelection: ({ target, selection, input, resolveCliDefaults }) => resolveAgentModelSelection({ target: selection, resolveCliDefaults, unverifiedThinking: true }, {
      adapters: modelAdapters, workspacePath: target.scope.canonicalKey,
      ...(input.images?.length ? { request: { messages: [{ role: 'user', content: input.images.map(image => ({ type: 'image_url', image_url: { url: image.dataUrl } })) }] } } : {}),
    }),
    admitChildTask: input => taskAdapter ? taskAdapter.admitChildTask(input) : { ready: false },
    cancelTree: input => {
      if (!taskAdapter) throw new ChatContractError('capability_unavailable', 'The task cancellation adapter is unavailable');
      return taskAdapter.cancelTree(input);
    },
    onCommand: record => taskAdapter?.onCommand?.(record),
    beforeTurn: chatId => linkedChats.beforeTurn(chatId),
    onEvent: event => {
      presentation.onServiceEvent(event);
      linkedChats.onServiceEvent(event);
      taskDelivery?.onServiceEvent(event);
      leadDelivery?.onServiceEvent(event);
      runtime.leadSharing?.poke();
      if (ready && ['execution', 'execution_error'].includes(event.type) && repository.getLatestExecution(event.chatId)?.status === 'recovery_required') {
        scheduleInterruptedRecovery(event.chatId);
      }
    },
  });
  const checkpoints = createChatCheckpointCoordinator({ repository,
    onInterruptedWork: chatId => { if (ready) scheduleInterruptedRecovery(chatId); } });
  const host = createServerChatExecutionHost({ repository, requestService: requests,
    prepareNativeExecution: async ({ execution, fence, prepared, checkpoint, signal, resolveCurrentPolicy }) => {
      const selection = execution.captured.nativeExecution;
      if (selection.providerId !== prepared.model.providerId || selection.modelId !== prepared.model.id) throw new ChatContractError('capability_unavailable', 'The accepted native model cannot resolve to another provider/model.');
      const target = assertExecutionScope(execution, await context.resolveTarget(execution.chatId), prepared);
      return createChatNativeExecution({ repository, checkpoint, capturedPolicy: prepared.policy, resolveCurrentPolicy,
        subscribePolicyChanges: onInvalidate => subscribeNativePolicyChanges({ home: getMinnowHome(), cwd: prepared.cwd, providerId: prepared.model.providerId, onInvalidate }),
        chatId: execution.chatId, executionId: execution.executionId, fence, cwd: prepared.cwd, workspaceId: target.scope.workspaceId,
        resolveFolders: () => resolveChatFolders(repository.getChat(execution.chatId)),
        providerId: prepared.model.providerId, modelId: prepared.model.id, cliVersion: selection.cliVersion,
        requestedNative: true, signal });
    },
    // Only native CLI execution takes Git snapshots: its baseline proves what
    // the CLI's own writers changed. Minnow's own tools need the intent row only.
    prepareCheckpoint: input => checkpoints.prepare({ ...input,
      snapshots: repository.getExecution(input.executionId)?.captured?.nativeExecution?.requestedMode === 'native' }),
    prepareWorkspace: input => workspacePreparation.prepare(input),
    hydrateRecoveredQuestions: input => questionRecovery?.hydrate(input), beforeInference: awaitReady,
    prepareExecution: async input => {
      const prepared = await prepare(input, { resolveTarget: async (chatId, options) =>
        assertExecutionScope(input.execution, await context.resolveTarget(chatId, options)), adapters: preparationAdapters,
        modelAdapters, createRunnerDeps });
      await injectLeadQuestions(runtime, input, prepared);
      prepared.runOptions = { ...prepared.runOptions, injectReportTool: input.execution.captured?.completionPolicy?.kind === 'wake_delegator',
        nudgeToolUse: false, finalizeStructuredOutcome: false };
      prepared.hostToolNames = (prepared.hostToolNames ?? []).filter(name => !['set_chat_mode', 'create_chat_with_mode', 'propose_mode_switch', 'todo_write'].includes(name) && !toolHandlers.has(name));
      return prepared;
    },
    resolveCurrentPolicy: async input => assertExecutionScope(input.execution, await context.resolveTarget(input.command.chatId), input.prepared).policy,
    executeHostTool: input => capabilities.executeHostTool(input),
    onEvent: event => { presentation.onEvent(event); observePersistentAgentTurn(event); taskDelivery?.onHostEvent(event); },
    onStatus: event => { service.notifyExecution(event); presentation.changed(event.chatId); },
    createToolDispatch: async (prepared, executionContext) => {
      const { command, execution, fence, signal, runtimeOwner } = executionContext;
      const base = createInProcessToolDispatch({ cwd: prepared.cwd, workspaceFolders: () => resolveChatFolders(repository.getChat(command.chatId)), modeId: prepared.policy.modeId,
        permissionLevel: prepared.policy.permissionLevel, turnClamp: prepared.policy.turnClamp,
        allowedToolNames: Object.keys(prepared.policy.toolPermissions), runtimeOwner, activityChatId: command.chatId,
        filesystemAccessCeiling: chatFilesystemCeiling(prepared.policy, { isolated: true }), shellSandboxMode: prepared.policy.shellSandboxMode });
      return { ...base, execute: async (name, args, toolContext) => {
        if (toolHandlers.has(name)) return toolHandlers.get(name)({ name, args, toolContext, ...executionContext, prepared, context, service, repository });
        const target = assertExecutionScope(execution, await context.resolveTarget(command.chatId), prepared);
        const policy = intersectChatPolicies(prepared.policy, target.policy);
        const leadUpdate = isLeadRepoUpdate(command);
        try {
          assertChatToolAllowed(prepared.policy, name, args ?? {}, { currentPolicy: target.policy, leadUpdate, approvalGranted: toolContext?.approvalGranted === true,
            workspaceRoot: prepared.cwd, workspaceFolders: target.workspaceFolders, grants: getChatPermissionGrants(command.chatId) });
        } catch (error) {
          if (isChatToolDenial(error) || (error instanceof ChatPolicyError && error.reason === 'approval_required')) {
            return { content: `Error: ${error.message}`, isError: true };
          }
          throw error;
        }
        if (leadNames.has(name)) {
          const { executeLeadRepo } = await import('./lead-repo.js');
          return executeLeadRepo(name, args, { cwd: prepared.cwd, signal, authorize: async () => {
            const current = assertExecutionScope(execution, await context.resolveTarget(command.chatId), prepared);
            repository.assertFence(command.chatId, fence);
            signal.throwIfAborted();
            if ((!isHumanTurn(command) && !leadUpdate) || execution.commandId !== command.commandId ||
                leads.getLeadRole(command.chatId)?.projectId !== current.scope.projectId ||
                !policy.workspaceIds.includes(current.scope.workspaceId) || !current.policy.workspaceIds.includes(current.scope.workspaceId)) {
              throw new ChatContractError('policy_denied', 'This checkout requires the current workspace Lead on a human turn or verified chat update');
            }
            assertChatToolAllowed(prepared.policy, name, args, { currentPolicy: current.policy, leadUpdate,
              workspaceRoot: prepared.cwd, approvalGranted: toolContext?.approvalGranted === true });
          } });
        }
        if (name === 'todo_write' && leads.getLeadRole(command.chatId)) return { content: 'Error: the Lead keeps no todo list. Track work in Issues.' };
        if (name === 'todo_write' || name === 'propose_mode_switch') return executeConversationTool(name, args, {
          repository, requests, execution, fence, prepared, signal, toolCallId: toolContext?.toolCallId,
          currentPolicy: policy, onChange: chatId => presentation.changed(chatId), onStatus: event => service.notifyExecution(event),
        });
        const dispatch = createInProcessToolDispatch({ cwd: prepared.cwd, workspaceFolders: target.workspaceFolders, modeId: policy.modeId,
          permissionLevel: policy.permissionLevel, turnClamp: policy.turnClamp,
          allowedToolNames: Object.keys(policy.toolPermissions), runtimeOwner, activityChatId: command.chatId,
          // A delegated chat in its own checkout must never edit its parent's, whatever is approved.
          filesystemAccessCeiling: chatFilesystemCeiling(policy, { isolated: target.chat.agentConversation?.origin === 'delegated' && Boolean(target.chat.worktreeRoot) }), shellSandboxMode: policy.shellSandboxMode,
          interactiveApproval: toolContext?.approvalGranted === true });
        if (terminalTools.has(name)) {
          return dispatch.execute(name, { ...args, chatId: command.chatId, toolCallId: toolContext.toolCallId }, { ...toolContext, signal });
        }
        if (name !== 'wait') return dispatch.execute(name, args, { ...toolContext, signal });
        repository.updateExecution(execution.executionId, { status: 'waiting' }, { fence });
        service.notifyExecution({ chatId: command.chatId, executionId: execution.executionId, status: 'waiting' });
        presentation.changed(command.chatId);
        try { return await dispatch.execute(name, args, { ...toolContext, signal }); }
        finally {
          if (!signal.aborted) repository.updateExecution(execution.executionId, { status: 'running' }, { fence });
          presentation.changed(command.chatId);
        }
      } };
    },
  });
  const unregisterHost = service.registerHost({ id: 'minnow-server', kind: 'server', supportsSteer: true,
    canRun: ({ execution }) => ready || questionRecovery?.canResume(execution) === true, execute: input => host.execute(input) });
  const isRecoveryIdle = execution => !disposing && !service.ownsExecution(execution.executionId)
    && !host.hasPendingEffects(execution.executionId) && !runtime.hasExternalExecution(execution.chatId);

  async function reconcileInterruptedExecution(chatId) {
    const execution = repository.getLatestExecution(chatId);
    if (execution?.status !== 'recovery_required') return;
    if (!isRecoveryIdle(execution)) return 'waiting';
    const runs = await runtime.listInterruptedRuns(chatId);
    if (runs.length) {
      const seen = interruptedRunsSeen.get(execution.executionId) ?? interruptedRunsSeen.set(execution.executionId, now()).get(execution.executionId);
      if (now() - seen >= INTERRUPTED_RUN_GRACE_MS) await stopInterruptedRuns(execution, runs);
      return 'waiting';
    }
    interruptedRunsSeen.delete(execution.executionId);
    if (disposing) return;
    const current = repository.getLatestExecution(chatId);
    if (current?.status !== 'recovery_required') return;
    if (current.executionId !== execution.executionId) return 'waiting';
    const review = repository.inspectRecovery(chatId);
    if (review.executionId !== execution.executionId) return;
    // Local tool promises and tracked terminal runs have stopped. Native
    // regions and dispatched renderer tools without receipts need their own
    // quiescence evidence. Closing a connection cannot establish it.
    if (execution.captured?.nativeExecution?.requestedMode === 'native' ||
        review.checkpoints.some(checkpoint => checkpoint.checkpointId.startsWith('native-')) ||
        review.operations.some(op => !op.receiptId && (op.dispatchedToHost || /^(?:mcp__|plugin__)/.test(op.toolName)))) {
      if (manualRecovery.get(chatId) !== execution.executionId) {
        manualRecovery.set(chatId, execution.executionId);
        presentation.changed(chatId);
      }
      return;
    }
    if (!isRecoveryIdle(execution)) return 'waiting';
    const quiescence = { verified: true, source: 'server/idle-execution-and-terminal', checkedAt: Date.now() };
    repository.retireInterruptedExecution(chatId, { executionId: execution.executionId, revision: review.revision,
      clientRequestId: 'auto-recovery-' + digest(execution.executionId) }, isRecoveryIdle, { quiescence });
    presentation.changed(chatId);
    try {
      if (execution.runId) await taskDelivery.reconcileRemovedTask(execution);
    } finally {
      if (ready) void service.kick(chatId).catch(() => {});
    }
  }

  async function stopInterruptedRuns(execution, runs) {
    const { stopActiveRun, killProcessTree } = await import('../terminal-runner.js');
    for (const run of runs) {
      console.warn(`[chats] stopping interrupted command after ${INTERRUPTED_RUN_GRACE_MS / 1000}s so ${execution.chatId} can recover: ${String(run.command).slice(0, 120)}`);
      try {
        // A run from a previous server process can only be reached by pid.
        if (run.orphaned) {
          if (!run.pid) continue;
          killProcessTree({ pid: run.pid });
          // SIGTERM can be ignored; the next pass must not find it again.
          setTimeout(() => {
            for (const target of [-run.pid, run.pid]) { try { process.kill(target, 'SIGKILL'); } catch { /* gone */ } }
          }, 3000).unref?.();
        }
        else await stopActiveRun(run.runId, { graceMs: 2000 });
      } catch (error) { console.error('[chats] could not stop interrupted command:', error.message); }
    }
  }

  async function tryInterruptedRecovery(chatId) {
    try { return await reconcileInterruptedExecution(chatId); }
    catch (error) {
      console.error('[chats] interrupted work reconciliation failed:', error.message);
      return 'waiting';
    }
  }

  function scheduleInterruptedRecovery(chatId, delay = 0) {
    if (disposing || recoveryTimers.has(chatId)) return;
    const timer = setTimeout(async () => {
      const result = await tryInterruptedRecovery(chatId);
      recoveryTimers.delete(chatId);
      if (result === 'waiting') scheduleInterruptedRecovery(chatId, 1000);
    }, delay);
    timer.unref?.();
    recoveryTimers.set(chatId, timer);
  }

  const runtime = { repository, context, service, requests, capabilities, presentation, host, resolvePolicyInput, workspacePreparation, linkedChats,
    hasPendingRecoveryEffects: host.hasPendingEffects,
    clearManualRecovery: chatId => manualRecovery.delete(chatId),
    async beginChatWait(input) {
      const release = await causality.beforeWait(input);
      const execution = repository.getExecution(input.caller.executionId);
      const fence = execution ? repository.getLease(input.caller.chatId) : null;
      let group = execution ? executionWaits.get(execution.executionId) : null;
      try {
        if (execution && fence?.executionId === execution.executionId) {
          if (group) group.count++;
          else {
            group = { count: 1, restore: execution.status === 'running', executionId: execution.executionId, chatId: execution.chatId, fence };
            if (group.restore) {
              repository.updateExecution(execution.executionId, { status: 'waiting_for_agents' }, { fence });
              service.notifyExecution({ chatId: execution.chatId, executionId: execution.executionId, status: 'waiting_for_agents' });
              presentation.changed(execution.chatId);
            }
            executionWaits.set(execution.executionId, group);
          }
        }
      } catch (error) { release?.(); throw error; }
      let released = false;
      return () => {
        if (released) return; released = true;
        release?.();
        if (!group || --group.count > 0) return;
        executionWaits.delete(group.executionId);
        if (!group.restore) return;
        try {
          if (repository.getExecution(group.executionId)?.status !== 'waiting_for_agents') return;
          repository.updateExecution(group.executionId, { status: 'running' }, { fence: group.fence });
          service.notifyExecution({ chatId: group.chatId, executionId: group.executionId, status: 'running' });
          presentation.changed(group.chatId);
        } catch { /* Stop or ownership settlement superseded the waiting state. */ }
      };
    },
    isExternalExecutionActive(caller) {
      try { assertExecutionCaller(caller); return isExternalExecutionActive(caller); } catch { return false; }
    },
    async hasRunningRecoveryCommand(chatId) {
      return (await runtime.listInterruptedRuns(chatId)).length > 0;
    },
    /** Terminal runs started by the interrupted execution's unsettled calls. */
    async listInterruptedRuns(chatId) {
      const { listKnownActiveRuns } = await import('../terminal-runner.js');
      const execution = repository.getLatestExecution(chatId);
      const interruptedCalls = execution?.status === 'recovery_required'
        ? new Set(repository.listUnsettledToolInvocations(execution.executionId).filter(op => terminalTools.has(op.toolName)).map(op => op.toolCallId))
        : new Set();
      if (!interruptedCalls.size) return [];
      // Only the interrupted calls' own processes matter. A dev server or
      // watcher an earlier, settled call started on purpose may run for days;
      // waiting on it would hold the chat and its checkout forever.
      return (await listKnownActiveRuns({ source: 'agent' })).filter(run => run.startedAt >= (execution?.createdAt ?? 0) &&
        (run.toolCallId ? interruptedCalls.has(run.toolCallId) : run.chatId === chatId));
    },
    hasExternalExecution: chatId => Boolean(getExternalOwner(chatId))
      || generations().some(row => row.chatId === chatId && ['pending', 'streaming'].includes(row.status)),
    isExecutionCallerActive(caller) {
      try {
        assertExecutionCaller(caller);
        const execution = repository.getExecution(caller.executionId);
        if (!execution) return isExternalExecutionActive(caller);
        const lease = repository.getLease(caller.chatId);
        if (execution.chatId !== caller.chatId || !['running', 'waiting', 'loading_model', 'waiting_for_model', 'waiting_for_host', 'waiting_for_agents', 'waiting_for_input', 'waiting_for_approval'].includes(execution.status) || lease?.executionId !== caller.executionId) return false;
        repository.assertFence(caller.chatId, lease);
        return execution.captured?.cancellationEpoch === undefined || execution.captured.cancellationEpoch === repository.getCancellationEpoch(caller.chatId);
      } catch { return false; }
    },
    getSourceModelSelection(caller, target) {
      const inherited = repository.getExecution(caller.executionId)?.captured?.modelSelection ?? legacyContexts.get(caller.executionId)?.modelSelection;
      return inherited ?? target.profile?.snapshot?.modelSelection ?? { providerId: target.chat.providerId, modelId: target.chat.modelId };
    },
    resolveModelSelection: (input, options = {}) => resolveAgentModelSelection(input, { adapters: modelAdapters, ...options }),
    setTaskAdapter(adapter) { taskAdapter = adapter; },
    setToolHandler(name, handler) { toolHandlers.set(name, handler); return () => toolHandlers.delete(name); },
    listTurns() { return repository.listExecutions({ statuses: normalStatuses, limit: 1000 }).map(row => ({ chatId: row.chatId, ownerId: 'minnow-server', hostId: 'minnow-server', executionId: row.executionId })); },
    async legacyCaller({ chatId, ownerId }) {
      const current = getExternalOwner(chatId);
      if (!current || current.ownerId !== ownerId) throw new ChatContractError('caller_not_active', 'The sending renderer no longer owns this chat');
      const sourceEpoch = turns?.getCancellationEpoch?.(chatId, ownerId) ?? repository.getCancellationEpoch(chatId);
      if (sourceEpoch !== repository.getCancellationEpoch(chatId)) throw new ChatContractError('caller_not_active', 'This renderer turn was stopped before delegation');
      const target = await context.resolveTarget(chatId);
      const executionId = `renderer-${digest(chatId + ':' + ownerId)}`;
      let entry = legacyContexts.get(executionId);
      if (!entry) {
        if (legacyContexts.size >= 1024) throw new ChatContractError('queue_full', 'Too many renderer turns are awaiting legacy settlement');
        const caller = createChatCaller({ actor: 'agent', ingress: 'tool', chatId, executionId, executionActive: true,
          scope: target.scope, policy: target.policy });
        legacyCallers.add(caller);
        const modelSelection = turns?.getModelSelection?.(chatId, ownerId) ?? target.profile?.snapshot?.modelSelection ?? {
          providerId: target.chat.providerId, modelId: target.chat.modelId,
          ...(target.chat.reasoningEffort ? { options: { reasoningEffort: target.chat.reasoningEffort } } : {}),
        };
        entry = { caller, chatId, ownerId, executionId, modelSelection, cancellationEpoch: sourceEpoch };
        legacyContexts.set(executionId, entry);
      }
      // Legacy history remains writable until that renderer flushes and releases
      // its existing lease. Only subsequent service-owned work marks it managed.
      return { caller: entry.caller, target, execution: { executionId, chatId, kind: 'renderer', captured: { policy: entry.caller.policy } } };
    },
    renewLegacy() {},
    releaseLegacy(chatId, ownerId) {
      expireLegacyOwner(chatId, ownerId);
      for (const [executionId, entry] of legacyContexts) if (entry.chatId === chatId && entry.ownerId === ownerId) legacyContexts.delete(executionId);
      taskDelivery?.onLegacyReleased(chatId);
      void service.kick(chatId).catch(error => console.error('[chats] deferred input failed:', error.message));
    },
    async start() {
      checkpoints.recoverInterrupted();
      await runtime.recovery.run({ reason: 'startup' });
      ready = true;
      releaseReady();
      removeLegacyDelivery?.();
      removeLegacyDelivery = setProductionCanonicalDelivery(runtime.legacyResultDelivery.deliver);
      await taskDelivery.start();
      await leadDelivery.start();
      leadExchange = startLeadExchange(leadSharing, leadHost);
      runtime.leadExchange = leadExchange;
      for (const chatId of new Set(repository.listCommands({ states: ['accepted', 'queued', 'waiting_for_host'], limit: 1000 }).map(row => row.chatId))) void service.kick(chatId).catch(() => {});
    },
    async dispose() {
      disposing = true;
      leadExchange?.stop(); leadSharing.dispose();
      for (const timer of recoveryTimers.values()) clearTimeout(timer);
      recoveryTimers.clear();
      ready = false; removeLegacyDelivery?.(); await runtime.legacyResultDelivery.dispose();
      linkedChats.dispose(); causality.dispose(); unregisterHost(); await taskDelivery.dispose(); await leadDelivery.dispose();
      for (const entry of legacyContexts.values()) requests.expireExecution(entry.executionId, entry.chatId, 'expired');
      await service.dispose(); await Promise.allSettled([...requestNotifications]);
      legacyContexts.clear(); executionWaits.clear(); capabilities.dispose?.(); presentation.dispose();
    },
  };
  causality = createChatCausality({ repository, isCallerActive: runtime.isExecutionCallerActive });
  runtime.causality = causality;
  runtime.legacyResultDelivery = createLegacyResultDelivery({ repository, context, service, isReady: () => ready,
    isBusy: chatId => runtime.hasExternalExecution(chatId) || repository.getLease(chatId)?.state === 'active',
    onChange: chatId => presentation.changed(chatId) });
  questionRecovery = createChatQuestionRecovery({ repository, requests, onChange: chatId => presentation.changed(chatId),
    validateBoundary: async execution => {
      const target = assertExecutionScope(execution, await context.resolveTarget(execution.chatId));
      const policy = execution.captured?.policy ? createChatPolicy(execution.captured.policy) : target.policy;
      assertChatToolAllowed(policy, 'ask_question', {}, { currentPolicy: target.currentPolicy, approvalGranted: true });
      return target.currentPolicy.capabilities.includes('execution.host');
    },
    verifyQuiescence: execution => !service.ownsExecution(execution.executionId) && !getExternalOwner(execution.chatId) &&
      !generations().some(row => row.chatId === execution.chatId && ['pending', 'streaming'].includes(row.status))
      ? { verified: true, source: 'server-start/question-hosts-and-generations-quiescent', checkedAt: Date.now() } : null });
  runtime.questionRecovery = questionRecovery;
  taskDelivery = createChatTaskDelivery({ repository, context, service, isReady: () => ready,
    isRecipientBusy: chatId => Boolean(getExternalOwner(chatId)) || repository.getLease(chatId)?.state === 'active'
      || generations().some(row => row.chatId === chatId && ['pending', 'streaming'].includes(row.status)),
    isSourceActive: ({ chatId, executionId }) => {
      const entry = legacyContexts.get(executionId);
      return entry?.chatId === chatId && getExternalOwner(chatId)?.ownerId === entry.ownerId
        && repository.getCancellationEpoch(chatId) === entry.cancellationEpoch;
    },
    onChange: chatId => presentation.changed(chatId),
  });
  runtime.taskDelivery = taskDelivery;
  const leadSharing = createLeadSharing({ repository, context, service, requests, leads, causality, workspacePreparation, host: leadHost, now,
    onChats: chatId => { presentation.changed(chatId); leadDelivery?.onServiceEvent(); } });
  runtime.leadSharing = leadSharing;
  leadDelivery = createLeadDelivery({ repository, context, service, store: leads, sharing: leadSharing, isReady: () => ready,
    isRecipientBusy: chatId => Boolean(getExternalOwner(chatId)) || repository.getLease(chatId)?.state === 'active'
      || generations().some(row => row.chatId === chatId && ['pending', 'streaming'].includes(row.status)),
    onChange: chatId => presentation.changed(chatId) });
  runtime.leads = leads;
  runtime.leadDelivery = leadDelivery;
  runtime.recovery = createChatRecovery({ repository, service, requests, taskDelivery,
    getTaskAdapter: () => taskAdapter,
    beforeExecutionRecovery: input => runtime.questionRecovery?.beforeExecutionRecovery(input),
    async reconcileInterruptedWork(chatIds) {
      const executions = chatIds ? chatIds.map(chatId => repository.getLatestExecution(chatId)).filter(execution => execution?.status === 'recovery_required')
        : repository.listExecutions({ statuses: ['recovery_required'], limit: 1000 });
      for (const { chatId } of executions) {
        if (await tryInterruptedRecovery(chatId) === 'waiting') scheduleInterruptedRecovery(chatId, 1000);
      }
    },
    // Timeout alone never establishes effect quiescence. Only this process can
    // verify that its execution hosts and model streams do not own the lease.
    verifyQuiescence: execution => !service.ownsExecution(execution.executionId) && !getExternalOwner(execution.chatId) &&
      !generations().some(row => row.chatId === execution.chatId && ['pending', 'streaming'].includes(row.status))
      ? { verified: true, source: 'server-start/hosts-and-generations-quiescent', checkedAt: Date.now() } : null,
  });
  return runtime;
}
