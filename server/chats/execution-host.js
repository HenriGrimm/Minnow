import { createHash } from 'node:crypto';
import { runTurn } from '../runner/run-turn.js';
import { createInProcessToolDispatch } from '../runner/tool-dispatch.js';
import { ChatContractError, validateChatCommand } from './contracts.js';
import { assertChatPolicy, assertChatToolAllowed, chatFilesystemCeiling, ChatPolicyError, classifyChatToolCall, isChatToolDenial } from './policy.js';
import { addChatPermissionGrant, getChatPermissionGrants } from './permission-grants.js';
import { createChatTranscriptStore } from './transcript-store.js';
import { createChatRequestService } from './requests.js';
import { isLeadRepoUpdate } from './lead-catalog.js';
import { isHostToolNotStartedError } from './host-capabilities.js';
import { createChatUsage } from './usage.js';
import { isHumanTurn } from './ordinary-consent.js';
import { createRunnerTiming, createRunnerTimingJournal } from '../runner/timing.js';
import { CHECKPOINT_COORDINATION_TOOLS } from './checkpoints.js';
import { resolveChatFolders } from './workspace-folders.js';
import { mutationRoots } from '../workspace/mutation-roots.js';
import { mutatesCheckout } from '../runtime/tools-middleware.js';
import { releaseAgentBrowser } from '../browser-agent-api.js';
import { validateAskQuestionArgs } from '../../src/lib/ask-question.mjs';
import { grantKeysFor } from '../../src/lib/permissions.mjs';
import { networkTargetsForCall } from '../network/egress.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 48);
// Live policy resolves reuse one result for this long (a burst of calls in one
// round). An approval wait always resolves fresh; settings changes apply after it.
const LIVE_POLICY_REUSE_MS = 500;
export const chatInputMessageId = commandId => commandId.length <= 154 ? `input-${commandId}`
  : `input-${createHash('sha256').update(commandId).digest('hex')}`;
const errorText = error => error instanceof Error ? error.message : String(error);
const toolError = error => ({ content: `Error: ${errorText(error)}`, isError: true });
const crash = (error, failure = {}) => ({ outcome: 'crashed', error: errorText(error), failure });
const present = (callback, payload) => {
  try { callback?.(payload)?.catch?.(() => {}); } catch { /* Viewers never own execution. */ }
};
const answerDecision = answer => (typeof answer === 'string' ? answer : answer?.decision);
const approvedOnce = answer => ['allow_once', 'allow_chat'].includes(answerDecision(answer));
const denialNote = answer => (typeof answer?.feedback === 'string' ? answer.feedback.trim().slice(0, 2000) : '');

/**
 * A server owner around the shared runner. Preparation is injected by the
 * production prompt/context adapter; there is deliberately no fallback prompt.
 * The command service owns admission, lease renewal, terminal settlement and
 * recovery. This owner never takes over an expired lease.
 */
export function createServerChatExecutionHost({
  repository, prepareExecution, resolveCurrentPolicy, createToolDispatch, executeHostTool,
  requestService, authorizeResponse, onEvent, onStatus, hydrateRecoveredQuestions, beforeInference, prepareCheckpoint, prepareWorkspace, prepareNativeExecution, now = Date.now,
} = {}) {
  if (!repository || typeof prepareExecution !== 'function' || typeof resolveCurrentPolicy !== 'function') {
    throw new TypeError('A chat host requires its repository, production preparation and live policy resolver');
  }
  const requests = requestService ?? createChatRequestService({ repository, authorizeResponse, now });
  const active = new Set();
  const pendingEffects = new Map();

  return {
    supportsSteer: true,
    requests,
    hasPendingEffects: executionId => pendingEffects.has(executionId),
    async execute({ command, execution, fence, signal, steerSignal, takeSteers, onEvent: observe } = {}) {
      let checked = validateChatCommand(command);
      if (!checked.ok) return crash(new ChatContractError(checked.error.code, checked.error.message), checked.error);
      command = checked.value;
      if (command.kind !== 'send' || command.chatId !== execution?.chatId || execution.executionId !== fence?.executionId) {
        return crash('Chat execution and input identities do not match', { code: 'ownership_conflict' });
      }
      if (active.has(execution.executionId)) return crash('Chat execution is already active in this host', { code: 'ownership_conflict' });
      const chatId = command.chatId, executionId = execution.executionId;
      const timings = createRunnerTimingJournal();
      const observeTiming = event => {
        timings.record({ ...event, correlationId: executionId });
        const payload = { chatId, executionId, event: { ...event, correlationId: executionId } };
        present(onEvent, payload);
        present(observe, payload);
      };
      const timing = createRunnerTiming(observeTiming);
      const hostStarted = timing.start();
      const abort = new AbortController();
      const combinedSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
      let recoveryError = null;
      let effectsStarted = 0;
      let runtimeOwner;
      let checkpoint;
      let nativeExecution;
      const status = value => {
        repository.updateExecution(executionId, { status: value }, { fence });
        present(onStatus, { chatId, executionId, status: value });
      };
      const recovery = error => {
        recoveryError ??= error;
        abort.abort(error);
        return error;
      };
      const waitForHuman = async (input, waitSignal = combinedSignal, returnRequest = false) => {
        repository.assertFence(chatId, fence);
        const request = requests.open({ ...input, chatId, executionId, fence });
        status(input.kind === 'approval' ? 'waiting_for_approval' : 'waiting_for_input');
        const waiting = timing.start();
        try {
          const answer = await requests.wait(request.requestId, { signal: waitSignal });
          return returnRequest ? request.requestId : answer;
        } finally {
          timing.end('human_wait', waiting, { category: 'human_wait' });
          if (!combinedSignal.aborted && ['waiting_for_approval', 'waiting_for_input'].includes(repository.getExecution(executionId)?.status)) status('running');
        }
      };

      active.add(executionId);
      try {
        repository.assertFence(chatId, fence);
        const currentExecution = repository.getExecution(executionId);
        if (currentExecution?.status === 'recovery_required') {
          throw recovery(new ChatContractError('recovery_required', 'This execution needs explicit reconciliation before it can continue'));
        }
        if (!currentExecution || ['completed', 'failed', 'stopped'].includes(currentExecution.status)) {
          throw new ChatContractError('ownership_conflict', 'This execution is no longer active');
        }
        if (repository.listUnsettledToolInvocations(executionId).length) {
          throw recovery(new ChatContractError('recovery_required', 'An earlier tool effect has no durable result; verify it before continuing'));
        }
        if (prepareWorkspace) {
          const workspaceStarted = timing.start();
          try {
            const binding = await prepareWorkspace({ command, execution, fence, signal: combinedSignal });
            execution = binding.execution;
          } finally { timing.end('workspace_preparation', workspaceStarted, { category: 'preparation' }); }
        }
        const inputId = chatInputMessageId(command.commandId);
        const priorInput = repository.readMessageByIdentity(chatId, inputId)?.message;
        const createdAt = priorInput ? priorInput.createdAt : command.requestedAt;
        const input = { role: 'user', content: command.message, commandId: command.commandId, provenance: command.provenance,
          ...(typeof createdAt === 'number' ? { createdAt } : {}),
          ...(command.intent?.issue ? { issue: command.intent.issue } : {}),
          ...(command.intent?.codeMap ? { codeMap: command.intent.codeMap } : {}),
          ...(command.intent?.suppressUserEcho ? { hiddenFromTranscript: true } : {}),
          ...(command.images?.length ? { images: command.images } : {}),
          ...(command.fluid?.length ? { fluid: command.fluid } : {}) };
        repository.appendMessage(chatId, input, { fence, commandId: command.commandId, messageId: inputId });
        if (combinedSignal.aborted) return crash(combinedSignal.reason ?? 'Stopped', { code: 'execution_stopped', stopped: true });
        const preparationStarted = timing.start();
        let prepared;
        try { prepared = await prepareExecution({ command, execution, fence, signal: combinedSignal }); }
        finally { timing.end('preparation', preparationStarted, { category: 'preparation' }); }
        if (prepared?.waitingForHost === true || prepared?.missingCapabilities?.length) {
          return crash(prepared.reason ?? 'This execution needs a connected host with the required capabilities', {
            code: 'capability_unavailable', waitingForHost: true,
            requiredCapabilities: prepared.requiredCapabilities ?? prepared.missingCapabilities ?? [],
          });
        }
        if (!prepared?.deps || !prepared.model?.id || !prepared.model?.providerId || !Array.isArray(prepared.tools) ||
            typeof prepared.systemPrompt !== 'string' || !prepared.systemPrompt.trim() || typeof prepared.cwd !== 'string' || !prepared.cwd.trim()) {
          throw new ChatContractError('capability_unavailable', 'Production chat preparation is incomplete');
        }
        const policy = assertChatPolicy(prepared.policy);
        if (prepareCheckpoint) checkpoint = await prepareCheckpoint({ chatId, executionId, cwd: prepared.cwd, fence,
          signal: combinedSignal, onTiming: (stage, duration) => timing.end(`checkpoint_${stage}`, timing.start() - duration, { category: 'checkpoint' }) });
        if (prepared.contextBodies) repository.setTranscriptMeta(chatId, { injectedContext: prepared.contextBodies }, { fence });
        const transcript = createChatTranscriptStore({ repository, chatId, fence, now });
        runtimeOwner = { chatId, runId: execution.runId ?? executionId, agentId: executionId };
        const dispatchContext = { command, execution, fence, signal: combinedSignal, runtimeOwner };
        if (hydrateRecoveredQuestions) await hydrateRecoveredQuestions({ execution, fence, transcript, signal: combinedSignal, status,
          assertAllowed: async () => assertChatToolAllowed(policy, 'ask_question', {}, {
            currentPolicy: typeof resolveCurrentPolicy === 'function' ? await resolveCurrentPolicy({ ...dispatchContext, prepared }) : policy, approvalGranted: true,
          }) });
        if (beforeInference) await beforeInference({ execution, signal: combinedSignal });
        // Read again for every call: a folder removed mid-turn loses access at the
        // next one, and one added from an approval card works straight away.
        const liveFolders = () => resolveChatFolders(repository.getChat(chatId));
        const dispatch = createToolDispatch
          ? await createToolDispatch(prepared, dispatchContext)
          : createInProcessToolDispatch({ cwd: prepared.cwd, workspaceFolders: liveFolders, modeId: policy.modeId,
            permissionLevel: policy.permissionLevel, turnClamp: policy.turnClamp,
            filesystemAccessCeiling: chatFilesystemCeiling(policy), shellSandboxMode: policy.shellSandboxMode,
            allowedToolNames: Object.keys(policy.toolPermissions).filter(name => policy.toolPermissions[name] !== 'off'),
            runtimeOwner, activityChatId: chatId });
        if (typeof dispatch?.execute !== 'function' || typeof dispatch.runHeadlessToolBatch !== 'function') {
          throw new ChatContractError('capability_unavailable', 'A real chat tool dispatcher is required');
        }
        const hostTools = new Set(prepared.hostToolNames ?? []);
        if (hostTools.size && typeof executeHostTool !== 'function') {
          return crash('This execution needs a connected host for its offered tools', {
            code: 'capability_unavailable', waitingForHost: true,
            requiredCapabilities: [...hostTools].map(name => `tool:${name}`),
          });
        }
        const runningCommands = new Set();
        const dispatchTool = async (name, args, ctx) => {
          present(onEvent, { chatId, executionId, event: { type: 'tool_dispatch', name, id: ctx.toolCallId } });
          const started = timing.start();
          if (!hostTools.has(name)) {
            if (name === 'execute_command' && !args.background && !args.stop) runningCommands.add(ctx.toolCallId);
            try { return await dispatch.execute(name, args, { ...ctx, signal: combinedSignal,
              // Wake only the wait. The batch still owns its result and the
              // runner consumes the correction after the tool rows commit.
              ...(name === 'chat_wait' && !nativeExecution && takeSteers && isHumanTurn(command)
                ? { waitSteer: steerSignal?.() } : {}),
              ...(['chat_create', 'chat_read', 'chat_wait', 'chat_send', 'chat_stop'].includes(name)
                ? { requestOrdinaryConfirmation: input => waitForHuman(input, combinedSignal, true) } : {}) }); }
            finally {
              runningCommands.delete(ctx.toolCallId);
              timing.end('external_tool_execution', started, { name, id: ctx.toolCallId, category: 'execution' });
            }
          }
          if (typeof executeHostTool !== 'function') {
            throw new ChatContractError('capability_unavailable', `Tool ${name} requires a connected execution host`);
          }
          status('waiting_for_host');
          try { return await executeHostTool({ name, args, ctx, chatId, executionId, fence, signal: combinedSignal, prepared,
            revalidate: () => checkTool(name, args, ctx.toolCallId, { fresh: true }) }); }
          finally {
            timing.end('host_wait', started, { name, id: ctx.toolCallId, category: 'host_wait' });
            if (!combinedSignal.aborted && repository.getExecution(executionId)?.status === 'waiting_for_host') status('running');
          }
        };
        // Resolving live policy verifies the checkout and project, which costs
        // Git processes. Calls in one burst (a parallel read batch, a write and
        // its admission) share one resolve. A human wait always resolves fresh.
        let livePolicyCache = null;
        const livePolicy = async ({ fresh = false } = {}) => {
          const now = performance.now();
          if (fresh || !livePolicyCache || now - livePolicyCache.at > LIVE_POLICY_REUSE_MS) {
            const pending = (async () => assertChatPolicy(await resolveCurrentPolicy({ ...dispatchContext, prepared })))();
            livePolicyCache = { at: now, pending };
            pending.catch(() => { if (livePolicyCache?.pending === pending) livePolicyCache = null; });
          }
          return livePolicyCache.pending;
        };
        if (execution.captured?.nativeExecution?.requestedMode === 'native') {
          if (typeof prepareNativeExecution !== 'function' || !checkpoint) throw new ChatContractError('capability_unavailable', 'This host cannot enforce the accepted native-tool selection. No fallback was started.');
          nativeExecution = await prepareNativeExecution({ command, execution, fence, prepared, checkpoint, signal: combinedSignal,
            resolveCurrentPolicy: livePolicy });
        }
        const runnerDeps = { ...prepared.deps,
          postChatCompletions: (provider, body, signal, options) => prepared.deps.postChatCompletions(provider, body,
            nativeExecution ? AbortSignal.any([signal, nativeExecution.signal]) : signal,
            { ...options, ...(nativeExecution ? { nativeExecution, fallbackRole: 'default', exactModel: true } : { minnowOnly: true }) }),
        };
        const approvals = new Map();
        const checkTool = async (name, args, toolCallId, { fresh = false } = {}) => {
          repository.assertFence(chatId, fence);
          const approvalKey = digest([name, args]);
          const gate = { workspaceRoot: prepared.cwd, workspaceFolders: liveFolders(), grants: getChatPermissionGrants(chatId),
            leadUpdate: isLeadRepoUpdate(command),
            // Where a fetched hostname really leads, so a name that resolves to this computer asks like localhost does.
            networkTargets: await networkTargetsForCall(name, args) };
          // These paths enforce their own exact-action approval at canonical admission.
          const exactConsent = name === 'chat_create' || ['chat_send', 'chat_stop', 'chat_answer'].includes(name)
            && typeof args.chat_id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(args.chat_id)
            && args.chat_id !== chatId && !repository.getRelation(args.chat_id);
          try { return assertChatToolAllowed(policy, name, args, { ...gate, currentPolicy: await livePolicy({ fresh }), approvalGranted: exactConsent || approvals.get(toolCallId) === approvalKey }); }
          catch (error) {
            if (error?.reason !== 'approval_required') throw error;
            const current = await livePolicy({ fresh: true });
            const action = classifyChatToolCall(current, name, args, gate);
            const answer = await waitForHuman({ toolCallId, kind: 'approval', title: action.title,
              presentation: { toolName: name, arguments: args, workspaceRoot: prepared.cwd, action, level: current.permissionLevel } });
            if (!approvedOnce(answer)) {
              const note = denialNote(answer);
              throw new ChatPolicyError('tool_denied', note
                ? `The user denied "${action.title}" and said: ${note}`
                : `The user denied "${action.title}". Do not retry or work around it; ask the user how to proceed.`);
            }
            if (answerDecision(answer) === 'allow_chat' && action.grant && action.risk !== 'high') for (const key of grantKeysFor(action)) addChatPermissionGrant(chatId, key);
            approvals.set(toolCallId, approvalKey);
            repository.assertFence(chatId, fence);
            return assertChatToolAllowed(policy, name, args, { ...gate, currentPolicy: await livePolicy({ fresh: true }), approvalGranted: true });
          }
        };
        const checkToolForDispatch = async (name, args, toolCallId, options) => {
          const policyStarted = timing.start();
          try { return { allowed: await checkTool(name, args, toolCallId, options) }; }
          catch (error) {
            if (!isChatToolDenial(error)) throw error;
            return { denial: toolError(error) };
          } finally { timing.end('tool_policy', policyStarted, { name, id: toolCallId, category: 'policy' }); }
        };
        const superseded = () => !nativeExecution && steerSignal?.().aborted;
        const notStarted = { content: 'Not started: the user sent a correction. Read the new input before deciding whether this action is still needed.' };
        const execute = async (name, rawArgs, ctx) => {
          if (combinedSignal.aborted) throw combinedSignal.reason ?? new DOMException('Stopped', 'AbortError');
          const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
          if (!ctx?.toolCallId) throw new ChatContractError('invalid_request', 'Durable tools require a tool call identity');
          if (superseded()) return notStarted;
          const detached = args.background === true || name === 'start_background_command' ||
            name === 'manage_dev_servers' && ['start', 'restart'].includes(args.action) ||
            name === 'action_run' && args.location === 'local';
          const { allowed, denial } = await checkToolForDispatch(name, args, ctx.toolCallId);
          if (denial) return denial;
          if (superseded()) return notStarted;
          // No intent exists until an adapter can own this exact call. A
          // connected adapter may wait for reconnection once the intent exists.
          if (hostTools.has(name) && typeof executeHostTool !== 'function') {
            const error = new ChatContractError('capability_unavailable', `Tool ${name} requires a connected execution host`);
            error.waitingForHost = true; error.requiredCapabilities = [`tool:${name}`];
            throw error;
          }
          const effect = allowed.policy.toolEffects[name] ?? 'unknown';
          if (effect === 'read') {
            try { return await dispatchTool(name, args, { ...ctx, approvalGranted: allowed.permission === 'ask' }); }
            catch (error) {
              if (isHostToolNotStartedError(error) && (isChatToolDenial(error) || error.hostUnavailable)) return toolError(error);
              throw error;
            }
          }
          const invoke = async (waited = false) => {
            // A real wait for the checkout lock must never preserve a stale
            // grant; admission straight after the check reuses it.
            let current = allowed;
            if (waited) {
              const rechecked = await checkToolForDispatch(name, args, ctx.toolCallId, { fresh: true });
              if (rechecked.denial) return rechecked.denial;
              current = rechecked.allowed;
            }
            if (superseded()) return notStarted;
            const invocationId = `tool-${digest([executionId, ctx.toolCallId])}`;
            let intent;
            try {
              intent = repository.recordToolIntent({ invocationId, chatId, executionId, toolCallId: ctx.toolCallId, toolName: name, input: args }, { fence });
            } catch (error) { throw recovery(error); }
            if (intent.replayed) {
              if (intent.state === 'settled') return intent.result;
              throw recovery(new ChatContractError('recovery_required', 'This tool effect has no confirmed result; it cannot be repeated'));
            }
            effectsStarted++;
            try {
              let committed = false;
              const result = await dispatchTool(name, args, { ...ctx, approvalGranted: current.permission === 'ask',
                ...(name === 'chat_create' ? { settleOrdinaryCreation: receipt => {
                  repository.settleToolInvocation(invocationId, { content: JSON.stringify(receipt) }, { fence });
                  committed = true;
                } } : {}) });
              // Persist the original result before any runner/UI decoration.
              if (!committed) repository.settleToolInvocation(invocationId, result, { fence });
              return result;
            } catch (error) {
              if (isHostToolNotStartedError(error)) {
                const result = toolError(error);
                try {
                  repository.settleToolInvocation(invocationId, result, { fence });
                  effectsStarted--;
                  return result;
                } catch (receiptError) { throw recovery(receiptError); }
              }
              throw recovery(error);
            }
          };
          pendingEffects.set(executionId, (pendingEffects.get(executionId) ?? 0) + 1);
          try {
            if (!checkpoint || CHECKPOINT_COORDINATION_TOOLS.has(name)) return await invoke();
            const folders = mutatesCheckout(name) || detached
              ? mutationRoots(name, args, prepared.cwd, liveFolders()).filter(root => root !== prepared.cwd) : [];
            return await (detached ? checkpoint.detached(ctx.toolCallId, invoke, { folders }) : checkpoint.effect(ctx.toolCallId, invoke, { folders }));
          } catch (error) {
            throw error?.checkpointUncertain ? recovery(error) : error;
          } finally {
            const remaining = pendingEffects.get(executionId) - 1;
            if (remaining) pendingEffects.set(executionId, remaining);
            else pendingEffects.delete(executionId);
          }
        };
        const ask = policy.toolPermissions.ask_question && policy.toolPermissions.ask_question !== 'off' ? {
          async ask(question, ctx) {
            if (!ctx.toolCallId) throw new ChatContractError('invalid_request', 'A durable question requires its tool call identity');
            repository.assertFence(chatId, fence);
            // Asking a question is itself the human interaction. Its "ask"
            // permission must not create a second approval before the question.
            assertChatToolAllowed(policy, 'ask_question', {}, { currentPolicy: await livePolicy(), approvalGranted: true });
            const parsed = validateAskQuestionArgs(question);
            if (!parsed.ok) return `Error: Invalid ask_question arguments. ${parsed.error}`;
            return waitForHuman({ toolCallId: ctx.toolCallId, kind: 'question', title: 'Question from agent',
              presentation: { sourceTool: 'ask_question', question: parsed.args } }, ctx.signal);
          },
        } : null;
        const usage = createChatUsage({ repository, now,
          readProviderPricing: async providerId => (await prepared.deps.resolveProvider(providerId))?.pricing ?? null });
        let completionIndex = usage.nextRoundIndex(executionId);
        let actualModel = { providerId: prepared.model.providerId, modelId: prepared.model.id };
        if (actualModel.providerId !== 'minnow-router') repository.updateExecutionActivity(executionId, { resolvedModel: actualModel }, { fence });
        const providerStarted = timing.start();
        const result = await runTurn({
          ...(prepared.runOptions ?? {}),
          streamToolProgress: true,
          // The accepted input is already canonical, including image policy
          // projection that may differ from command.message on the wire.
          chatId, seed: '', seedKind: 'continue', systemPrompt: prepared.systemPrompt,
          cliTurnContext: prepared.cliTurnContext, turnContext: prepared.turnContext, tools: prepared.tools, model: prepared.model, cwd: prepared.cwd,
          transcript, deps: { ...runnerDeps, transcriptStore: transcript, runHeadlessToolBatch: dispatch.runHeadlessToolBatch,
            recordTurnUsage: async (_input, turn) => {
              try { await usage.recordRound({ executionId, roundIndex: completionIndex++, fence, turn, modelSelection: actualModel }); }
              catch (error) { throw recovery(error); }
            } },
          signal: combinedSignal, limits: prepared.limits, ask, execute,
          // Native inference can itself mutate the checkout. Never replay it.
          steerSignal: !nativeExecution && takeSteers ? steerSignal : undefined,
          isRunningCommand: id => runningCommands.has(id),
          onRoundBoundary: () => {
            const steer = takeSteers?.();
            const messages = [...(Array.isArray(steer) ? steer : steer?.messages ?? [])];
            const rowIds = [...(steer?.rowIds ?? messages.map(() => null))];
            return messages.length ? { messages, rowIds } : null;
          },
          onEvent: event => {
            if (event.type === 'runner_timing') { event = { ...event, correlationId: executionId }; timings.record(event); }
            try {
              if (event.type === 'model_selected') {
                actualModel = { providerId: event.providerId, modelId: event.modelId };
                repository.updateExecutionActivity(executionId, { resolvedModel: actualModel }, { fence });
              } else if (event.type === 'context_usage') repository.updateExecutionActivity(executionId,
                { contextUsage: { used: event.used, limit: event.limit, isEstimate: event.isEstimate, compressAtTokens: event.compressAtTokens } }, { fence });
            } catch (error) { recovery(error); }
            present(prepared.onEvent, event);
            present(onEvent, { chatId, executionId, event });
            present(observe, { chatId, executionId, event });
          },
        });
        timing.end('runner_settled', providerStarted, { category: 'settlement' });
        if (checkpoint) {
          try { await checkpoint.finalize(); }
          catch (error) { throw effectsStarted ? recovery(error) : error; }
        }
        if (recoveryError || repository.listUnsettledToolInvocations(executionId).length ||
            (effectsStarted && result.outcome === 'crashed' && result.failure?.code === 'transcript_persistence_failed')) {
          throw recovery(recoveryError ?? new ChatContractError('recovery_required', 'A tool effect needs transcript or result reconciliation'));
        }
        return { ...(combinedSignal.aborted && signal?.aborted
          ? crash(signal.reason ?? 'Stopped', { code: 'execution_stopped', stopped: true }) : result), timings: timings.report };
      } catch (error) {
        const needsRecovery = recoveryError || error?.code === 'recovery_required' || error?.checkpointUncertain ||
          repository.listUnsettledToolInvocations(executionId).length;
        if (needsRecovery) {
          // Keep the barrier even if a report was captured, or the provider
          // returned a plausible success after the effect receipt failed.
          try { status('recovery_required'); } catch { /* A lost fence cannot be replaced here. */ }
          return { ...crash(recoveryError ?? error, { code: 'recovery_required', recoveryRequired: true }), timings: timings.report };
        }
        return { ...crash(error, { code: error?.code ?? 'internal_error',
          ...(error instanceof ChatContractError ? error.failure : {}),
          ...(error?.waitingForHost === true ? { waitingForHost: true, requiredCapabilities: error.requiredCapabilities ?? [] } : {}),
          ...(signal?.aborted ? { stopped: true } : {}) }), timings: timings.report };
      } finally {
        timing.end('host_execution', hostStarted, { category: 'execution' });
        // The agent's browser (if it opened one) closes with its run; the
        // next run of this chat reopens it from the saved session.
        if (runtimeOwner) void releaseAgentBrowser(runtimeOwner);
        nativeExecution?.dispose();
        active.delete(executionId);
        requests.expireExecution(executionId, chatId, combinedSignal.aborted ? 'cancelled' : 'expired');
      }
    },
  };
}
