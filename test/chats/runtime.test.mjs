import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { upsertMessageRow } from '../../server/config/sessions-import.js';

const savedEnv = Object.fromEntries(['MINNOW_HOME', 'MINNOW_AGENT_CONVERSATIONS', 'MINNOW_ORDINARY_CHAT_EXECUTION', 'NODE_ENV', 'TOOLS_ALLOW_ALL_PATHS'].map(key => [key, process.env[key]]));
let root, composer, modules;
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-production-chat-'));
  process.env.MINNOW_HOME = path.join(root, 'home');
  process.env.MINNOW_AGENT_CONVERSATIONS = '1'; process.env.NODE_ENV = 'test'; process.env.TOOLS_ALLOW_ALL_PATHS = '1';
  delete process.env.MINNOW_ORDINARY_CHAT_EXECUTION;
  const imports = await Promise.all([
    import('../../scripts/build-headless-runner.mjs'), import('../../server/chats/runtime.js'),
    import('../../server/chats/repository.js'), import('../../server/config/sessions-schema.js'),
    import('../../server/config/home.js'), import('../../server/config/store.js'),
    import('../../server/providers/store.js'), import('../../server/workspace/open-workspaces.js'),
    import('../../server/chat-turns/middleware.js'), import('../../server/runtime/path-access.js'),
    import('../../server/chats/middleware.js'), import('../../server/tools/builtin-catalog.js'),
    import('../../server/chats/policy.js'), import('../../server/generations/store.js'),
    import('../../server/config/sessions-db.js'),
  ]);
  modules = Object.assign({}, ...imports);
  modules.resetMinnowHomeCache(); await modules.ensureMinnowLayout();
  await modules.writeConfigJson('config.json', { toolSecurity: { permissionLevel: 'full' } });
  const { outfile } = await modules.buildChatPreparation({ outfile: path.join(root, 'composer.mjs'), logLevel: 'error' });
  composer = await import(pathToFileURL(outfile).href);
});
after(async () => {
  modules?.deleteGenerationsForProviderShutdown(); modules?.closeSessionsDb();
  for (const [key, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  modules?.resetMinnowHomeCache();
  if (root) await fs.rm(root, { recursive: true, force: true });
});
const raw = (kind, id, body) => '---\nid: ' + id + '\nkind: ' + kind + '\nlabel: ' + id + '\nversion: 1\n---\n' + body;
const toolCall = (name, args, id = 'call') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
function upstreamReply(response, value = 'Completed') {
  const calls = Array.isArray(value);
  const delta = calls ? { tool_calls: value.map((call, index) => ({ ...call, index })) } : { content: value };
  response.setHeader('Content-Type', 'text/event-stream');
  response.end('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\ndata: ' +
    JSON.stringify({ choices: [{ delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
}
async function fixture(t, respond, extraNames = [], runtimeOptions = {}, beforeStart) {
  const workspace = await fs.mkdtemp(path.join(root, 'workspace-')); modules.openWorkspace(workspace);
  let runtime, server, db, upstream;
  t.after(async () => {
    await runtime?.dispose();
    for (const listener of [server, upstream]) {
      listener?.closeAllConnections();
      if (listener?.listening) await new Promise(resolve => listener.close(resolve));
    }
    modules.closeWorkspace(workspace); if (db?.open) db.close();
  });
  await fs.writeFile(path.join(workspace, 'AGENTS.md'), 'Production fixture workspace instructions.');
  const calls = [];
  upstream = http.createServer(async (request, response) => {
    if (request.method === 'GET') { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ data: [{ id: 'model' }] })); return; }
    let body = ''; for await (const chunk of request) body += chunk;
    const input = JSON.parse(body); calls.push(input);
    try { upstreamReply(response, await respond(input, calls.length)); }
    catch (error) { response.statusCode = 500; response.end(String(error)); }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const providerId = 'runtime-' + path.basename(workspace).replace(/[^A-Za-z0-9_-]/g, '').toLowerCase();
  const provider = await modules.createProvider({ id: providerId, label: 'Runtime fixture', apiKind: 'openai-v1',
    baseUrl: 'http://127.0.0.1:' + upstream.address().port });
  db = new Database(':memory:'); db.pragma('foreign_keys=ON'); modules.initSessionsSchema(db);
  const repository = modules.createChatRepository({ db });
  for (const id of ['chat', 'legacy']) repository.createChat({ id, name: id, workspacePath: workspace, providerId, modelId: 'model', modeId: 'build' });
  db.prepare('DELETE FROM chat_conversation_state WHERE chat_id=?').run('legacy');
  const names = ['read_file', 'save_file', 'wait', ...extraNames];
  const settings = { meta: { features: { memoryInjection: false, codeMapInjectionDefault: false, contextDocumentsInjectionDefault: true },
    toolSecurity: { permissionLevel: 'full' }, thinking: { defaultMode: 'off', thinkingBudgetTokens: null } },
    tools: { enabled: {}, permissions: { default: Object.fromEntries(names.map(name => [name, 'full'])) } }, rules: { version: 2, enabled: false, groups: [], rules: [] } };
  const preparationAdapters = {
    loadComposer: async () => composer, readSettings: async () => settings,
    listTools: async () => modules.BUILT_IN_TOOLS.filter(row => names.includes(row.id)).map(row => row.definition),
    loadWorkAgents: async () => ({ agents: [{ id: 'builder', label: 'Builder', kind: 'work-agent', version: '1', defaultForModes: ['build'], allowedTools: null }], overrides: {} }),
    loadSubAgentTypes: async () => ({ enabled: true, types: {}, defaultContextEnforcementPolicy: 'compact' }),
    loadPromptSources: async () => ({ builtinRaw: {
      'base/default.full.md': raw('base', 'default', 'REAL SHARED COMPOSER {{mode}} {{cwd}}'),
      'work-agents/builder/agent.full.md': raw('work-agent', 'builder', 'Build the requested feature.'),
      'info/general-assistant.full.md': raw('info', 'general-assistant', 'Current project context.'),
    }, userRaw: {} }),
    readTranscript: async chatId => repository.readTranscript(chatId),
    resolveModelContextLimit: async () => 32000,
  };
  const modelAdapters = { listProviders: async () => [provider], listModels: async () => [{ id: 'model' }],
    readCapabilities: async () => ({ models: { model: { tool_use: true, vision: false, ...runtimeOptions.modelCapabilities } } }), modelAvailability: async () => ({ available: true }) };
  const turns = modules.createChatTurnRegistry({ generations: () => [],
    isServerOwned: id => repository.getChat(id).chatCommandVersion === 1,
    extraTurns: () => runtime?.listTurns() ?? [], onRelease: (chatId, ownerId) => runtime?.releaseLegacy(chatId, ownerId),
  });
  runtime = modules.createProductionChatRuntime({ ...runtimeOptions, repository, turns, preparationAdapters, modelAdapters });
  const chatMiddleware = modules.createChatMiddleware({ getRuntime: () => runtime });
  const turnMiddleware = modules.createChatTurnsMiddleware(turns);
  server = http.createServer((req, res) => {
    if (req.headers['x-fixture-host'] === '1') req.minnowAuth = { kind: 'host' };
    modules.runWithViewWorkspace(workspace, () =>
      chatMiddleware(req, res, () => turnMiddleware(req, res, () => { res.statusCode = 404; res.end('{}'); })));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await beforeStart?.({ repository, db, workspace, runtime });
  await runtime.start();
  async function request(route, body, timeoutMs = 5000, asHost = false, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + route,
      { method, headers: { 'Content-Type': 'application/json', 'X-Minnow-Chat-Protocol': '1',
        ...(asHost ? { 'X-Fixture-Host': '1' } : {}) }, signal: AbortSignal.timeout(timeoutMs),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  }
  return { workspace, repository, db, runtime, turns, request, calls, settings };
}

for (const kind of ['goal', 'checklist']) {
  test(`ordinary managed follow-up treats the completed ${kind} as history on the provider wire`, async t => {
    const goal = kind === 'goal';
    const todos = [{ text: 'Verify build', status: 'completed' }];
    const f = await fixture(t, (_input, round) => {
      if (!goal && round === 1) return [toolCall('todo_write', { todos })];
      return round === (goal ? 1 : 2) ? 'Build verified.' : 'Four.';
    }, ['todo_write']);
    async function send(text, clientRequestId, goalDriven = false) {
      const result = await f.request('/api/chats/chat/commands', {
        action: 'send', text, clientRequestId, intent: { version: 1, goalDriven },
      });
      assert.equal(result.status, 202, JSON.stringify(result.body));
      await f.runtime.service.idle('chat');
    }
    const directive = 'Continue working toward the active goal.\n\nGoal: Verify build';
    await send(goal ? directive : 'Verify build', 'initial', goal);
    if (goal) {
      // The managed verifier saves achievement in chat metadata, not a user row.
      const achieved = { conditionText: 'Verify build', startedAt: 1, turnCount: 2, tokenBaseline: 0, achieved: true };
      f.db.prepare("UPDATE chats SET meta_json=json_set(meta_json,'$.activeGoal',json(?)) WHERE id=?")
        .run(JSON.stringify(achieved), 'chat');
      assert.match(f.calls[0].messages.at(-1).content, /continuation toward/);
    } else assert.deepEqual(f.repository.readTranscript('chat').meta.todos, todos);
    await send('What is two plus two?', 'question');
    assert.equal(f.calls.length, goal ? 2 : 3);
    const { messages } = f.calls.at(-1);
    assert.ok(messages.some(row => goal ? row.content === directive : row.role === 'tool' && row.content.includes('completed')));
    assert.equal(messages[0].content, f.calls[0].messages[0].content);
    assert.match(messages.at(-1).content, /What is two plus two\?$/);
    assert.match(messages.at(-1).content, goal ? /goal is complete/i : /checklist is complete/i);
    assert.match(messages.at(-1).content, /do not resume/i);
    assert.equal(f.repository.readTranscript('chat').messages.at(-2).content, 'What is two plus two?');
  });
}

test('startup recovers an interrupted command and permits fresh work without a review form', { timeout: 15000 }, async t => {
  const executionId = 'interrupted-shell';
  const f = await fixture(t, () => 'Continued.', [], {}, async ({ repository, db, workspace }) => {
    await promisify(execFile)('git', ['init'], { cwd: workspace, windowsHide: true });
    await fs.writeFile(path.join(workspace, 'kept.txt'), 'Original effect');
    const fence = repository.claimExecution({ chatId: 'chat', executionId, ownerId: 'minnow-server' });
    repository.recordToolIntent({ chatId: 'chat', executionId, invocationId: 'shell-intent', toolCallId: 'shell-call',
      toolName: 'execute_command', input: { command: 'should never run' } }, { fence });
    const prefix = 'm-' + createHash('sha256').update(executionId).digest('hex').slice(0, 32) + '-';
    repository.appendMessage('chat', { role: 'user', content: 'Original request' }, { fence, messageId: 'original' });
    repository.appendMessage('chat', { role: 'assistant', content: '', tool_calls: [toolCall('execute_command', { command: 'should never run' }, 'shell-call')] },
      { fence, messageId: prefix + '1' });
    db.prepare("INSERT INTO chat_workspace_checkpoints VALUES (?,?,'chat',?,'executing',?)")
      .run(executionId, 'shell-call', workspace, JSON.stringify({ cwd: workspace, pre: { sha: 'old-baseline' } }));
  });
  assert.equal(f.calls.length, 0);
  assert.equal(f.repository.getExecution(executionId).status, 'stopped');
  assert.equal(f.repository.getExecution(executionId).result.automaticRecovery.quiescence.verified, true);
  assert.equal(f.repository.getToolInvocation('shell-intent').result.indeterminate, true);
  assert.equal(f.db.prepare('SELECT state FROM chat_workspace_checkpoints WHERE execution_id=?').get(executionId).state, 'retired');
  assert.equal(await fs.readFile(path.join(f.workspace, 'kept.txt'), 'utf8'), 'Original effect');
  assert.deepEqual(f.repository.readTranscript('chat').messages.map(row => row.role), ['user', 'assistant', 'tool', 'user']);
  const accepted = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Check the current state', clientRequestId: 'after-recovery' });
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  await f.runtime.service.idle('chat');
  assert.equal(f.repository.getCommand(accepted.body.receipt.commandId).state, 'settled');
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].messages.some(message => message.role === 'tool' && /outcome is unknown/.test(message.content)));
});

test('a queued follow-up waits for the interrupted command to stop and then runs once', { timeout: 15000 }, async t => {
  let running = true;
  const executionId = 'interrupted-live-command';
  const f = await fixture(t, () => 'Continued.', [], {}, async ({ repository, workspace, runtime }) => {
    await promisify(execFile)('git', ['init'], { cwd: workspace, windowsHide: true });
    const fence = repository.claimExecution({ chatId: 'chat', executionId, ownerId: 'minnow-server' });
    repository.recordToolIntent({ chatId: 'chat', executionId, invocationId: 'live-intent', toolCallId: 'live-call',
      toolName: 'execute_command', input: { command: 'should never run' } }, { fence });
    runtime.listInterruptedRuns = async () => running ? [{ runId: 'live-run', command: 'live', pid: null, orphaned: true }] : [];
  });
  assert.equal(f.repository.getExecution(executionId).status, 'recovery_required');
  const accepted = await f.request('/api/chats/chat/commands', { action: 'send', text: 'A new follow-up', clientRequestId: 'queued-during-recovery' });
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  await f.runtime.service.idle('chat');
  const commandId = accepted.body.receipt.commandId;
  assert.equal(f.repository.getCommand(commandId).state, 'queued');
  assert.equal(f.calls.length, 0);
  running = false;
  for (let attempt = 0; attempt < 100 && f.repository.getCommand(commandId).state !== 'settled'; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(f.repository.getExecution(executionId).status, 'stopped');
  assert.equal(f.repository.getCommand(commandId).state, 'settled');
  assert.equal(f.calls.length, 1);
});

test('an interrupted command that keeps running is stopped after the grace period so the chat recovers', { timeout: 15000 }, async t => {
  const { INTERRUPTED_RUN_GRACE_MS } = await import('../../server/chats/runtime.js');
  const executionId = 'interrupted-hung-command';
  const hung = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { hung.kill('SIGKILL'); } catch { /* gone */ } });
  const alive = () => { try { process.kill(hung.pid, 0); return true; } catch { return false; } };
  let clock = 1_000_000;
  const f = await fixture(t, () => 'Continued.', [], { now: () => clock }, async ({ repository, workspace, runtime }) => {
    await promisify(execFile)('git', ['init'], { cwd: workspace, windowsHide: true });
    const fence = repository.claimExecution({ chatId: 'chat', executionId, ownerId: 'minnow-server' });
    repository.recordToolIntent({ chatId: 'chat', executionId, invocationId: 'hung-intent', toolCallId: 'hung-call',
      toolName: 'execute_command', input: { command: 'hangs forever' } }, { fence });
    runtime.listInterruptedRuns = async () => alive()
      ? [{ runId: 'hung-run', command: 'hangs forever', pid: hung.pid, orphaned: true, toolCallId: 'hung-call' }] : [];
  });
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(f.repository.getExecution(executionId).status, 'recovery_required', 'the grace period has not elapsed');
  assert.equal(alive(), true);
  clock += INTERRUPTED_RUN_GRACE_MS;
  // On Windows the process tree is killed through taskkill, which returns before the process is gone.
  for (let attempt = 0; attempt < 200 && (f.repository.getExecution(executionId).status === 'recovery_required' || alive()); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(alive(), false);
  assert.equal(f.repository.getExecution(executionId).status, 'stopped');
});

test('production managed HTTP send runs the shared composer/transport/canonical host without UI or a report tool', { timeout: 15000 }, async t => {
  const f = await fixture(t, () => 'Root managed prose.');
  const accepted = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Do the work', clientRequestId: 'root-work' });
  assert.equal(accepted.status, 202); await f.runtime.service.idle('chat');
  const command = f.repository.getCommand(accepted.body.receipt.commandId);
  assert.equal(command.state, 'settled'); assert.equal(command.result.outcome, 'no_report');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].tools.some(row => row.function.name === 'report_outcome'), false);
  assert.match(f.calls[0].messages[0].content, /REAL SHARED COMPOSER build/);
  assert.match(f.calls[0].messages[0].content, /Production fixture workspace instructions/);
  assert.deepEqual(f.repository.readTranscript('chat').messages.map(row => row.role), ['user', 'assistant']);
  const receipt = await f.request('/api/chat-commands/' + command.commandId);
  assert.equal(receipt.body.receipt.assistantFinal, 'Root managed prose.');
  const rawClaim = await f.request('/api/chat-turns', { action: 'claim', chatId: 'chat', ownerId: 'late-renderer' });
  assert.equal(rawClaim.status, 409); assert.equal(rawClaim.body.ok, false);
});

test('retired-engine history is read-only while a new root adopts on its first send and runs without a renderer', { timeout: 30000 }, async t => {
  const f = await fixture(t, () => 'Server-owned from the first send.');
  const dbRows = [{ role: 'user', content: 'Saved earlier task' },
    { role: 'assistant', content: '', tool_calls: [toolCall('save_file', { path: 'old.txt', content: 'historical' }, 'saved-old-call')] },
    { role: 'tool', tool_call_id: 'saved-old-call', content: 'Saved previously' }, { role: 'assistant', content: 'Earlier task complete' }];
  for (const [index, row] of dbRows.entries()) f.repository.getDatabase().prepare('INSERT INTO messages(chat_id,seq,payload_json,row_hash) VALUES(?,?,?,?)')
    .run('legacy', index, JSON.stringify(row), 'fixture-' + index);
  f.db.prepare('UPDATE chats SET message_count=? WHERE id=?').run(dbRows.length, 'legacy');
  const capability = await f.request('/api/chats/capabilities');
  assert.equal(capability.body.ordinaryExecution.admissionEnabled, true);
  const refused = await f.request('/api/chats/legacy/commands', { action: 'send', text: 'Continue on server', clientRequestId: 'legacy-send' });
  assert.equal(refused.status, 409); assert.match(refused.body.error.message, /read-only/);
  assert.equal(f.calls.length, 0); assert.deepEqual(f.repository.readTranscript('legacy').messages, dbRows);
  assert.equal(f.repository.getChat('legacy').chatCommandVersion, undefined);
  f.db.prepare('DELETE FROM chat_conversation_state WHERE chat_id=?').run('chat');
  const accepted = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Start on server', clientRequestId: 'first-send' });
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body)); await f.runtime.service.idle('chat');
  assert.equal(f.repository.getCommand(accepted.body.receipt.commandId).state, 'settled');
  assert.equal(f.calls.length, 1); assert.equal(f.repository.getChat('chat').chatCommandVersion, 1);
  const recorded = f.repository.getCommand(accepted.body.receipt.commandId).result.timings;
  assert.equal(recorded.intervalsOverlap, true);
  assert.ok(recorded.totals.host_execution.count > 0);
  assert.ok(recorded.events.every(row => row.correlationId));
  await assert.rejects(fs.access(path.join(f.workspace, 'old.txt')), { code: 'ENOENT' });
});

test('ordinary HTTP Local clears a saved worktree preference before the first send', { timeout: 15000 }, async t => {
  const f = await fixture(t, () => 'Ran locally.');
  const git = args => promisify(execFile)('git', args, { cwd: f.workspace, windowsHide: true });
  await git(['init']); await git(['config', 'user.name', 'Fixture']); await git(['config', 'user.email', 'fixture@example.invalid']);
  await git(['add', '.']); await git(['commit', '-m', 'seed']);
  f.db.prepare("UPDATE chats SET meta_json=json_set(meta_json,'$.worktreeEnabled',json('true')) WHERE id='chat'").run();
  const local = await f.request('/api/chats/chat/workspace', { action: 'local', expectedIntentId: null, clientRequestId: 'cancel-deferred' });
  assert.equal(local.status, 200, JSON.stringify(local.body));
  assert.equal(local.body.chat.worktreeEnabled, false);
  assert.equal(f.runtime.workspacePreparation.read('chat'), null);
  assert.equal(f.calls.length, 0);

  const sent = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Use my local folder', clientRequestId: 'first-local' });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await f.runtime.service.idle('chat');
  const command = f.repository.getCommand(sent.body.receipt.commandId);
  assert.equal(command.state, 'settled');
  assert.equal(command.captured.workspacePreparation, undefined);
  assert.equal(command.captured.scope.workspaceId, (await f.runtime.context.resolveTarget('chat')).scope.workspaceId);
  assert.equal(f.repository.getChat('chat').worktreeRoot, '');
  assert.equal(f.calls.length, 1);
});

test('an existing Local chat can attach and manually create a checkout without starting a turn', { timeout: 45000 }, async t => {
  const f = await fixture(t, () => 'Done.');
  const git = (args, cwd = f.workspace) => promisify(execFile)('git', args, { cwd, windowsHide: true });
  await git(['init', '-b', 'main']); await git(['config', 'user.name', 'Fixture']); await git(['config', 'user.email', 'fixture@example.invalid']);
  await git(['add', '.']); await git(['commit', '-m', 'seed']);
  const picked = path.join(f.workspace, '.worktrees', 'existing');
  await git(['worktree', 'add', '-b', 'existing', picked]);
  const initial = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Start in Local', clientRequestId: 'first-local-turn' });
  assert.equal(initial.status, 202, JSON.stringify(initial.body));
  await f.runtime.service.idle('chat');
  assert.equal(f.calls.length, 1);
  const route = '/api/chats/chat/workspace';
  const denied = await f.request(route, { action: 'attach', expectedIntentId: null, path: path.dirname(f.workspace) });
  assert.ok(denied.status >= 400);
  const attached = await f.request(route, { action: 'attach', expectedIntentId: null, path: picked });
  assert.equal(attached.status, 200, JSON.stringify(attached.body));
  assert.equal(attached.body.chat.gitBranch, 'existing');
  assert.equal(attached.body.chat.chatWorktreeManaged, false);
  assert.equal(await fs.realpath(attached.body.chat.worktreeRoot), await fs.realpath(picked));
  const followup = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Continue in the picked checkout', clientRequestId: 'attached-turn' });
  assert.equal(followup.status, 202, JSON.stringify(followup.body));
  await f.runtime.service.idle('chat');
  assert.equal(f.repository.getCommand(followup.body.receipt.commandId).state, 'settled');
  assert.equal(f.calls.length, 2);
  await git(['switch', '-c', 'changed-externally'], picked);
  assert.ok((await f.request('/api/chats/chat')).status >= 400, 'an attached branch must still match its saved identity');
  const pin = await f.request(route);
  assert.equal(pin.status, 200, JSON.stringify(pin.body));
  assert.equal(pin.body.intentId, attached.body.chat.workspacePreparation.intent.id);
  const local = await f.request(route, { action: 'local', expectedIntentId: pin.body.intentId });
  assert.equal(local.status, 200, JSON.stringify(local.body));
  assert.equal(local.body.chat.worktreeRoot, '');
  await git(['switch', 'existing'], picked);
  const enabled = await f.request(route, { action: 'enable', expectedIntentId: null });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  const refreshed = await f.request('/api/chats/chat');
  assert.equal(refreshed.body.frame.fields.worktreeEnabled, true);
  assert.equal(refreshed.body.frame.fields.worktreeRoot, '');
  const created = await f.request(route, { action: 'create', expectedIntentId: null,
    branch: 'feature/manual', baseRef: 'refs/heads/main', checkoutExisting: false }, 30000);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.chat.workspacePreparation.status, 'ready');
  assert.equal(created.body.chat.gitBranch, 'feature/manual');
  assert.equal(created.body.chat.chatWorktreeManaged, true);
  const switched = await f.request(route, { action: 'attach', expectedIntentId: created.body.chat.workspacePreparation.intent.id, path: picked });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  const restored = await f.request(route, { action: 'attach', expectedIntentId: switched.body.chat.workspacePreparation.intent.id,
    path: created.body.chat.worktreeRoot });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(restored.body.chat.workspacePreparation.intent.id, created.body.chat.workspacePreparation.intent.id);
  assert.equal((await git(['branch', '--show-current'])).stdout.trim(), 'main');
  assert.equal((await git(['branch', '--show-current'], picked)).stdout.trim(), 'existing');
  assert.equal(f.calls.length, 2, 'changing or creating a checkout never starts inference');
  assert.equal(f.repository.readTranscript('chat').messages.length, 4);
});

test('Enable worktree after a settled Local turn prepares the next send', { timeout: 30000 }, async t => {
  const f = await fixture(t, () => 'Done.');
  const git = args => promisify(execFile)('git', args, { cwd: f.workspace, windowsHide: true });
  await git(['init']); await git(['config', 'user.name', 'Fixture']); await git(['config', 'user.email', 'fixture@example.invalid']);
  await git(['add', '.']); await git(['commit', '-m', 'seed']);
  const send = key => f.request('/api/chats/chat/commands', { action: 'send', text: key, clientRequestId: key });
  assert.equal((await send('local-turn')).status, 202);
  await f.runtime.service.idle('chat');
  assert.equal(f.repository.getChat('chat').worktreeRoot, '');
  const enabled = await f.request('/api/chats/chat/workspace', { action: 'enable', expectedIntentId: null });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.equal((await f.request('/api/chats/chat')).body.frame.fields.worktreeEnabled, true);
  assert.equal(f.runtime.workspacePreparation.read('chat'), null);
  assert.equal((await send('isolated-turn')).status, 202);
  await f.runtime.service.idle('chat');
  const final = f.repository.getChat('chat');
  assert.equal(final.workspacePreparation?.status, 'ready', final.workspacePreparation?.error);
  assert.notEqual(final.worktreeRoot, '');
  assert.equal(f.calls.length, 2);
});

test('ordinary HTTP worktree sends stay isolated until an authenticated read reconciles a deleted worktree', { timeout: 30000 }, async t => {
  const f = await fixture(t, input => input.messages.some(row => row.role === 'tool')
    ? 'Verified isolated checkout.' : [toolCall('save_file', { path: 'isolated.txt', content: 'only in checkout' }, 'isolated-write')]);
  const git = args => promisify(execFile)('git', args, { cwd: f.workspace, windowsHide: true });
  await git(['init']); await git(['config', 'user.name', 'Fixture']); await git(['config', 'user.email', 'fixture@example.invalid']);
  await git(['add', '.']); await git(['commit', '-m', 'seed']);
  f.db.prepare("UPDATE chats SET meta_json=json_set(meta_json,'$.worktreeEnabled',json('true')) WHERE id='chat'").run();
  const deferred = await f.request('/api/chats/chat/workspace', { action: 'enable', expectedIntentId: null });
  assert.equal(deferred.status, 200, JSON.stringify(deferred.body));
  const first = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Use isolated worktree', clientRequestId: 'worktree-first' });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const initial = f.repository.getCommand(first.body.receipt.commandId);
  assert.ok(initial.captured.workspacePreparation?.id);
  const stale = await f.request('/api/chats/chat/workspace', { action: 'local', expectedIntentId: null, clientRequestId: 'stale-cancel-deferred' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'stale_revision');
  await f.runtime.service.idle('chat');
  const saved = f.repository.getChat('chat');
  assert.equal(saved.workspacePreparation.status, 'ready', saved.workspacePreparation.error);
  assert.equal(f.repository.getCommand(initial.commandId).state, 'settled', JSON.stringify(f.repository.getCommand(initial.commandId)));
  assert.ok(saved.worktreeRoot && saved.worktreeRoot !== f.workspace);
  assert.match(f.calls[0].messages[0].content, new RegExp(saved.worktreeRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), 'prompt cwd must be the final checkout');
  assert.equal(await fs.readFile(path.join(saved.worktreeRoot, 'isolated.txt'), 'utf8'), 'only in checkout');
  await assert.rejects(fs.access(path.join(f.workspace, 'isolated.txt')), { code: 'ENOENT' });
  const second = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Continue there', clientRequestId: 'worktree-next' });
  assert.equal(second.status, 202, JSON.stringify(second.body)); await f.runtime.service.idle('chat');
  assert.equal(f.repository.getCommand(second.body.receipt.commandId).state, 'settled');
  assert.equal(f.repository.getChat('chat').worktreeRoot, saved.worktreeRoot);
  const snapshot = await f.request('/api/chats/chat');
  assert.equal(snapshot.body.chat.workspacePreparation.intent.id, initial.captured.workspacePreparation.id);

  const history = f.repository.readTranscript('chat');
  const callsBeforeRecovery = f.calls.length;
  const queued = f.repository.admitCommand({
    version: 1, chatId: 'chat', commandId: 'old-checkout-input', kind: 'send', requestedAt: 1, message: 'Queued for old checkout',
    provenance: { version: 1, actor: 'human', source: 'composer', kind: 'human_message' },
  }, { producerId: 'human', requestKey: 'old-checkout-input' });
  await fs.rm(path.join(saved.worktreeRoot, 'isolated.txt'));
  await git(['worktree', 'remove', saved.worktreeRoot]);
  const blocked = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Do not silently run locally', clientRequestId: 'orphan-send' });
  assert.equal(blocked.status, 403);
  assert.equal((await f.request('/api/chats/chat?view=navigation')).status, 403, 'non-host reads do not detach');
  assert.equal(f.repository.getChat('chat').worktreeRoot, saved.worktreeRoot);
  const reads = await Promise.all([f.request('/api/chats/chat?view=navigation', undefined, 5000, true), f.request('/api/chats/chat/requests', undefined, 5000, true)]);
  assert.deepEqual(reads.map(result => result.status), [200, 200], JSON.stringify(reads));
  const local = f.repository.getChat('chat');
  assert.equal(local.worktreeRoot || '', '');
  assert.equal(local.workspacePreparation, null);
  const restored = await f.request('/api/chats/chat');
  assert.equal(restored.body.frame.fields.worktreeRoot, '');
  assert.equal(restored.body.frame.fields.chatWorktreeManaged, false);
  assert.equal(restored.body.frame.fields.pendingMessageQueue.length, 0);
  assert.equal(f.repository.getCommand(queued.commandId).state, 'cancelled');
  assert.equal(f.repository.getCommand(queued.commandId).result.disposition, 'worktree_removed');
  assert.deepEqual(f.repository.readTranscript('chat').messages, history.messages);
  assert.equal(f.calls.length, callsBeforeRecovery, 'recovering the checkout never runs inference');
  assert.equal((await f.runtime.context.resolveTarget('chat')).scope.workspaceId, saved.workspacePreparation.intent.sourceWorkspaceId);
  const next = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Continue in Local', clientRequestId: 'after-worktree-removal' });
  assert.equal(next.status, 202, JSON.stringify(next.body));
  await f.runtime.service.idle('chat');
  const resumed = f.repository.getCommand(next.body.receipt.commandId);
  assert.equal(resumed.state, 'settled');
  assert.equal(resumed.captured.scope.workspaceId, saved.workspacePreparation.intent.sourceWorkspaceId);
  assert.equal(f.calls.length, callsBeforeRecovery + 1);
});

test('failed worktree dependency setup has HTTP Retry and explicit Local without replaying the accepted inference', { timeout: 45000 }, async t => {
  const f = await fixture(t, () => 'Must not run during setup');
  const git = args => promisify(execFile)('git', args, { cwd: f.workspace, windowsHide: true });
  await git(['init']); await git(['config', 'user.name', 'Fixture']); await git(['config', 'user.email', 'fixture@example.invalid']);
  await fs.writeFile(path.join(f.workspace, 'package.json'), JSON.stringify({ name: 'workspace-http-fixture', version: '1.0.0', private: true,
    scripts: { install: 'node -e "process.exit(1)"' } }));
  await git(['add', '.']); await git(['commit', '-m', 'failing setup fixture']);
  f.db.prepare("UPDATE chats SET meta_json=json_set(meta_json,'$.worktreeEnabled',json('true')) WHERE id='chat'").run();
  const sent = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Prepare first', clientRequestId: 'setup-failure' });
  assert.equal(sent.status, 202); await f.runtime.service.idle('chat');
  const failed = f.repository.getChat('chat').workspacePreparation;
  assert.equal(failed.status, 'failed'); assert.equal(f.calls.length, 0);
  await fs.writeFile(path.join(failed.binding.path, 'package.json'), JSON.stringify({ name: 'workspace-http-fixture', version: '1.0.0', private: true }));
  const retry = await f.request('/api/chats/chat/workspace', { action: 'retry', expectedIntentId: failed.intent.id, clientRequestId: 'retry-setup' }, 30000);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.chat.workspacePreparation.status, 'ready'); assert.equal(f.calls.length, 0);
  assert.equal(f.repository.getCommand(sent.body.receipt.commandId).state, 'failed', 'Retry setup never repeats inference');
  const local = await f.request('/api/chats/chat/workspace', { action: 'local', expectedIntentId: failed.intent.id, clientRequestId: 'back-local' });
  assert.equal(local.status, 200, JSON.stringify(local.body)); assert.equal(local.body.chat.worktreeRoot || '', '');
  assert.equal(local.body.chat.workspacePreparation.status, 'local');
  assert.equal(local.body.chat.explicitOrdinaryRoot, true, 'an empty attempted chat remains listable after returning to Local');
  assert.equal(await fs.readFile(path.join(failed.binding.path, 'AGENTS.md'), 'utf8'), 'Production fixture workspace instructions.');
});

// Since 929697ea an ordinary chat keeps its first profile's role and tools but
// samples the global permission level and file access at each turn
// (server/chats/context.js), so a captured workspace-only profile does not
// narrow it under global Full access. Forks and agent conversations keep theirs.
test('production native file dispatch records one real effect and an ordinary chat samples global file access over its captured profile', { timeout: 15000 }, async t => {
  let outside;
  const f = await fixture(t, input => {
    const last = input.messages.filter(row => row.role === 'user').at(-1)?.content;
    if (last === 'Write outside') return input.messages.some(row => row.role === 'tool' && row.tool_call_id === 'outside-write')
      ? 'Outside file saved.' : [toolCall('save_file', { path: outside, content: 'Global Full access' }, 'outside-write')];
    if (!input.messages.some(row => row.role === 'tool')) return [toolCall('save_file', { path: 'evidence.txt', content: 'Saved once' }, 'inside-write')];
    return 'File saved.';
  });
  outside = path.join(root, 'outside-' + path.basename(f.workspace) + '.txt');
  t.after(() => fs.rm(outside, { force: true }));
  const target = await f.runtime.context.resolveTarget('chat');
  assert.equal(target.currentPolicy.filesystemAccess, 'full');
  const restricted = modules.createChatPolicy({ ...target.policy, filesystemAccess: 'workspace', fileWriteScope: 'workspace' });
  f.repository.saveProfile('chat', { profileId: 'workspace-ceiling', profileVersion: 1, snapshot: { policy: restricted } });
  const originalIntent = f.repository.recordToolIntent; let intents = 0;
  f.repository.recordToolIntent = (...args) => { intents += 1; return originalIntent(...args); };
  const first = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Save once', clientRequestId: 'save' });
  await f.runtime.service.idle('chat');
  assert.equal(f.repository.getCommand(first.body.receipt.commandId).state, 'settled');
  assert.equal(await fs.readFile(path.join(f.workspace, 'evidence.txt'), 'utf8'), 'Saved once');
  assert.equal(intents, 1);
  assert.equal((await f.runtime.context.resolveTarget('chat')).policy.filesystemAccess, 'full');
  const second = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Write outside', clientRequestId: 'outside' });
  await f.runtime.service.idle('chat');
  assert.equal(f.repository.getCommand(second.body.receipt.commandId).state, 'settled');
  assert.equal(await fs.readFile(outside, 'utf8'), 'Global Full access');
  assert.equal(intents, 2);
  assert.equal(f.repository.listUnsettledToolInvocations(f.repository.getCommand(first.body.receipt.commandId).executionId).length, 0);
});

test('production timer wait keeps its execution identity while a second human input queues and executes once', { timeout: 15000 }, async t => {
  const f = await fixture(t, input => {
    const last = input.messages.filter(row => row.role === 'user').at(-1)?.content;
    if (last === 'Queued follow-up') return 'Second complete.';
    return input.messages.some(row => row.role === 'tool') ? 'First complete.' : [toolCall('wait', { duration: 0.15, reason: 'Fixture wait' }, 'timer')];
  });
  let resolveWaiting; const waiting = new Promise(resolve => { resolveWaiting = resolve; });
  const update = f.repository.updateExecution;
  f.repository.updateExecution = (...args) => { const result = update(...args); if (result.status === 'waiting') resolveWaiting(result); return result; };
  const first = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Timer task', clientRequestId: 'timer' });
  const paused = await waiting;
  const pausedFrame = f.runtime.presentation.frame('chat');
  assert.equal(pausedFrame.running, false); assert.equal(pausedFrame.fields.agentExecution.status, 'waiting');
  const queued = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Queued follow-up', clientRequestId: 'queued' });
  assert.equal(queued.status, 202);
  assert.equal(f.repository.getCommand(queued.body.receipt.commandId).state, 'queued');
  assert.equal(f.repository.getLatestExecution('chat').executionId, paused.executionId);
  await f.runtime.service.idle('chat');
  assert.equal(f.repository.getCommand(first.body.receipt.commandId).state, 'settled');
  assert.equal(f.repository.getCommand(queued.body.receipt.commandId).state, 'settled');
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.repository.readTranscript('chat').messages.filter(row => row.role === 'user').map(row => row.content), ['Timer task', 'Queued follow-up']);
});

test('legacy renderer authority drains without bypassing ordinary admission parity gates', { timeout: 15000 }, async t => {
  const f = await fixture(t, () => 'After legacy drain.');
  assert.equal(f.turns.claim('legacy', 'old-renderer', 'desktop'), true);
  const legacy = await f.runtime.legacyCaller({ chatId: 'legacy', ownerId: 'old-renderer' });
  assert.equal((await f.runtime.legacyCaller({ chatId: 'legacy', ownerId: 'old-renderer' })).caller, legacy.caller);
  assert.equal(f.repository.getChat('legacy').chatCommandVersion, undefined);
  assert.equal(f.repository.getExecution(legacy.execution.executionId), null);
  await assert.rejects(f.runtime.legacyCaller({ chatId: 'legacy', ownerId: 'forged-owner' }), error => error.code === 'caller_not_active');
  await assert.rejects(f.runtime.service.send(legacy.caller, { chatId: 'chat', message: 'Peer input from draining renderer', clientRequestId: 'legacy-peer' }),
    error => error.code === 'policy_denied');
  assert.deepEqual(f.repository.listCommands({ chatId: 'chat' }), []);
  assert.equal(f.repository.getChat('legacy').chatCommandVersion, undefined);
  await assert.rejects(f.runtime.service.send({ ...legacy.caller }, { chatId: 'chat', message: 'Forged caller' }), error => error.code === 'caller_denied');
  const queued = await f.request('/api/chats/legacy/commands', { action: 'send', text: 'After old flush', clientRequestId: 'legacy-follow-up' });
  assert.equal(queued.status, 409);
  assert.match(JSON.stringify(queued.body), /cannot start on the server|read-only/);
  await f.runtime.service.idle('legacy');
  assert.equal(f.repository.getChat('legacy').chatCommandVersion, undefined);
  assert.equal(f.calls.length, 0);
  f.turns.release('legacy', 'old-renderer');
  await f.runtime.service.idle('legacy');
  assert.equal(f.repository.getChat('legacy').chatCommandVersion, undefined);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.runtime.service.send(legacy.caller, { chatId: 'chat', message: 'After legacy release' }), error => error.code === 'caller_not_active');
  assert.equal(f.turns.claim('legacy', 'late-renderer', 'desktop'), true);
});


test('production connected-host dispatch revalidates the stored execution rather than trusting input authority', { timeout: 15000 }, async t => {
  const f = await fixture(t, input => input.messages.some(row => row.role === 'tool')
    ? 'Host result received.' : [toolCall('read_clipboard', {}, 'host-read')], ['read_clipboard']);
  const target = await f.runtime.context.resolveTarget('chat');
  const envelopes = [];
  const disconnect = f.runtime.capabilities.register({ hostId: 'fixture-host', projectId: target.scope.projectId,
    capabilities: ['tool:read_clipboard'], send(envelope) {
      if (envelope.type !== 'execute') return;
      envelopes.push(envelope);
      queueMicrotask(() => f.runtime.capabilities.respond({ hostId: 'fixture-host', invocationId: envelope.invocationId,
        result: { content: 'Synthetic clipboard context' } }, { projectId: target.scope.projectId }));
    } });
  t.after(disconnect);
  const accepted = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Read fixture host context', clientRequestId: 'host-context' });
  assert.equal(accepted.status, 202);
  await f.runtime.service.idle('chat');
  assert.equal(envelopes.length, 1);
  const command = f.repository.getCommand(accepted.body.receipt.commandId);
  assert.equal(command.state, 'settled');
  assert.match(f.repository.readTranscript('chat').messages.at(-1).content, /Host result received/);
  assert.equal(envelopes[0].executionId, command.executionId);
});


test('directory replacement after receipt cannot rebind preparation before inference', { timeout: 15000 }, async t => {
  let replaced = false;
  const f = await fixture(t, () => 'Must not dispatch', [], {
    prepare: async (input, options) => {
      const cwd = input.execution.captured.scope.canonicalKey;
      await fs.rename(cwd, cwd + '-retired');
      await fs.mkdir(cwd);
      replaced = true;
      const { prepareChatExecution } = await import('../../server/chats/preparation.js');
      return prepareChatExecution(input, options);
    },
  });
  const accepted = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Original checkout only', clientRequestId: 'before-prepare-replacement' });
  assert.equal(accepted.status, 202);
  await f.runtime.service.idle('chat');
  assert.equal(replaced, true);
  assert.equal(f.calls.length, 0);
  const command = f.repository.getCommand(accepted.body.receipt.commandId);
  assert.ok(command.captured.checkoutIdentity);
  assert.equal(command.state, 'failed');
  assert.match(JSON.stringify(command.result), /checkout changed|replacement project/);
});

test('directory replacement during provider wait cannot inherit the prepared tool checkout', { timeout: 15000 }, async t => {
  let replaced = false;
  const f = await fixture(t, async input => {
    if (input.messages.some(row => row.role === 'tool')) return 'Replacement refused.';
    if (!replaced) {
      replaced = true;
      await fs.rename(f.workspace, f.workspace + '-original');
      await fs.mkdir(f.workspace);
    }
    return [toolCall('save_file', { path: 'must-not-write.txt', content: 'Untrusted replacement' }, 'replacement-write')];
  });
  const accepted = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Attempt replacement', clientRequestId: 'replacement' });
  assert.equal(accepted.status, 202);
  await f.runtime.service.idle('chat');
  assert.ok(replaced);
  await assert.rejects(fs.access(path.join(f.workspace, 'must-not-write.txt')), error => error.code === 'ENOENT');
  const message = f.repository.readTranscript('chat').messages.find(row => row.tool_call_id === 'replacement-write');
  assert.match(message?.content ?? JSON.stringify(f.repository.getCommand(accepted.body.receipt.commandId).result), /checkout changed|replacement project/);
});


test('permission revoked after the host check is denied again by ordinary dispatch', { timeout: 15000 }, async t => {
  const f = await fixture(t, input => input.messages.some(row => row.role === 'tool')
    ? 'Revocation observed.' : [toolCall('save_file', { path: 'revoked-write.txt', content: 'Forbidden' }, 'revoked-write')]);
  let checked = false;
  const record = f.repository.recordToolIntent;
  f.repository.recordToolIntent = (...args) => {
    checked = true;
    f.settings.meta.toolSecurity = { permissionLevel: 'manual' };
    return record(...args);
  };
  const accepted = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Try a revoked write', clientRequestId: 'revoked-write' });
  assert.equal(accepted.status, 202);
  await f.runtime.service.idle('chat');
  assert.ok(checked, 'revocation happened after the initial tool check, at durable intent');
  await assert.rejects(fs.access(path.join(f.workspace, 'revoked-write.txt')), error => error.code === 'ENOENT');
  const command = f.repository.getCommand(accepted.body.receipt.commandId);
  // The durable intent exists, but the dispatch denial proves the effect never
  // started, so it settles as a tool error the model can read and the turn
  // continues (2bbb5951, "Keep chat denials recoverable").
  assert.equal(command.state, 'settled');
  assert.equal(command.result.failure, undefined);
  assert.match(f.repository.readTranscript('chat').messages.find(row => row.tool_call_id === 'revoked-write').content, /needs approval/);
  assert.equal(f.repository.listUnsettledToolInvocations(command.executionId).length, 0);
  assert.equal(f.calls.length, 2);
});

test('an approved action outside the project runs, once, in Auto', { timeout: 15000 }, async t => {
  let outside;
  const f = await fixture(t, input => {
    const settled = id => input.messages.some(row => row.role === 'tool' && row.tool_call_id === id);
    if (!settled('outside-read')) return [toolCall('read_file', { path: path.join(path.dirname(outside), 'neighbour.txt') }, 'outside-read')];
    return settled('outside-write') ? 'Written.' : [toolCall('save_file', { path: outside, content: 'Approved' }, 'outside-write')];
  });
  const other = await fs.mkdtemp(path.join(root, 'neighbour-'));
  outside = path.join(other, 'approved.txt');
  await fs.writeFile(path.join(other, 'neighbour.txt'), 'From next door');
  f.settings.meta.toolSecurity = { permissionLevel: 'auto' };
  const accepted = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Write outside', clientRequestId: 'approved-outside' });
  let pending;
  for (let i = 0; i < 200 && !pending; i++) {
    pending = f.repository.listRequests('chat').find(row => row.kind === 'approval');
    if (!pending) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(pending, 'the outside write asks');
  await assert.rejects(fs.access(outside));
  const answered = await f.request(`/api/chats/chat/requests/${pending.requestId}/respond`, { clientRequestId: 'answer-outside', answer: 'allow_once' });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  await f.runtime.service.idle('chat');
  const results = f.repository.readTranscript('chat').messages.filter(row => row.role === 'tool');
  assert.match(results[0].content, /From next door/, 'Auto reads outside the project without asking');
  assert.equal(await fs.readFile(outside, 'utf8'), 'Approved', results[1]?.content);
  const { executionId } = f.repository.getCommand(accepted.body.receipt.commandId);
  assert.equal(f.repository.listUnsettledToolInvocations(executionId).length, 0);
});

/** What the model menu saves on a new chat whose model only has an on/off switch. */
const chooseThinking = mode => async ({ db }) => {
  for (const [table, key] of [['chats', 'id'], ['chat_conversation_state', 'chat_id']]) {
    db.prepare(`UPDATE ${table} SET meta_json=json_set(meta_json,'$.thinkingMode',?) WHERE ${key}='chat'`).run(mode);
  }
};

test('Reasoning off chosen before the first message stays selected, and Default clears it', { timeout: 15000 }, async t => {
  const f = await fixture(t, () => 'Done.', [], { modelCapabilities: { reasoning: true } }, chooseThinking('off'));
  const send = async clientRequestId => {
    const sent = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Go', clientRequestId });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await f.runtime.service.idle('chat');
  };
  await send('first');
  const profile = f.repository.getLatestProfile('chat');
  assert.equal(profile.snapshot.modelSelection.options.thinkingMode, 'off');
  assert.equal(f.runtime.presentation.frame('chat', { history: false }).fields.thinkingMode, 'off');
  // The switch lives in the selection alone, so a later "Default" really is the default.
  assert.equal(profile.snapshot.chatSettings.thinkingMode, undefined);
  const { options: _off, ...model } = profile.snapshot.modelSelection;
  const configure = async (options, version, clientRequestId) => {
    const response = await f.request('/api/chats/chat/configuration', { action: 'configure', selection: { ...model, options },
      expectedProfileVersion: version, clientRequestId }, 5000, false, 'PATCH');
    assert.equal(response.status, 200, JSON.stringify(response.body));
  };
  await configure({}, profile.profileVersion, 'default');
  assert.equal(f.runtime.presentation.frame('chat', { history: false }).fields.thinkingMode, null);
});

test('Reasoning off holds for a model whose reasoning support is unknown, and is dropped when known unsupported', { timeout: 15000 }, async t => {
  for (const [capabilities, mode, kept] of [[{}, 'off', 'off'], [{ reasoning: false }, 'on', undefined]]) {
    const f = await fixture(t, () => 'Done.', [], { modelCapabilities: capabilities }, chooseThinking(mode));
    const sent = await f.request('/api/chats/chat/commands', { action: 'send', text: 'Go', clientRequestId: 'first' });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await f.runtime.service.idle('chat');
    assert.equal(f.calls.length, 1, 'the choice never blocks the send');
    assert.equal(f.repository.getLatestProfile('chat').snapshot.modelSelection.options?.thinkingMode, kept);
  }
});
