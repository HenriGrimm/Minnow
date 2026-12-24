import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { runWithToolContext } from '../runtime/path-access.js';
import { withFileWriteLocks } from '../workspace/file-write-lock.js';
import { initializeWorkspaceGit } from '../workspace/initialize-git.js';
import { enableChatWorktree } from '../worktree/worktree-ops.js';
import { planChatFolders } from '../worktree/folder-plan.js';
import { verifyFolderCopies } from '../worktree/folder-copies.js';
import { getChatWorktreePath } from '../worktree/paths.js';
import { mountPath } from '../worktree/worktree-manifest.js';
import { isManagedCheckout, matchesWorktreeSource, readGitBinding, readWorktreeSource } from './worktree-binding.js';
import { readChatCheckoutIdentity } from './checkout-identity.js';
import { assertCaller, assertCallerCanTarget, resolveProjectScope } from './caller.js';
import { ChatContractError } from './contracts.js';
import { createChatPolicy } from './policy.js';

const key = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const same = isDeepStrictEqual;
const fail = (code, message) => { throw new ChatContractError(code, message, { retryable: true }); };
const pendingStates = ['accepted', 'queued', 'waiting_for_host'];
const localFlags = { worktreeEnabled: false, worktreeSetupRequired: false, chatWorktreeManaged: false };
const active = new Set(['running', 'waiting', 'loading_model', 'waiting_for_model', 'waiting_for_agents', 'waiting_for_input', 'waiting_for_approval', 'waiting_for_host']);

/** Rebind only the already-authorized source workspace, without widening tools,
 * filesystem, mode, shell or peer-workspace authority. Also used on immutable
 * profile snapshots by prompt preparation, after verifying the binding. */
export function rebindChatWorkspacePolicy(policy, { sourceWorkspaceId, workspaceId }) {
  const validated = createChatPolicy(policy);
  if (!validated.workspaceIds.includes(sourceWorkspaceId) && !validated.workspaceIds.includes(workspaceId)) {
    fail('workspace_denied', 'The admitted policy does not authorize the worktree source workspace');
  }
  return createChatPolicy({ ...validated, workspaceIds: validated.workspaceIds.map(id => id === sourceWorkspaceId ? workspaceId : id) });
}

/**
 * Server-owned ordinary worktree preparation, using the canonical sessions DB.
 *
 * Wiring: capture(target) before admission; persist its result in
 * command.captured.workspacePreparation and call admit(chatId, intent) in that
 * SAME admission transaction, before returning the receipt. After claiming the
 * execution fence, call prepare(input) BEFORE prompt/model preparation. Replace
 * input.execution with the returned execution: its scope is now the final,
 * verified checkout, not the source checkout. Never catch setup failure and run
 * inference in the source workspace. chooseLocal is authenticated human-only at
 * the transport/service boundary; it cancels unstarted automatic inputs.
 */
export function createChatWorkspacePreparation({ repository, context, enableWorktree = enableChatWorktree,
  onChange = () => {}, id = randomUUID } = {}) {
  if (!repository?.getDatabase || !context?.project || !context?.resolveTarget) {
    throw new TypeError('Workspace preparation requires the canonical repository and trusted context');
  }
  const db = repository.getDatabase(), preparing = new Map(), retries = new Map();
  const read = chatId => repository.getChat(chatId).workspacePreparation ?? null;
  function changed(chatId) { try { Promise.resolve(onChange(chatId)).catch(() => {}); } catch { /* presentation */ } }
  function write(chatId, state, updates = {}) {
    const row = db.prepare('SELECT meta_json FROM chat_conversation_state WHERE chat_id=?').get(chatId);
    if (!row) fail('capability_unavailable', 'Workspace preparation requires a canonical conversation');
    const meta = JSON.parse(row.meta_json);
    db.prepare('UPDATE chat_conversation_state SET meta_json=? WHERE chat_id=?')
      .run(JSON.stringify({ ...meta, workspacePreparation: state, ...updates }), chatId);
    // Use the repository's canonical revision/notification bookkeeping.
    repository.ensureManagedChat(chatId);
  }
  function fromSourceHead(intent) {
    return !intent.manual || !intent.manual.checkoutExisting && intent.manual.baseRef === 'HEAD';
  }
  async function assertBinding(intent) {
    if (!await matchesWorktreeSource(intent.source, fromSourceHead(intent))) {
      fail('workspace_denied', 'The selected checkout or branch changed. Restore the original checkout before retrying, or explicitly choose Local.');
    }
  }
  async function capture(target, choice, { newChat = false } = {}) {
    const chat = target.chat, previous = newChat ? null : read(chat.id);
    if (choice?.kind === 'local') return null;
    if (choice && choice.kind !== 'automatic') fail('invalid_request', 'Server deferred setup supports automatic worktrees or explicit Local only');
    const requested = choice?.kind === 'automatic' || chat.worktreeSetupRequired === true || chat.worktreeEnabled === true;
    if (!requested) return null;
    if (chat.agentConversation) fail('policy_denied', 'Deferred setup is available only to ordinary conversations');
    if (chat.worktreeRoot && previous?.status === 'ready') return null;
    if (chat.worktreeRoot) fail('workspace_denied', 'Detach the existing checkout explicitly before requesting automatic setup');
    if (previous?.intent && previous.status !== 'local') return previous.intent;
    if (previous?.binding) {
      if (!previous.retainedReady) fail('recovery_required', 'The retained worktree did not finish setup. Inspect it in Source Control.');
      return previous.intent;
    }
    const source = await readWorktreeSource(chat.workspacePath);
    if (source.checkoutIdentity !== target.checkoutIdentity || key(source.path) !== target.scope.canonicalKey) {
      fail('workspace_denied', 'The source checkout changed before worktree admission');
    }
    // With copies of other folders, the slot holds them all side by side and the
    // main folder's checkout is one directory in it.
    const folderSet = await planChatFolders(chat.workspacePath, chat.id), slot = getChatWorktreePath(chat.id, source.path);
    return { version: 1, kind: 'automatic', id: id(), chatId: chat.id, projectId: target.scope.projectId,
      source, sourceWorkspaceId: target.scope.workspaceId, ...(folderSet ? { folderSet } : {}),
      slotPath: folderSet ? mountPath(slot, folderSet.main) : slot, title: String(chat.name || 'worktree').slice(0, 512) };
  }
  function admit(chatId, intent) {
    if (!intent) return;
    if (intent.version !== 1 || intent.kind !== 'automatic' || intent.chatId !== chatId) fail('invalid_request', 'Invalid server workspace intent');
    const previous = read(chatId);
    if (previous?.intent?.id === intent.id && previous.status !== 'local') return;
    if (previous && previous.status !== 'local') fail('stale_revision', 'The selected workspace preparation changed');
    write(chatId, { intent, status: 'pending', binding: previous?.binding ?? null, retainedReady: previous?.retainedReady === true },
      { worktreeEnabled: true, worktreeSetupRequired: true });
  }
  function assertIdle(chatId) {
    if (repository.getLease(chatId)?.state === 'active' ||
        repository.listCommands({ chatId, states: pendingStates, limit: 1 }).length) {
      fail('ownership_conflict', 'Finish the current chat activity before changing checkouts');
    }
  }
  function assertExpected(chat, expectedIntentId) {
    if ((chat.workspacePreparation?.intent?.id ?? null) !== expectedIntentId) {
      fail('stale_revision', 'Worktree setup changed. Refresh and try again.');
    }
  }
  function assertLocalAvailable(chat, { create = false } = {}) {
    const state = chat.workspacePreparation;
    if (chat.worktreeRoot || state && state.status !== 'local') {
      fail('workspace_denied', 'Return to Local before setting up another worktree.');
    }
    if (state?.binding && (create || !state.retainedReady)) {
      fail('recovery_required', 'This chat already has a retained checkout. Select it in the checkout picker or inspect it in Source Control.');
    }
  }
  function assertOwner(input, intent) {
    input.signal?.throwIfAborted();
    repository.assertFence(input.command.chatId, input.fence);
    const execution = repository.getExecution(input.execution.executionId);
    if (!execution || !active.has(execution.status) || execution.commandId !== input.command.commandId ||
        execution.captured?.workspacePreparation?.id !== intent.id ||
        repository.getCancellationEpoch(input.command.chatId) !== execution.captured.cancellationEpoch) {
      fail('ownership_conflict', 'Worktree setup no longer owns this conversation');
    }
    const current = read(input.command.chatId);
    if (current?.intent?.id !== intent.id || current.status === 'local') fail('workspace_denied', 'The selected worktree setup changed');
    return current;
  }
  async function verifiedSlot(intent, expected, options) {
    const verified = await verifiedMain(intent, expected, options);
    await verifyFolderCopies(repository.getChat(intent.chatId).workspacePath, intent.slotPath).catch(error => fail('workspace_denied', error.message));
    return verified;
  }
  async function verifiedMain(intent, expected, { ready = false } = {}) {
    if (intent.source.repos) return context.verifyMirroredSlot(intent, expected, { ready });
    if (!isManagedCheckout(intent.chatId, intent.source.path, intent.slotPath)) {
      fail('workspace_denied', 'The managed worktree storage location changed');
    }
    const current = await readGitBinding(intent.slotPath, { registered: true });
    if (!ready && fromSourceHead(intent) && current.head !== intent.source.head) {
      fail('workspace_denied', 'The prepared worktree is not at the selected starting commit. Inspect it in Source Control; no input was executed.');
    }
    // Once setup is ready, prior turns may legitimately commit on this branch.
    // HEAD is a setup fence, not an immutable execution-directory identity.
    const comparable = value => ready ? { ...value, head: null } : value;
    if (expected && !same(comparable(current), comparable(expected))) fail('workspace_denied', 'The prepared worktree was replaced or its branch changed. Inspect it in Source Control; no input was executed.');
    if (current.commonIdentity !== intent.source.commonIdentity) fail('workspace_denied', 'The prepared checkout belongs to another repository');
    const project = await context.project(intent.source.path);
    const scope = resolveProjectScope(project.registry, { projectId: intent.projectId, workspaceKey: key(current.path) });
    if (scope.projectId !== intent.projectId) fail('workspace_denied', 'The prepared checkout is no longer in the original project');
    return { binding: current, scope };
  }
  // Finish legacy Factory worktree intents already admitted with an unborn source.
  async function initializeSource(input, intent) {
    const expected = intent.source;
    return withFileWriteLocks([expected.path], async () => {
      async function inspect() {
        const source = await readWorktreeSource(expected.path, { allowInitialization: true });
        if (source.repos || source.checkoutIdentity !== expected.checkoutIdentity || source.path !== expected.path ||
            expected.gitIdentity && (source.gitIdentity !== expected.gitIdentity || source.branch !== expected.branch)) {
          fail('workspace_denied', 'The selected workspace or its repository changed before Factory could initialize it.');
        }
        if (source.gitIdentity) {
          const marker = path.join(expected.path, '.git');
          if (!(await fs.lstat(marker)).isDirectory() || source.commonIdentity !== source.gitIdentity ||
              await readChatCheckoutIdentity(marker) !== source.gitIdentity) {
            fail('workspace_denied', 'Factory initialization requires the original workspace repository.');
          }
        }
        assertOwner(input, intent);
        return source;
      }
      let source = await inspect();
      if (source.head === null) {
        const result = await initializeWorkspaceGit(source.path, { signal: input.signal });
        if (!result.ok) fail('capability_unavailable', 'Factory could not initialize Git: ' + result.error);
        source = await inspect();
        if (!source.head) fail('capability_unavailable', 'Factory could not verify the initial Git commit.');
      }
      const initialized = { ...intent, source };
      repository.atomic(() => write(input.command.chatId, { ...assertOwner(input, intent), intent: initialized }));
      return initialized;
    });
  }
  async function perform(input) {
    const { command, signal } = input;
    let intent = input.execution.captured?.workspacePreparation;
    if (!intent) {
      const chat = repository.getChat(command.chatId);
      if (chat.worktreeSetupRequired || chat.worktreeEnabled && !chat.worktreeRoot) {
        fail('capability_unavailable', 'This input has no durable worktree setup intent. Retry the send or explicitly choose Local.');
      }
      return { execution: input.execution, target: await context.resolveTarget(command.chatId) };
    }
    let current = assertOwner(input, intent);
    try {
      // A previous execution may have finished Git initialization before it was interrupted.
      intent = current.intent;
      if (intent.source.head === null) intent = await initializeSource(input, intent);
      const prepared = current.status === 'ready' || current.retainedReady === true;
      if (!prepared) await assertBinding(intent);
      if (current.binding) await verifiedSlot(intent, current.binding, { ready: prepared });
      else {
        // A crash may leave an allocated folder without a durable binding. Never
        // adopt it automatically: an unrelated replacement must not inherit it.
        if (await fs.lstat(getChatWorktreePath(intent.chatId, intent.source.path)).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) {
          fail('recovery_required', 'An unconfirmed worktree allocation exists. Inspect it in Source Control before retrying; it will not be replaced.');
        }
      }
      if (!prepared) {
        repository.atomic(() => { current = assertOwner(input, intent); write(command.chatId, { ...current, status: 'preparing', error: null }); });
        changed(command.chatId);
        let bound = false;
        const result = await runWithToolContext(() => enableWorktree({ chatId: command.chatId, title: intent.title, signal, folderSet: intent.folderSet ?? null,
          ...(!current.binding && fromSourceHead(intent) ? { pinnedSource: intent.source } : {}),
          ...(intent.manual && !current.binding ? { manual: intent.manual } : {}),
          onCheckout: async result => {
            assertOwner(input, intent);
            await assertBinding(intent);
            if (!result.path || key(result.path) !== key(intent.slotPath)) fail('workspace_denied', 'Worktree setup returned an unexpected checkout');
            const verified = await verifiedSlot(intent, read(command.chatId).binding);
            if (verified.binding.branch !== result.branch) fail('workspace_denied', 'The prepared worktree branch changed during allocation.');
            repository.atomic(() => {
              const latest = assertOwner(input, intent);
              write(command.chatId, { ...latest, binding: verified.binding });
            });
            bound = true;
          } }), { workspaceRoot: intent.source.path });
        assertOwner(input, intent);
        if (!bound && result?.error) fail('capability_unavailable', String(result.error).slice(0, 3200));
        if (!bound) fail('recovery_required', 'Worktree setup did not confirm its checkout before dependency preparation. Inspect it before retrying.');
        if (!result?.ok) fail('capability_unavailable', String(result?.error || 'Dependency preparation failed. The worktree has been kept.').slice(0, 3200) + ' Retry setup or explicitly choose Local.');
        current = read(command.chatId);
      }
      if (!prepared) await assertBinding(intent);
      const verified = await verifiedSlot(intent, current.binding, { ready: prepared });
      const policyBinding = { sourceWorkspaceId: intent.sourceWorkspaceId, workspaceId: verified.scope.workspaceId };
      const rebind = captured => ({ ...captured, workspacePreparation: intent, scope: verified.scope, checkoutIdentity: verified.binding.checkoutIdentity,
        workspacePolicyBinding: policyBinding,
        ...(captured.policy ? { policy: rebindChatWorkspacePolicy(captured.policy, policyBinding) } : {}) });
      repository.atomic(() => {
        current = assertOwner(input, intent);
        const chat = repository.getChat(command.chatId);
        if (chat.worktreeRoot && key(chat.worktreeRoot) !== key(verified.binding.path)) fail('workspace_denied', 'The conversation run target changed during setup');
        db.prepare('UPDATE chats SET worktree_root=?,git_branch=? WHERE id=?').run(verified.binding.path, verified.binding.branch, command.chatId);
        write(command.chatId, { ...current, binding: verified.binding, status: 'ready', error: null },
          { worktreeEnabled: false, worktreeSetupRequired: false, chatWorktreeManaged: true });
        // Queued sends admitted during this setup must bind this SAME allocation,
        // not become stranded on the captured source scope after the first send.
        const rows = db.prepare("SELECT command_id,captured_json FROM chat_commands WHERE chat_id=? AND state IN ('accepted','queued','waiting_for_host','running')")
          .all(command.chatId);
        for (const row of rows) {
          const captured = JSON.parse(row.captured_json);
          if (captured.workspacePreparation?.id !== intent.id) continue;
          db.prepare('UPDATE chat_commands SET captured_json=? WHERE command_id=?')
            .run(JSON.stringify(rebind(captured)), row.command_id);
        }
        const execution = repository.getExecution(input.execution.executionId);
        db.prepare('UPDATE chat_executions SET captured_json=? WHERE execution_id=?').run(JSON.stringify(rebind(execution.captured)), execution.executionId);
      });
      const target = await context.resolveTarget(command.chatId);
      assertOwner(input, intent);
      if (target.checkoutIdentity !== verified.binding.checkoutIdentity || target.scope.canonicalKey !== verified.scope.canonicalKey) {
        fail('workspace_denied', 'The final worktree target changed before inference');
      }
      changed(command.chatId);
      return { execution: repository.getExecution(input.execution.executionId), target };
    } catch (error) {
      // Losing the fence must not let a stale setup overwrite a newer decision.
      try {
        repository.atomic(() => {
          const latest = assertOwner({ ...input, signal: undefined }, intent);
          write(command.chatId, { ...latest, status: signal?.aborted ? 'cancelled' : 'failed',
            error: String(error?.message || 'Worktree setup failed').slice(0, 3600) },
          { worktreeEnabled: true, worktreeSetupRequired: true });
        });
        changed(command.chatId);
      } catch { /* stale ownership */ }
      throw error;
    }
  }
  function prepare(input) {
    const id = input.execution.executionId;
    const existing = preparing.get(id);
    if (existing) return existing;
    const promise = perform(input).finally(() => { if (preparing.get(id) === promise) preparing.delete(id); });
    preparing.set(id, promise);
    return promise;
  }
  function chooseLocal({ chatId, expectedIntentId }) {
    if (expectedIntentId !== null && (typeof expectedIntentId !== 'string' || !expectedIntentId)) {
      fail('invalid_request', 'A saved worktree setup identity is required');
    }
    const result = repository.atomic(() => {
      const chat = repository.getChat(chatId);
      const current = chat.workspacePreparation ?? null;
      if (expectedIntentId === null ? current !== null : current?.intent?.id !== expectedIntentId) {
        fail('stale_revision', 'Worktree setup changed. Refresh before choosing Local.');
      }
      if (repository.getLease(chatId)?.state === 'active') fail('ownership_conflict', 'Stop the active setup or turn before choosing Local');
      if (current === null) {
        // Before admission, Local only clears the deferred selection.
        if (chat.worktreeRoot?.trim()) fail('workspace_denied', 'This conversation already has a worktree binding.');
        if (!chat.worktreeEnabled && !chat.worktreeSetupRequired && !chat.chatWorktreeManaged) return chat;
        write(chatId, null, localFlags);
        return repository.getChat(chatId);
      }
      if (current.intent.external) assertIdle(chatId);
      for (const record of repository.listCommands({ chatId, states: pendingStates, limit: 1000 })) {
        if (record.captured.workspacePreparation?.id === expectedIntentId) repository.updateCommand(record.commandId,
          { state: 'cancelled', result: { disposition: 'worktree_detached' } });
      }
      db.prepare("UPDATE chats SET worktree_root='',git_branch='' WHERE id=?").run(chatId);
      // Setup can fail before the first input reaches the transcript. Choosing
      // Local must not make that intentionally created conversation ephemeral.
      write(chatId, current.intent.external ? current.retained ?? null : { ...current, status: 'local', error: null,
        retainedReady: current.status === 'ready' || current.retainedReady === true },
      { ...localFlags, ...(chat.messageCount === 0 ? { explicitOrdinaryRoot: true } : {}) });
      return repository.getChat(chatId);
    });
    changed(chatId);
    return result;
  }
  /** Discard the dead binding, not the transcript or any checkout files. */
  function detachMissingWorktree(observed) {
    const detached = repository.atomic(() => {
      const chat = repository.getChat(observed.id);
      if (chat.revision !== observed.revision || chat.worktreeRoot !== observed.worktreeRoot ||
          chat.workspacePath !== observed.workspacePath || repository.getLease(chat.id)?.state === 'active') return false;
      // Inputs admitted for the deleted checkout must never be replayed in Local.
      for (let pending; (pending = repository.listCommands({ chatId: chat.id, states: pendingStates, limit: 1000 })).length;) {
        for (const record of pending) repository.updateCommand(record.commandId,
          { state: 'cancelled', result: { disposition: 'worktree_removed' } });
      }
      db.prepare("UPDATE chats SET worktree_root='',git_branch='' WHERE id=?").run(chat.id);
      write(chat.id, chat.workspacePreparation?.retained ?? null, localFlags);
      return true;
    });
    if (detached) changed(observed.id);
    return detached;
  }
  async function restoreRetained(chatId, observed, retained, signal) {
    // Older Local projections lack retainedReady. A rebound execution is
    // durable proof that this exact allocation finished preparation.
    const prepared = retained.retainedReady === true || db.prepare(`SELECT 1 FROM chat_executions
      WHERE chat_id=? AND json_extract(captured_json, '$.workspacePreparation.id')=?
      AND json_extract(captured_json, '$.checkoutIdentity')=?
      AND json_extract(captured_json, '$.workspacePolicyBinding.workspaceId') IS NOT NULL LIMIT 1`)
      .get(chatId, retained.intent.id, retained.binding.checkoutIdentity);
    if (!prepared) fail('recovery_required', 'The retained worktree did not finish setup. No checkout was changed.');
    const verified = await verifiedSlot(retained.intent, retained.binding, { ready: true });
    signal?.throwIfAborted();
    const result = repository.atomic(() => {
      if (!same(read(chatId), observed)) fail('stale_revision', 'Workspace setup changed. Refresh before retrying.');
      assertIdle(chatId);
      bindReady(chatId, { ...retained, binding: verified.binding, status: 'ready', error: null });
      return repository.getChat(chatId);
    });
    changed(chatId);
    return result;
  }
  function bindReady(chatId, state) {
    db.prepare('UPDATE chats SET worktree_root=?,git_branch=? WHERE id=?').run(state.binding.path, state.binding.branch, chatId);
    write(chatId, state, { ...localFlags, chatWorktreeManaged: !state.intent.external });
  }
  /** Explicit human Retry: setup only, never replay the failed model command. */
  function retry({ chatId, expectedIntentId, signal }, fresh) {
    if (!fresh && (typeof expectedIntentId !== 'string' || !expectedIntentId)) fail('invalid_request', 'A saved worktree setup identity is required');
    const existing = retries.get(chatId);
    if (existing) {
      if (fresh || existing.intentId !== expectedIntentId) fail('stale_revision', 'The pending worktree retry changed');
      return existing.promise;
    }
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const promise = (async () => {
      let input, renewal;
      const retained = read(chatId);
      if (!fresh && retained?.intent?.id === expectedIntentId && retained.status === 'local' && retained.binding) {
        return restoreRetained(chatId, retained, retained, combined);
      }
      repository.atomic(() => {
        if (fresh) {
          const chat = repository.getChat(chatId);
          assertExpected(chat, expectedIntentId);
          assertIdle(chatId);
          assertLocalAvailable(chat, { create: true });
          admit(chatId, fresh);
        }
        const state = read(chatId);
        const intentId = fresh?.id ?? expectedIntentId;
        if (state?.intent?.id !== intentId || state.status === 'local') fail('stale_revision', 'Workspace setup changed. Refresh before retrying.');
        if (state.status === 'ready') return;
        if (repository.getLease(chatId)?.state === 'active') fail('ownership_conflict', 'Stop the active setup or turn before retrying');
        const command = repository.listCommands({ chatId, states: ['failed', 'cancelled'], limit: 1000 })
          .findLast(row => row.captured.workspacePreparation?.id === intentId);
        if (!command && !state.intent.manual) fail('capability_unavailable', 'Send your message to prepare the selected worktree');
        const executionId = 'workspace-' + id();
        const execution = repository.createExecution({ executionId, chatId, commandId: command?.commandId, kind: 'server',
          captured: { ...command?.captured, workspacePreparation: state.intent,
            cancellationEpoch: repository.getCancellationEpoch(chatId), workspaceSetupOnly: true } });
        const fence = repository.claimExecution({ executionId, chatId, ownerId: 'workspace-setup', leaseMs: 30000 });
        input = { command: command?.effectiveCommand ?? { chatId, commandId: null }, execution: repository.getExecution(execution.executionId), fence, signal: combined };
      });
      if (!input) return repository.getChat(chatId);
      renewal = setInterval(() => {
        try {
          if (repository.getCancellationEpoch(chatId) !== input.execution.captured.cancellationEpoch) {
            controller.abort(new DOMException('Worktree setup stopped', 'AbortError')); return;
          }
          repository.renewLease(chatId, input.fence, 30000);
        } catch (error) { controller.abort(error); }
      }, 100);
      renewal.unref?.();
      try {
        await prepare(input);
        repository.updateExecution(input.execution.executionId, { status: 'completed', result: { workspaceSetupOnly: true } }, { fence: input.fence });
        return repository.getChat(chatId);
      } catch (error) {
        repository.updateExecution(input.execution.executionId, { status: combined.aborted ? 'stopped' : 'failed',
          result: { workspaceSetupOnly: true, error: String(error?.message || 'Setup failed').slice(0, 3600) } }, { fence: input.fence });
        throw error;
      } finally {
        clearInterval(renewal);
        repository.releaseLease(chatId, input.fence);
        changed(chatId);
      }
    })().finally(() => { if (retries.get(chatId)?.promise === promise) retries.delete(chatId); });
    retries.set(chatId, { intentId: fresh?.id ?? expectedIntentId, controller, promise });
    return promise;
  }
  function stopRetry(chatId, executionId) {
    const entry = retries.get(chatId);
    if (!entry) return false;
    const lease = repository.getLease(chatId);
    if (executionId && executionId !== lease?.executionId) return false;
    entry.controller.abort(new DOMException('Worktree setup stopped', 'AbortError'));
    return true;
  }
  async function attach(caller, target, { chatId, expectedIntentId, path: checkout }) {
    const { chat, scope } = target;
    const observed = chat.workspacePreparation;
    const retained = observed?.intent.external ? observed.retained : observed;
    if (observed && !observed.intent.external && observed.status !== 'ready' && observed.status !== 'local') {
      fail('workspace_denied', 'Finish worktree setup or return to Local before switching checkouts.');
    }
    // Reattaching a retained allocation uses its original, stronger verification.
    if (retained?.binding && key(checkout) === key(retained.binding.path)) {
      return retained === observed && retained.status === 'ready' ? chat : restoreRetained(chatId, observed, retained);
    }
    // Only a Git-registered checkout in the source project may be selected.
    const selected = resolveProjectScope(target.registry, { projectId: scope.projectId, workspaceKey: key(checkout) });
    assertCallerCanTarget(caller, { ...target, scope: selected }, {
      operation: 'send', currentPolicy: target.currentPolicy, registry: target.registry,
    });
    const source = await readGitBinding(chat.workspacePath, { registered: true });
    const binding = await readGitBinding(selected.canonicalKey, { exactRoot: true, registered: true });
    if (source.checkoutIdentity !== target.checkoutIdentity || source.commonIdentity !== binding.commonIdentity ||
        key(binding.path) === scope.canonicalKey) fail('workspace_denied', 'Choose a registered worktree in this chat’s repository.');
    const intent = { version: 1, kind: 'automatic', external: true, id: id(), chatId, projectId: scope.projectId,
      source, sourceWorkspaceId: scope.workspaceId, slotPath: binding.path, title: chat.name };
    const result = repository.atomic(() => {
      assertExpected(repository.getChat(chatId), expectedIntentId);
      assertIdle(chatId);
      bindReady(chatId, { intent, binding, status: 'ready', ...(retained ? { retained: {
        ...retained, status: 'local', retainedReady: retained.status === 'ready' || retained.retainedReady === true,
      } } : {}) });
      return repository.getChat(chatId);
    });
    changed(chatId);
    return result;
  }
  /** POST /api/chats/:id/workspace authenticated adapter. The command service
   * should serialize this with human configuration/admission for the same chat.
   * Do not pass the HTTP disconnect signal: setup is server-owned. */
  async function applyChoice(caller, input) {
    assertCaller(caller);
    if (caller.actor !== 'human' || !['renderer', 'device', 'cli'].includes(caller.ingress)) {
      fail('caller_denied', 'Only a human may change the chat checkout');
    }
    const action = input?.action;
    const extra = action === 'create' ? ['branch', 'baseRef', 'checkoutExisting'] : action === 'attach' ? ['path'] : [];
    if (!['retry', 'local', 'enable', 'create', 'attach'].includes(action) ||
        Object.keys(input).some(key => !['chatId', 'action', 'expectedIntentId', 'clientRequestId', ...extra].includes(key)) ||
        !(typeof input.expectedIntentId === 'string' && input.expectedIntentId || action !== 'retry' && input.expectedIntentId === null)) {
      fail('invalid_request', 'Invalid worktree choice');
    }
    // The user must be able to return to Local if a prepared checkout went missing.
    const target = await context.resolveTarget(input.chatId, { workspaceRecovery: true });
    assertCallerCanTarget(caller, target, { operation: 'send', currentPolicy: target.currentPolicy, registry: target.registry });
    if (target.chat.agentConversation || target.chat.chatCommandVersion !== 1) fail('policy_denied', 'This control requires an ordinary canonical conversation');
    if (action === 'local') return { chat: chooseLocal(input) };
    if (action === 'retry') return { chat: await retry(input) };
    assertExpected(target.chat, input.expectedIntentId);
    assertIdle(input.chatId);
    if (action === 'attach') {
      if (typeof input.path !== 'string' || !path.isAbsolute(input.path) || input.path.includes('\0')) fail('invalid_request', 'Choose a worktree path');
      return { chat: await attach(caller, target, input) };
    }
    assertLocalAvailable(target.chat, { create: action === 'create' });
    if (action === 'create') {
      const { branch, baseRef, checkoutExisting } = input;
      const ref = value => typeof value === 'string' && value.length <= 512 && value.trim() === value && value.length > 0 &&
        !value.startsWith('-') && !/[\x00-\x20\x7f]/.test(value);
      if (!ref(branch) || !ref(baseRef) || typeof checkoutExisting !== 'boolean') fail('invalid_request', 'Choose a valid branch and starting point');
      const intent = await capture(target, { kind: 'automatic' });
      if (intent.source.repos && (checkoutExisting || baseRef !== 'HEAD')) {
        fail('invalid_request', 'A multi-repository worktree needs a new branch from each repository’s current HEAD.');
      }
      return { chat: await retry(input, { ...intent, manual: { branch, baseRef, checkoutExisting } }) };
    }
    const chat = repository.atomic(() => {
      const current = repository.getChat(input.chatId);
      assertExpected(current, input.expectedIntentId);
      assertIdle(input.chatId);
      assertLocalAvailable(current);
      write(input.chatId, current.workspacePreparation ?? null, { worktreeEnabled: true });
      return repository.getChat(input.chatId);
    });
    changed(input.chatId);
    return { chat };
  }
  /** The Lead works from the project folder. A checkout the chat had stays on disk. */
  function useProjectFolder(chatId) {
    const chat = repository.getChat(chatId), state = chat.workspacePreparation ?? null;
    if (!chat.worktreeRoot && !chat.worktreeEnabled && !chat.worktreeSetupRequired) return false;
    assertIdle(chatId);
    if (state) chooseLocal({ chatId, expectedIntentId: state.intent?.id ?? null });
    else repository.atomic(() => {
      db.prepare("UPDATE chats SET worktree_root='',git_branch='' WHERE id=?").run(chatId);
      write(chatId, null, localFlags);
    });
    changed(chatId);
    return true;
  }
  return { capture, admit, prepare, read, chooseLocal, useProjectFolder, detachMissingWorktree, retry, stopRetry, applyChoice };
}
