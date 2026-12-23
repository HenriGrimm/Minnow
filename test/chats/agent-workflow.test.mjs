import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test, before, after } from 'node:test';
import { createProductionRuntimeTestEnvironment } from './production-runtime-fixture.mjs';
import { installChatWorkspaces, resolveDelegationWorkspace } from '../../server/chats/workspace-runtime.js';

let environment, modules;
before(async () => {
  environment = await createProductionRuntimeTestEnvironment();
  modules = Object.assign({}, ...await Promise.all([
    import('../../server/chats/delegation.js'), import('../../server/chats/task-bridge.js'),
    import('../../server/chats/preparation.js'), import('../../server/chats/tools.js'),
    import('../../server/sub-agents/engine.js'), import('../../server/sub-agents/graph.js'),
    import('../../server/sub-agents/journal.js'),
  ]));
  modules.resetJournalCache();
});
after(async () => { modules?.resetJournalCache(); await environment?.dispose(); });
const tool = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const lastUser = body => String(body.messages.filter(row => row.role === 'user').at(-1)?.content ?? '');
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function until(predicate, detail, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Production workflow did not reach: ' + detail);
}
async function installFamily(runtime, adapters, config, resolveWorkspace) {
  const engines = new Map(), effectors = new Map(), errors = [];
  async function getEngine(owner) {
    if (engines.has(owner)) return engines.get(owner);
    let engine;
    const legacy = { inspect: () => [], async start() { throw new Error('Managed production workflow entered legacy execution'); },
      async stop() {}, onEnd() {}, async preflight() {} };
    const effector = modules.createPersistentSubAgentEffector({ legacyEffector: legacy, repository: runtime.repository,
      service: runtime.service, getState: () => engine.getState(), onSettled: input => runtime.taskDelivery.onSettled(input),
      onError: error => errors.push(error) });
    effectors.set(owner, effector);
    engine = modules.createEngine({ boardId: owner, effector, graph: modules.createSubAgentGraph({ globalMaxConcurrent: 2,
      maxConcurrentByType: { questioner: 2, reviewer: 2 } }), journal: modules, tickMs: 20 });
    engines.set(owner, engine); await engine.load(); return engine;
  }
  modules.installChatTools(runtime);
  const delegation = modules.installChatDelegation(runtime, { getEngine, resolveWorkspace, loadConfig: async () => config,
    captureProfile: (chat, scope, options) => modules.captureChatProfile(chat, scope, { ...options, adapters: adapters.preparationAdapters }),
    resolveModelSelection: (input, options) => runtime.resolveModelSelection(input, options),
    onChange: chatId => runtime.presentation.changed(chatId), cancelTree: input => runtime.taskDelivery.cancelTree(input) });
  return { engines, errors, delegation, getEngine, async dispose() {
    try { await until(() => [...effectors.values()].every(effector => effector.inspect().length === 0), 'settled observers during cleanup', 2000); }
    finally { for (const engine of engines.values()) engine.dispose(); }
  } };
}

test('production delegation runs two independent durable child requests, coalesces one parent wake, and accounts usage on each owning chat', { timeout: 45000 }, async t => {
  const parentGate = deferred(), parentWaiting = deferred(); t.after(() => parentGate.resolve());
  const config = { enabled: true, types: { questioner: { enabled: true }, reviewer: { enabled: true } }, defaultContextEnforcementPolicy: 'compact' };
  let f;
  f = await environment.fixture(t, { subAgentTypes: config,
    toolNames: ['spawn_sub_agent', 'ask_question', 'save_file', 'chat_read', 'chat_send', 'chat_wait', 'chat_stop', 'agent_capabilities'],
    chats: { 'workflow-parent': {} }, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    install: async (runtime, adapters) => {
      adapters.modelAdapters.listModels = async () => [{ id: 'model' }, { id: 'question-model' }, { id: 'approval-model' }];
      adapters.modelAdapters.readCapabilities = async () => ({ models: Object.fromEntries(['model', 'question-model', 'approval-model']
        .map(model => [model, { tool_use: true, vision: false }])) });
      return installFamily(runtime, adapters, config);
    },
    respond: async body => {
      const input = lastUser(body), tools = body.messages.filter(row => row.role === 'tool');
      if (body.model === 'question-model') {
        if (input.includes('Local child follow-up')) return 'Local follow-up completed.';
        if (input.includes('Question assignment') && !tools.length) return [tool('ask_question', { questions: [{ id: 'version', prompt: 'Which version should I inspect?',
          options: [{ id: 'one', label: 'Version one' }, { id: 'two', label: 'Version two' }] }] }, 'child-question')];
        return [tool('report_outcome', { outcome: 'pass', summary: 'Question child inspected version two.', evidence: ['User answered version two.'] }, 'question-report')];
      }
      if (body.model === 'approval-model') {
        if (!tools.length) return [tool('save_file', { path: 'evidence.txt', content: 'Canonical evidence from the actual file tool.' }, 'child-write')];
        return [tool('report_outcome', { outcome: 'pass', summary: 'Approval child saved canonical evidence.', evidence: ['Saved the actual workspace file.'] }, 'approval-report')];
      }
      if (input.includes('[Sub-agent finished]')) return 'Parent combined both durable child results.';
      if (!tools.length) return [
        tool('spawn_sub_agent', { type: 'questioner', task: 'Question assignment', wait: false,
          target: { providerId: f.providerId, modelId: 'question-model' }, client_request_id: 'question-assignment' }, 'spawn-question'),
        tool('spawn_sub_agent', { type: 'reviewer', task: 'Approval assignment', wait: false,
          target: { providerId: f.providerId, modelId: 'approval-model' }, client_request_id: 'approval-assignment' }, 'spawn-approval'),
      ];
      parentWaiting.resolve(); await parentGate.promise; return 'Both assignments were delegated.';
    },
  });
  f.settings.meta.toolSecurity.permissionLevel = 'manual';
  const admitted = await f.request('/api/chats/workflow-parent/commands', { action: 'send', text: 'Delegate two independent assignments', clientRequestId: 'parent-start' });
  assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
  await parentWaiting.promise;
  const assignments = await until(() => {
    const rows = f.repository.listCommands().filter(row => row.command.provenance.sourceChatId === 'workflow-parent' && row.runId);
    return rows.length === 2 && rows;
  }, 'two canonical assignments');
  const question = assignments.find(row => row.command.modelSelection.modelId === 'question-model');
  const approval = assignments.find(row => row.command.modelSelection.modelId === 'approval-model');
  assert.ok(question && approval); assert.notEqual(question.chatId, approval.chatId);
  const requests = await until(() => {
    const q = f.repository.listRequests(question.chatId, 'pending')[0], a = f.repository.listRequests(approval.chatId, 'pending')[0];
    return q && a && { q, a };
  }, 'independent question and approval').catch(withWorkflowState);
  function withWorkflowState(error) {
    throw new Error(error.message + '\n' + JSON.stringify({
      commands: f.repository.listCommands().map(row => ({ chat: row.chatId, state: row.state, error: row.error, result: row.result })),
      executions: f.repository.listExecutions().map(row => ({ chat: row.chatId, status: row.status, result: row.result })),
      calls: f.calls.map(body => ({ model: body.model, user: lastUser(body), tools: body.tools.map(row => row.function.name) })),
      errors: f.installation.errors.map(error => String(error)),
    }), { cause: error });
  }
  assert.equal(requests.q.kind, 'question'); assert.equal(requests.a.kind, 'approval');
  const { caller } = await f.runtime.context.executionCaller(f.repository.getLatestExecution('workflow-parent').executionId);
  const wait = await f.runtime.chatTools.execute('chat_wait', {
    chat_id: question.chatId, execution_id: requests.q.executionId, timeout_ms: 120000,
  }, { caller });
  assert.equal(wait.state, 'blocked');
  assert.equal(wait.requests[0].requestId, requests.q.requestId);
  assert.equal(f.repository.getActivity(question.chatId).agentExecution.status, 'waiting_for_input');
  assert.equal(f.repository.getActivity(approval.chatId).agentExecution.status, 'waiting_for_approval');
  assert.equal(f.repository.readTranscript(approval.chatId).messages.some(row => row.role === 'tool' && row.tool_call_id === 'child-write'), false);
  const queuedRemove = await f.request(`/api/chats/${question.chatId}/commands`, { action: 'send', mode: 'queue',
    text: 'Remove this queued assignment', clientRequestId: 'remove-queued-input' });
  assert.equal(queuedRemove.status, 202);
  const removeRecord = await until(() => { const row = f.repository.getCommand(queuedRemove.body.receipt.commandId); return row.runId && row; }, 'queued removal task registration');
  const removed = await f.request(`/api/chats/${question.chatId}/commands`, { action: 'remove', itemId: removeRecord.commandId,
    expectedRevision: removeRecord.revision, clientRequestId: 'remove-queued-control' });
  assert.equal(removed.status, 202, JSON.stringify(removed.body));
  await until(() => f.runtime.taskDelivery.tasks.getResult(removeRecord.runId), 'queued removal graph cancellation');
  assert.equal(f.repository.getCommand(removeRecord.commandId).state, 'cancelled');
  assert.equal(f.repository.getCommand(removeRecord.commandId).result.disposition, 'removed');
  const queuedPush = await f.request(`/api/chats/${question.chatId}/commands`, { action: 'send', mode: 'queue',
    text: 'Push this correction into the current child', clientRequestId: 'push-queued-input' });
  assert.equal(queuedPush.status, 202);
  const pushRecord = await until(() => { const row = f.repository.getCommand(queuedPush.body.receipt.commandId); return row.runId && row; }, 'queued Push task registration');
  const pushed = await f.request(`/api/chats/${question.chatId}/commands`, { action: 'push', itemId: pushRecord.commandId,
    expectedRevision: pushRecord.revision, clientRequestId: 'push-queued-control' });
  assert.equal(pushed.status, 202, JSON.stringify(pushed.body));
  const wrong = await f.request(`/api/chats/${question.chatId}/requests/${requests.a.requestId}/respond`, { clientRequestId: 'wrong-child', answer: 'allow_once' });
  assert.equal(wrong.status, 404); assert.equal(f.repository.getRequest(requests.a.requestId).state, 'pending');
  const answeredQuestion = await f.request(`/api/chats/${question.chatId}/requests/${requests.q.requestId}/respond`, { clientRequestId: 'answer-question', answer: 'Version two' });
  assert.equal(answeredQuestion.status, 200, JSON.stringify(answeredQuestion.body));
  const approvalInput = { clientRequestId: 'allow-write', answer: 'allow_once' };
  const answeredApproval = await f.request(`/api/chats/${approval.chatId}/requests/${requests.a.requestId}/respond`, approvalInput);
  assert.equal(answeredApproval.status, 200, JSON.stringify(answeredApproval.body));
  await until(() => assignments.every(row => f.runtime.taskDelivery.tasks.getResult(row.runId)), 'both immutable task results', 20000)
    .catch(withWorkflowState);
  const originals = assignments.map(row => f.runtime.taskDelivery.tasks.getResult(row.runId));
  assert.ok(originals.every(result => result.status === 'completed'));
  await until(() => f.runtime.taskDelivery.tasks.getResult(pushRecord.runId), 'Push graph cancellation after canonical steer');
  assert.equal(f.repository.getCommand(pushRecord.commandId).state, 'settled');
  assert.equal(f.repository.getCommand(pushRecord.commandId).result.disposition, 'steered');
  assert.equal(f.repository.readTranscript(question.chatId).messages.filter(row => row.commandId === pushRecord.commandId).length, 1);
  assert.equal(f.repository.readTranscript(question.chatId).messages.some(row => row.commandId === removeRecord.commandId), false);
  // Results are durable before the delivery pass groups their subscriptions.
  await until(() => assignments.every(row => f.runtime.taskDelivery.tasks.getSubscription(row.runId)?.cohortId),
    'both child results assigned to delivery cohorts');
  assert.equal(f.runtime.taskDelivery.tasks.listCohorts().length, 1);
  assert.equal(f.runtime.taskDelivery.tasks.listCohorts()[0].runIds.length, 2);
  assert.equal(f.repository.listCommands({ chatId: 'workflow-parent' }).filter(row => row.command.provenance.source === 'task_delivery').length, 0);
  parentGate.resolve();
  const wake = await until(() => f.repository.listCommands({ chatId: 'workflow-parent' }).find(row => row.command.provenance.source === 'task_delivery' && row.state === 'settled'), 'one durable parent wake');
  assert.ok(assignments.every(row => wake.command.message.includes(row.runId)));
  const replayApproval = await f.request(`/api/chats/${approval.chatId}/requests/${requests.a.requestId}/respond`, approvalInput);
  assert.equal(replayApproval.status, 200);
  assert.equal(f.repository.readTranscript(approval.chatId).messages.filter(row => row.role === 'tool' && row.tool_call_id === 'child-write').length, 1);
  assert.equal(await fs.readFile(path.join(f.workspace, 'evidence.txt'), 'utf8'), 'Canonical evidence from the actual file tool.');
  // The delivery events are appended after the wake settles; a slow Windows runner read the log first.
  const events = await until(async () => {
    const all = await modules.readEvents('workflow-parent');
    return assignments.every(row => all.some(event => event.type === 'result.delivered' && event.runId === row.runId)) && all;
  }, 'result delivery events');
  for (const obsolete of [removeRecord, pushRecord]) {
    assert.equal(events.filter(event => event.type === 'attempt.started' && event.runId === obsolete.runId).length, 0);
    assert.equal(events.filter(event => event.type === 'run.cancelled' && event.runId === obsolete.runId).length, 1);
  }
  for (const assignment of assignments) {
    assert.equal(events.filter(event => event.type === 'run.requested' && event.runId === assignment.runId).length, 1);
    assert.equal(events.filter(event => event.type === 'attempt.started' && event.runId === assignment.runId).length, 1);
    assert.equal(events.filter(event => event.type === 'attempt.ended' && event.runId === assignment.runId).length, 1);
    const delivered = events.filter(event => event.type === 'result.delivered' && event.runId === assignment.runId);
    assert.equal(delivered.length, 1); assert.equal(delivered[0].commandId, wake.commandId);
    assert.equal(f.repository.getCommand(assignment.commandId).state, 'settled');
  }
  const followup = await f.request(`/api/chats/${question.chatId}/commands`, { action: 'send', text: 'Local child follow-up', clientRequestId: 'child-followup' });
  assert.equal(followup.status, 202, JSON.stringify(followup.body));
  await until(() => f.repository.getCommand(followup.body.receipt.commandId).state === 'settled', 'local child continuation');
  const local = f.repository.getCommand(followup.body.receipt.commandId);
  assert.equal(local.captured.completionPolicy, undefined);
  assert.equal(f.runtime.taskDelivery.tasks.getResult(local.runId).completionPolicy.kind, 'local_only');
  assert.deepEqual(assignments.map(row => f.runtime.taskDelivery.tasks.getResult(row.runId)), originals);
  assert.equal(f.repository.listCommands({ chatId: 'workflow-parent' }).filter(row => row.command.provenance.source === 'task_delivery').length, 1);
  const parentLedger = f.repository.getChat('workflow-parent').tokenLedger;
  const questionLedger = f.repository.getChat(question.chatId).tokenLedger, approvalLedger = f.repository.getChat(approval.chatId).tokenLedger;
  assert.equal(parentLedger.totals.completionCount, 3); assert.equal(questionLedger.totals.completionCount, 3); assert.equal(approvalLedger.totals.completionCount, 2);
  assert.equal(parentLedger.totals.totalTokens, 45); assert.equal(questionLedger.totals.totalTokens, 45); assert.equal(approvalLedger.totals.totalTokens, 30);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM chat_usage_receipts').get().n, f.calls.length);
  assert.equal(f.calls.length, 8); assert.ok(parentLedger.entries.every(entry => entry.source.kind === 'main'));
  assert.ok(questionLedger.entries.every(entry => entry.modelId === 'question-model'));
  assert.ok(approvalLedger.entries.every(entry => entry.modelId === 'approval-model'));
  assert.deepEqual(f.installation.errors, []);
});

test('a skill continues through a failed review and a passing recheck to the next milestone', { timeout: 45000 }, async t => {
  const config = { enabled: true, types: { reviewer: { enabled: true } } };
  const skillBody = 'After the review passes, write the next milestone.';
  const f = await environment.fixture(t, { chats: { build: {} }, subAgentTypes: config,
    toolNames: ['spawn_sub_agent', 'save_file'], loadSkill: async () => ({ body: skillBody }),
    install: (runtime, adapters) => installFamily(runtime, adapters, config),
    respond(body) {
      const input = lastUser(body);
      if (input.includes('[Sub-agent finished]')) {
        const instructions = body.messages.find(row => row.role === 'system')?.content ?? '';
        if (!instructions.includes(skillBody)) return 'Review received.';
        if (body.messages.at(-1).tool_call_id === 'repair') return [tool('spawn_sub_agent', {
          type: 'reviewer', task: 'Recheck the cold start', wait: false }, 'recheck')];
        if (body.messages.at(-1).role === 'tool') return 'Step complete.';
        if (input.includes('Missing cold-start check')) return [tool('save_file', {
          path: 'repair.txt', content: 'Cold-start finding addressed.' }, 'repair')];
        return [tool('save_file', { path: 'next-milestone.txt', content: 'Verified and continued.' }, 'next-milestone')];
      }
      if (input.includes('Recheck the cold start')) return [
        tool('report_outcome', { outcome: 'pass', summary: 'Recheck passed.', evidence: ['Cold start succeeds.'] }, 'pass-report'),
        tool('save_file', { path: 'skipped.txt', content: 'Should never execute.' }, 'after-report'),
      ];
      if (input.includes('Review the cold start')) {
        if (body.messages.at(-1).role !== 'tool') return [tool('report_outcome', {
          outcome: 'fail', summary: 'Needs repair.', evidence: ['Cold start.'] }, 'incomplete-report')];
        return [tool('report_outcome', { outcome: 'fail', summary: 'Needs repair.',
          blockers: ['Missing cold-start check'] }, 'fail-report')];
      }
      if (body.messages.at(-1).role === 'tool') return 'Waiting for review.';
      return [tool('spawn_sub_agent', { type: 'reviewer', task: 'Review the cold start', wait: false }, 'review')];
    },
  });
  f.settings.meta.toolSecurity.permissionLevel = 'full';
  const admitted = await f.request('/api/chats/build/commands', { action: 'send', text: 'Complete both milestones.',
    clientRequestId: 'start', intent: { version: 1, skill: { id: 'build-plan', source: 'slash' } } });
  assert.equal(admitted.status, 202);
  const wakes = await until(() => {
    const rows = f.repository.listCommands({ chatId: 'build' }).filter(row => row.command.provenance.kind === 'delegation_result');
    return rows.length === 2 && rows.every(row => row.state === 'settled') && rows;
  }, 'two parent continuations', 20000);
  assert.ok(wakes.every(row => row.captured.turnIntent.skillBody === skillBody && !row.command.intent));
  assert.equal(await fs.readFile(path.join(f.workspace, 'repair.txt'), 'utf8'), 'Cold-start finding addressed.');
  assert.equal(await fs.readFile(path.join(f.workspace, 'next-milestone.txt'), 'utf8'), 'Verified and continued.');
  await assert.rejects(fs.access(path.join(f.workspace, 'skipped.txt')), { code: 'ENOENT' });
  const receipts = f.repository.listCommands().filter(row => row.runId && row.command.provenance.sourceChatId === 'build')
    .flatMap(row => f.repository.readTranscript(row.chatId).messages.filter(message => message.role === 'tool'));
  assert.match(receipts.find(row => row.tool_call_id === 'incomplete-report').content, /requires "blockers"/);
  assert.match(receipts.find(row => row.tool_call_id === 'after-report').content, /Skipped/);
  for (const id of ['fail-report', 'pass-report']) {
    assert.deepEqual(receipts.filter(row => row.tool_call_id === id).map(row => row.content), ['Outcome recorded.']);
  }
});

test('an ordinary skill can delegate to an explicitly selected model in a paired composer worktree', { timeout: 75000 }, async t => {
  const config = { enabled: true, types: { generalPurpose: { enabled: true } } };
  const f = await environment.fixture(t, { chats: { 'factory-family': { worktreeEnabled: true } }, subAgentTypes: config,
    toolNames: ['execute_command', 'spawn_sub_agent', 'read_file'],
    loadSkill: async id => (await import('../../server/skills/scan.js')).getSkillById(process.cwd(), id),
    async install(runtime, adapters) {
      const cwd = path.join(adapters.workspace, 'frontend');
      const backend = path.join(adapters.workspace, 'backend');
      await fs.mkdir(cwd);
      await fs.mkdir(backend);
      execFileSync('git', ['init', '-b', 'backend-main'], { cwd: backend });
      execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','--allow-empty','-m','Backend'], { cwd: backend });
      installChatWorkspaces(runtime);
      adapters.modelAdapters.listModels = async () => [{ id: 'model' }, { id: 'ux-model' }];
      adapters.modelAdapters.readCapabilities = async () => ({ models: { model: { tool_use: true }, 'ux-model': { tool_use: true } } });
      const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true });
      git('init', '-b', 'main');
      git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','--allow-empty','-m','Initial project');
      return installFamily(runtime, adapters, config, input => resolveDelegationWorkspace(runtime, input));
    },
    async respond(body) {
      const input = lastUser(body);
      if (body.model === 'ux-model') return [tool('report_outcome', { outcome: 'pass', summary: 'Reviewed the UX.', evidence: ['Inspected the shared checkout.'] }, 'ux-report')];
      if (input.includes('Delegate the UX review')) {
        if (body.messages.at(-1).role === 'tool') return 'UX review received.';
        return [tool('spawn_sub_agent', { type: 'generalPurpose', task: 'Review UX', wait: true, workspace_strategy: 'shared',
          target: { providerId: f.providerId, modelId: 'ux-model' } }, 'spawn-ux')];
      }
      throw new Error('Unexpected model input: ' + input);
    },
  });
  f.settings.meta.toolSecurity.permissionLevel = 'full';
  const prompt = 'Delegate the UX review';
  const review = await f.request('/api/chats/factory-family/commands', { action: 'send', text: prompt, clientRequestId: 'ux-review',
    intent: { version: 1, skill: { id: 'factory', source: 'slash', input: prompt } } });
  assert.equal(review.status, 202);
  const ux = await until(() => f.repository.listCommands().find(row => row.runId && row.command.modelSelection.modelId === 'ux-model' && row.state === 'settled'), 'shared UX assignment', 20000)
    .catch(error => assert.fail(error.message + JSON.stringify({ calls: f.calls.slice(-5).map(body => [body.model, lastUser(body).slice(-160)]),
      commands: f.repository.listCommands({ chatId: 'factory-family' }).map(row => [row.state, row.error]),
      tools: f.db.prepare('SELECT result_json FROM chat_tool_invocations WHERE tool_call_id=?').all('spawn-ux') })));
  const child = await f.runtime.context.resolveTarget(ux.chatId);
  assert.equal(child.scope.canonicalKey, (await f.runtime.context.resolveTarget('factory-family')).scope.canonicalKey);
  await until(() => f.runtime.taskDelivery.tasks.getResult(ux.runId)?.status === 'completed', 'completed UX result');
  await f.runtime.service.idle();
  execFileSync('git', ['switch', '-c', 'replaced-branch'], { cwd: path.join(child.scope.canonicalKey, 'backend') });
  await assert.rejects(f.runtime.context.resolveTarget(ux.chatId), /checkout for backend changed/);
});
