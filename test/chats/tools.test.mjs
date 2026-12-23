import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { initSessionsSchema } from '../../server/config/sessions-schema.js';
import { createChatRepository } from '../../server/chats/repository.js';
import { createChatCommandService } from '../../server/chats/service.js';
import { createChatRequestService } from '../../server/chats/requests.js';
import { createChatPolicy, intersectChatPolicies } from '../../server/chats/policy.js';
import { createChatCaller, createChatProjectRegistry, resolveProjectScope } from '../../server/chats/caller.js';
import { createChatTaskRepository } from '../../server/chats/task-repository.js';
import { createChatTools, installChatTools } from '../../server/chats/tools.js';
import { AGENT_CHAT_TOOL_IDS, projectAgentConversationTools } from '../../server/chats/tool-catalog.js';
import { CHAT_READ_MAX_BYTES, createChatToolReads } from '../../server/chats/tool-reads.js';
import { BUILT_IN_TOOLS } from '../../server/tools/builtin-catalog.js';
import { normalizeToolConfig } from '../../server/config/validators.js';
import { buildAgentCliToolCatalog } from '../../server/generations/agent-cli/bridge.js';
import { isParallelSafeTool } from '../../server/runner/parallel-tool-policy.js';

const enabled = () => ({ creationEnabled: true, recoveryEnabled: true });
const effects = Object.fromEntries(AGENT_CHAT_TOOL_IDS.map(name => [name, ['chat_create', 'chat_send', 'chat_stop', 'chat_retry_worktree'].includes(name) ? 'external-write' : 'read']));
const pair = { providerId: 'fixture', modelId: 'model' };
async function fixture(run, extra = {}) {
  const db = new Database(':memory:'); initSessionsSchema(db);
  const repository = createChatRepository({ db });
  const root = path.resolve('test-tools-workspace'), foreign = path.resolve('test-tools-foreign');
  const alternate = path.resolve('documentation');
  const registry = createChatProjectRegistry([{ projectId: 'project', workspaceId: 'main', canonicalKey: root },
    ...(extra.alternate ? [{ projectId: 'project', workspaceId: 'alternate', canonicalKey: alternate }] : []),
    { projectId: 'foreign', workspaceId: 'other', canonicalKey: foreign }]);
  const scope = resolveProjectScope(registry, { projectId: 'project', workspaceKey: root });
  const initial = createChatPolicy({ modeId: extra.mode ?? 'build', ...(extra.permissionLevel ? { permissionLevel: extra.permissionLevel } : {}), workspaceIds: extra.alternate ? ['main', 'alternate'] : ['main'],
    toolPermissions: { ...Object.fromEntries(AGENT_CHAT_TOOL_IDS.map(name => [name, 'full'])), read_file: 'full' },
    toolEffects: { ...effects, read_file: 'read' }, filesystemAccess: 'workspace',
    fileWriteScope: extra.mode === 'plan' ? 'plans' : 'workspace', capabilities: ['chat.read', 'chat.send', 'chat.stop', 'execution.host'] });
  let live = initial, valid = true;
  const policies = new Map();
  for (let n = 0; n < (extra.foreignChats ?? 0); n++) {
    repository.createChat({ id: 'unrelated-' + n, name: 'Unrelated chat', workspacePath: foreign, modeId: 'build' });
  }
  for (const id of ['source', 'target', 'other', 'foreign-chat']) {
    repository.createChat({ id, name: id === 'target' ? 'Target chat' : id, workspacePath: id === 'foreign-chat' ? foreign : root,
      providerId: pair.providerId, modelId: pair.modelId, modeId: initial.modeId });
    policies.set(id, id === 'foreign-chat' ? createChatPolicy({ ...initial, workspaceIds: ['other'] }) : initial);
  }
  const commandId = 'source-input';
  repository.admitCommand({ version: 1, commandId, chatId: 'source', requestedAt: Date.now(), kind: 'send',
    message: 'Operate the requested chat', mode: 'auto', provenance: { version: 1, actor: 'human',
      source: extra.scheduler ? 'scheduler' : 'composer', kind: 'human_message', commandId, causalRootId: commandId },
  }, { producerId: 'human-fixture', requestKey: commandId, captured: {} });
  repository.updateCommand(commandId, { state: 'settled' });
  const fence = repository.claimExecution({ chatId: 'source', executionId: 'source-execution', ownerId: 'source-host', runId: extra.runId, commandId,
    captured: { policy: initial, modelSelection: pair } });
  const caller = createChatCaller({ actor: 'agent', ingress: 'tool', chatId: 'source', executionId: fence.executionId,
    executionActive: true, scope, policy: initial });
  const context = { async project(workspaceKey) {
    const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    const registered = registry.entries.find(entry => normalize(entry.canonicalKey) === normalize(workspaceKey));
    return { projectId: 'project', registry, scope: resolveProjectScope(registry, { projectId: 'project', workspaceKey: registered?.canonicalKey ?? workspaceKey }) };
  }, async resolveTarget(chatId) {
    const chat = repository.getChat(chatId), currentPolicy = chatId === 'source' ? live : policies.get(chatId) ?? initial;
    const targetScope = resolveProjectScope(registry, { projectId: chatId === 'foreign-chat' ? 'foreign' : 'project', workspaceKey: chatId === 'foreign-chat' ? foreign : root });
    return { chat, scope: targetScope, registry, checkoutIdentity: 'fixture-checkout', currentPolicy, policy: intersectChatPolicies(currentPolicy, policies.get(chatId) ?? initial),
      project: { projectId: targetScope.projectId, registry, scope: targetScope }, profile: repository.getLatestProfile(chatId) };
  } };
  const errors = [], service = createChatCommandService({ repository, context, feature: enabled,
    ordinaryFeature: () => ({ admissionEnabled: true }),
    captureProfile: ({ target, selection }) => ({ profileId: 'profile-' + target.chat.id, profileVersion: 1,
      snapshot: { policy: target.currentPolicy, modelSelection: selection } }),
    resolveModelSelection: ({ selection }) => { extra.beforeModelSelection?.(); return selection; }, onError: error => errors.push(error) });
  const requests = createChatRequestService({ repository, authorizeResponse: (_request, input) => input?.human === true });
  const confirm = (decision = 'allow_once') => async input => {
    const request = requests.open({ ...input, chatId: 'source', executionId: fence.executionId, fence });
    const waiting = requests.wait(request.requestId);
    await requests.respond(request.requestId, { answerCommandId: 'answer-' + request.requestId, answer: { decision }, context: { human: true } });
    await waiting;
    return request.requestId;
  };
  const options = { repository, context, service, feature: enabled, validateCaller: candidate => {
    try { return valid && candidate === caller && Boolean(repository.assertFence('source', fence)); } catch { return false; }
  }, ...extra.options };
  const tools = createChatTools(options);
  const execute = (name, args = {}, overrides = {}) => tools.execute(name, args, { caller, toolCallId: 'call', requestOrdinaryConfirmation: confirm(), ...overrides });
  try { await run({ db, repository, context, caller, fence, tools, options, policies, initial, service, errors, execute, confirm,
    setLivePermission(permissionLevel) { live = createChatPolicy({ ...initial, permissionLevel }); },
    revoke() { live = createChatPolicy({ ...initial, toolPermissions: { ...initial.toolPermissions, chat_wait: 'off', chat_send: 'off' } }); },
    invalidate() { valid = false; } });
  } finally { await service.dispose(); db.close(); }
}

test('spawn requires a reference title in both legacy and persistent tool schemas', () => {
  const spawn = BUILT_IN_TOOLS.find(row => row.id === 'spawn_sub_agent').definition;
  for (const creationEnabled of [false, true]) {
    const [tool] = projectAgentConversationTools([spawn], { creationEnabled });
    assert.ok(tool.function.parameters.required.includes('title'));
    assert.equal(tool.function.parameters.properties.title.maxLength, 240);
  }
});

test('chat creation is advertised only on the managed tool path', () => {
  const catalog = BUILT_IN_TOOLS.filter(row => AGENT_CHAT_TOOL_IDS.includes(row.id));
  assert.equal(catalog.length, 8);
  assert.equal(projectAgentConversationTools(catalog.map(row => row.definition)).length, 0);
  assert.equal(projectAgentConversationTools(catalog.map(row => row.definition), { creationEnabled: true }).length, 6);
  assert.equal(projectAgentConversationTools(catalog.map(row => row.definition), { creationEnabled: true, ordinaryCreationEnabled: true }).length, 8);
  const defaults = normalizeToolConfig({});
  assert.equal('permissions' in defaults, false);
  const stored = normalizeToolConfig({ enabled: { chat_send: false }, permissions: { default: { chat_send: 'off', chat_stop: 'ask' } } });
  assert.equal('permissions' in stored, false);
});

test('native CLI handoff advertises exactly the same bounded tool schemas, with coordination mutations sequential', () => {
  const definitions = BUILT_IN_TOOLS.filter(row => AGENT_CHAT_TOOL_IDS.includes(row.id)).map(row => row.definition);
  const native = buildAgentCliToolCatalog({ tools: definitions });
  assert.deepEqual(native.map(row => row.name), AGENT_CHAT_TOOL_IDS);
  for (const row of native) assert.deepEqual(row.inputSchema, definitions.find(tool => tool.function.name === row.name).function.parameters);
  for (const name of ['agent_capabilities', 'chat_list']) assert.equal(isParallelSafeTool(name), true);
  for (const name of ['chat_create', 'chat_read', 'chat_send', 'chat_wait', 'chat_retry_worktree', 'chat_stop']) assert.equal(isParallelSafeTool(name), false);
});

test('tools require branded active callers, exact current tool grant and known arguments', async () => {
  await fixture(async f => {
    await assert.rejects(f.tools.execute('chat_list', {}, { caller: { ...f.caller } }), error => error.code === 'caller_denied');
    await assert.rejects(f.execute('chat_send', { chat_id: 'target', message: 'x', providerId: 'forged' }), error => error.code === 'invalid_request');
    await assert.rejects(f.execute('chat_create', { title: 'Not Lead', requires_edits: true }), { code: 'invalid_request' });
    await assert.rejects(f.execute('chat_send', { chat_id: 'target', message: 'x', requires_edits: false }), { code: 'invalid_request' });
    f.revoke();
    await assert.rejects(f.execute('chat_send', { chat_id: 'target', message: 'x' }), error => error.code === 'policy_denied');
    f.invalidate();
    await assert.rejects(f.execute('chat_list'), error => error.code === 'caller_not_active');
    assert.equal(f.repository.listCommands().length, 1);
  });
});

test('send derives stable retry identity and source attribution without creation or configuration', async () => {
  await fixture(async f => {
    const first = await f.execute('chat_send', { chat_id: 'target', message: 'Review this change', mode: 'queue' });
    const duplicate = await f.execute('chat_send', { chat_id: 'target', message: 'Review this change', mode: 'queue' });
    assert.equal(first.commandId, duplicate.commandId); assert.equal(duplicate.replayed, true);
    const record = f.repository.getCommand(first.commandId);
    assert.equal(record.command.provenance.actor, 'agent'); assert.equal(record.command.provenance.sourceChatId, 'source');
    assert.equal(record.command.provenance.sourceTurnId, 'source-execution');
    await assert.rejects(f.execute('chat_send', { chat_id: 'target', message: 'Changed' }), error => error.code === 'idempotency_conflict');
    await assert.rejects(f.execute('chat_send', { chat_id: 'missing', message: 'Never create' }, { toolCallId: 'missing' }), error => error.code === 'chat_not_found');
    await assert.rejects(f.execute('chat_send', { chat_id: 'source', message: 'Loop' }, { toolCallId: 'self' }), error => error.reason === 'self_target_denied');
    assert.equal(f.repository.getChat('target').providerId, pair.providerId);
    assert.equal(f.repository.listChats().length, 4);
  });
});

test('send refuses broader target and foreign project, while read/list stay scope bounded', async () => {
  await fixture(async f => {
    f.policies.set('target', createChatPolicy({ ...f.initial, modeId: 'build', fileWriteScope: 'workspace',
      toolPermissions: { ...f.initial.toolPermissions, git_commit: 'full' }, toolEffects: { ...effects, git_commit: 'git-write' } }));
    await assert.rejects(f.execute('chat_send', { chat_id: 'target', message: 'Write' }), error => error.code === 'policy_denied');
    await assert.rejects(f.execute('chat_read', { chat_id: 'foreign-chat' }), error => ['cross_project_denied', 'workspace_denied'].includes(error.code));
    const list = await f.execute('chat_list');
    assert.deepEqual(list.chats.map(row => row.chat_id), ['source', 'target', 'other']);
    // The broader target is marked before a send is attempted; the caller itself and an equal peer are not.
    assert.deepEqual(list.chats.map(row => row.can_message), [undefined, false, undefined]);
  }, { mode: 'plan' });
});

test('broader-target guidance follows a live callback only to the original delegator', async () => {
  await fixture(async f => {
    f.db.prepare('INSERT INTO chat_relations(chat_id,parent_chat_id,root_chat_id,journal_owner_id,project_id,payload_json) VALUES(?,?,?,?,?,?)')
      .run('source', 'target', 'target', 'target', 'project', JSON.stringify({ parentChatId: 'target' }));
    const tasks = createChatTaskRepository({ repository: f.repository });
    tasks.ensureSubscription({ runId: 'child-run', policy: { version: 1, kind: 'wake_delegator', recipientChatId: 'target',
      subscriptionId: 'callback', cancellationEpoch: f.repository.getCancellationEpoch('target') } });
    const broader = createChatPolicy({ ...f.initial, fileWriteScope: 'workspace', modeId: 'build',
      toolPermissions: { ...f.initial.toolPermissions, git_commit: 'full' }, toolEffects: { ...effects, git_commit: 'git-write' } });
    for (const id of ['target', 'other']) f.policies.set(id, broader);
    const refused = (id, hint) => assert.rejects(f.execute('chat_send', { chat_id: id, message: 'Publish findings' }),
      error => error.reason === 'broader_target_denied' && error.message.includes('Completion delivers') === hint);
    await refused('target', true);
    await refused('other', false);
    tasks.setSubscription('child-run', { state: 'disposed' });
    await refused('target', false);
    assert.equal(f.repository.listCommands().length, 1);
  }, { runId: 'child-run' });
});

test('list cursor binds query and project, and reads never hydrate whole transcripts or attachment bytes', async () => {
  await fixture(async f => {
    f.repository.readTranscript = () => { throw new Error('Full transcript reads are forbidden'); };
    const first = await f.execute('chat_list', { limit: 1 });
    assert.equal(first.chats.length, 1); assert.ok(first.next_cursor);
    const second = await f.execute('chat_list', { limit: 1, cursor: first.next_cursor });
    assert.notEqual(first.chats[0].chat_id, second.chats[0].chat_id);
    await assert.rejects(f.execute('chat_list', { query: 'other', cursor: first.next_cursor }), error => error.code === 'invalid_request');
    const targetFence = f.repository.claimExecution({ chatId: 'target', executionId: 'target-execution', ownerId: 'target-host' });
    for (let n = 0; n < 5; n++) f.repository.appendMessage('target', { role: 'user', content: '漢'.repeat(12000),
      images: [{ name: 'image', dataUrl: 'IMAGE_SECRET'.repeat(30000) }], reasoningBlocks: [{ signature: 'SIGNED_SECRET' }],
      provenance: { version: 1, actor: 'agent', source: 'agent_tool', kind: 'peer_message', sourceChatId: 'source', sourceTurnId: 'source-execution' } },
    { fence: targetFence, messageId: 'message-' + n });
    const page = await f.execute('chat_read', { chat_id: 'target', limit: 100 });
    const serialized = JSON.stringify(page);
    assert.ok(Buffer.byteLength(JSON.stringify(page.messages)) <= CHAT_READ_MAX_BYTES + 100);
    assert.ok(!serialized.includes('IMAGE_SECRET')); assert.ok(!serialized.includes('SIGNED_SECRET'));
    assert.equal(page.truncated, true); assert.equal(page.has_more, true); assert.ok(page.next_sequence >= 0);
    const next = await f.execute('chat_read', { chat_id: 'target', after_sequence: page.next_sequence, limit: 1 });
    assert.equal(next.messages[0].sequence, page.next_sequence + 1);
    await assert.rejects(f.execute('chat_read', { chat_id: 'target', view: 'activity', limit: 1000 }), error => error.code === 'invalid_request');
  });
});

test('list applies project scope before its scan budget and paginates past unrelated history', async () => {
  await fixture(async f => {
    const resolved = [];
    const resolveTarget = f.context.resolveTarget;
    f.context.resolveTarget = async (...args) => { resolved.push(args[0]); return resolveTarget(...args); };
    const first = await f.execute('chat_list', { limit: 2 });
    assert.deepEqual(first.chats.map(row => row.chat_id), ['source', 'target']);
    assert.equal(first.partial_scan, false);
    assert.ok(first.next_cursor);
    const second = await f.execute('chat_list', { limit: 2, cursor: first.next_cursor });
    assert.deepEqual(second.chats.map(row => row.chat_id), ['other']);
    assert.equal(second.next_cursor, null);
    assert.equal(second.partial_scan, false);
    assert.equal(resolved.some(id => id.startsWith('unrelated-') || id === 'foreign-chat'), false);
  }, { foreignChats: 450 });
});

test('list candidates include registered checkout aliases and use the effective worktree root', async () => {
  await fixture(async f => {
    const root = f.repository.getChat('source').workspacePath;
    const foreign = f.repository.getChat('foreign-chat').workspacePath;
    const alias = root + '-Équipe', worktree = root + '-worktree';
    f.repository.createChat({ id: 'alias-chat', workspacePath: alias });
    f.repository.createChat({ id: 'worktree-chat', workspacePath: root, worktreeRoot: worktree });
    f.repository.createChat({ id: 'outside-checkout', workspacePath: root, worktreeRoot: foreign });
    const aliasKey = process.platform === 'win32' ? alias.toLowerCase() : alias;
    const rows = createChatToolReads(f.repository).candidates(0, 100, true, [root, aliasKey, worktree]);
    assert.deepEqual(rows.map(row => row.id), ['source', 'target', 'other', 'alias-chat', 'worktree-chat']);
  });
});

test('wait reports no work, blocks on required host, times out without stopping and rejects self waits', async () => {
  await fixture(async f => {
    assert.equal((await f.execute('chat_wait', { chat_id: 'target', timeout_ms: 0 })).state, 'no_active_execution');
    const fence = f.repository.claimExecution({ chatId: 'target', executionId: 'target-execution', ownerId: 'target-host' });
    assert.equal((await f.execute('chat_wait', { chat_id: 'target', timeout_ms: 0 })).state, 'timed_out');
    assert.equal(f.repository.getExecution('target-execution').status, 'running');
    f.repository.updateExecution('target-execution', { status: 'waiting_for_host' }, { fence });
    assert.equal((await f.execute('chat_wait', { chat_id: 'target' })).state, 'waiting_for_capability');
    await assert.rejects(f.execute('chat_wait', { chat_id: 'source' }), error => error.code === 'wait_cycle');
    await assert.rejects(f.execute('chat_wait', { chat_id: 'target', execution_id: 'foreign-execution' }), error => error.code === 'request_not_found');
  });
});

test('chat_wait accepts a two-minute observation and identifies invalid timeout_ms values', async () => {
  let clock = 0;
  await fixture(async f => {
    f.repository.claimExecution({ chatId: 'target', executionId: 'target-execution', ownerId: 'target-host' });
    const args = { chat_id: 'target', execution_id: 'target-execution' };
    const result = await f.execute('chat_wait', { ...args, timeout_ms: 120000 });
    assert.equal(result.state, 'timed_out');
    assert.equal(result.status, 'running');
    assert.equal(result.execution_id, args.execution_id);
    const schema = BUILT_IN_TOOLS.find(row => row.id === 'chat_wait').definition.function.parameters.properties.timeout_ms;
    assert.equal(schema.maximum, 120000);
    for (const timeout_ms of [-1, 120001, 1.5, '120000']) {
      await assert.rejects(f.execute('chat_wait', { ...args, timeout_ms }),
        error => error.code === 'invalid_request' && /timeout_ms.*0.*120000/.test(error.message));
    }
  }, { options: { now: () => { clock += 120000; return clock; } } });
});

test('wait distinguishes environment scan timeouts without exposing raw setup diagnostics', async () => {
  await fixture(async f => {
    const setup = { intent: { id: 'retained' }, status: 'failed',
      error: 'Worktree kept. Local environment setup failed: Git timed out inspecting local environment files. Private fixture detail.' };
    f.db.prepare("UPDATE chat_conversation_state SET meta_json=json_set(meta_json,'$.workspacePreparation',json(?)) WHERE chat_id='target'")
      .run(JSON.stringify(setup));
    const result = await f.execute('chat_wait', { chat_id: 'target' });
    assert.match(result.worktree_setup.error, /Git timed out/);
    assert.doesNotMatch(result.worktree_setup.error, /Private fixture|permissions/);
  });
});

test('activity preserves the exact pending request count while bounding request details', async () => {
  await fixture(async f => {
    const fence = f.repository.claimExecution({ chatId: 'target', executionId: 'target-execution', ownerId: 'target-host' });
    for (let n = 0; n < 6; n++) f.repository.saveRequest({ version: 1, requestId: 'request-' + n, chatId: 'target',
      executionId: 'target-execution', toolCallId: 'tool-' + n, kind: 'approval', state: 'pending', createdAt: 1,
      title: 'Approve?', presentation: {} }, { fence });
    const activity = await f.execute('chat_read', { chat_id: 'target', view: 'activity' });
    assert.equal(activity.pendingRequestCount, 6); assert.equal(activity.requests.length, 5); assert.equal(activity.requestsTruncated, true);
    const list = await f.execute('chat_list');
    assert.equal(list.chats.find(chat => chat.chat_id === 'target').pending_request_count, 6);
    assert.equal((await f.execute('chat_wait', { chat_id: 'target' })).state, 'blocked');
  });
});

test('wait pins exact execution across replacement, returns only its final text and brackets coordination hooks', async () => {
  let entered = 0, released = 0;
  await fixture(async f => {
    const fence = f.repository.claimExecution({ chatId: 'target', executionId: 'target-execution', ownerId: 'target-host' });
    const waiting = f.execute('chat_wait', { chat_id: 'target', timeout_ms: 1000 });
    setTimeout(() => {
      const prefix = 'm-' + createHash('sha256').update('target-execution').digest('hex').slice(0, 32) + '-';
      f.repository.appendMessage('target', { role: 'assistant', content: 'Pinned answer' }, { fence, messageId: prefix + 'final' });
      f.repository.updateExecution('target-execution', { status: 'completed' }, { fence });
      f.repository.releaseLease('target', fence);
      f.repository.claimExecution({ chatId: 'target', executionId: 'replacement', ownerId: 'new-host' });
    }, 10);
    const result = await waiting;
    assert.equal(result.execution_id, 'target-execution'); assert.equal(result.state, 'terminal'); assert.equal(result.assistant_final, 'Pinned answer');
    assert.equal(f.repository.getExecution('replacement').status, 'running');
    assert.equal(entered, 1); assert.equal(released, 1);
  }, { options: { beforeWait: () => { entered++; return () => { released++; }; } } });
});

test('wait returns report evidence when an exact completed execution has no final prose', async () => {
  await fixture(async f => {
    const fence = f.repository.claimExecution({ chatId: 'target', executionId: 'report-only', ownerId: 'target-host' });
    f.repository.updateExecution('report-only', { status: 'completed', result: {
      outcome: 'pass', summary: 'One finding', evidence: ['src/cache.ts:42 — revocation probe retains stale data'],
    } }, { fence });
    const result = await f.execute('chat_wait', { chat_id: 'target', execution_id: 'report-only' });
    assert.equal(result.state, 'terminal');
    assert.match(result.assistant_final, /One finding/);
    assert.match(result.assistant_final, /src\/cache.ts:42/);
  });
});

test('wait abort/current revocations release hooks and never stop the target', async () => {
  let released = 0;
  await fixture(async f => {
    f.repository.claimExecution({ chatId: 'target', executionId: 'target-execution', ownerId: 'target-host' });
    const controller = new AbortController();
    const waiting = f.execute('chat_wait', { chat_id: 'target', timeout_ms: 1000 }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    await assert.rejects(waiting, error => error.name === 'AbortError');
    assert.equal(released, 1);
    const revoked = f.execute('chat_wait', { chat_id: 'target', timeout_ms: 1000 });
    setTimeout(() => f.revoke(), 5);
    await assert.rejects(revoked, error => error.code === 'policy_denied');
    assert.equal(released, 2); assert.equal(f.repository.getExecution('target-execution').status, 'running');
  }, { options: { beforeWait: () => () => { released++; } } });
});

test('stop is idempotent, stale execution never cancels replacement and self-tree cannot deadlock', async () => {
  await fixture(async f => {
    const stopped = await f.execute('chat_stop', { chat_id: 'target', execution_id: 'old' });
    assert.equal(stopped.result.stopRequested, false);
    assert.equal((await f.execute('chat_stop', { chat_id: 'target', execution_id: 'old' })).replayed, true);
    await assert.rejects(f.execute('chat_stop', { chat_id: 'source', scope: 'tree' }), error => error.code === 'policy_denied');
    await assert.rejects(f.execute('chat_stop', { chat_id: 'target', scope: 'forever' }), error => error.code === 'invalid_request');
  });
});

test('native installer derives the live caller and passes the exact-confirmation adapter', async () => {
  await fixture(async f => {
    const handlers = new Map();
    const runtime = { ...f.options, isExecutionCallerActive: f.options.validateCaller,
      context: { ...f.context, executionCaller: async id => { assert.equal(id, 'source-execution'); return { caller: f.caller }; } },
      setToolHandler(name, handler) { handlers.set(name, handler); return () => handlers.delete(name); } };
    const installed = installChatTools(runtime, { feature: enabled });
    const output = await handlers.get('chat_read')({ args: { chat_id: 'target', view: 'activity' }, execution: { executionId: 'source-execution' },
      toolContext: { toolCallId: 'read-call', requestOrdinaryConfirmation: f.confirm() } });
    assert.equal(JSON.parse(output.content).chat_id, 'target'); assert.equal(handlers.size, AGENT_CHAT_TOOL_IDS.length);
    installed.dispose(); assert.equal(handlers.size, 0);
  });
});

test('capabilities use the captured selection and bounded injected production catalogs', async () => {
  await fixture(async f => {
    const tools = createChatTools({ ...f.options, capabilitiesContext: (_caller, source) => {
      assert.equal(source.chat.id, 'source');
      return { inherited: { ...pair, options: { reasoningEffort: 'high' } }, types: { explore: { enabled: true, label: 'Explore' }, hidden: { enabled: false } },
        adapters: { listProviders: async () => [], listLibraryModels: async () => [], listPools: async () => ({ routers: [] }) } };
    } });
    const result = await tools.execute('agent_capabilities', { limit: 2 }, { caller: f.caller });
    assert.deepEqual(result.inherited.options, { reasoningEffort: 'high' });
    assert.deepEqual(result.types.map(row => row.id), ['explore']); assert.equal(result.targets.length, 0);
  });
});

test('global Manual requires a trusted approval; feature disable permits recovery reads but no new sends', async () => {
  await fixture(async f => {
    const ask = createChatPolicy({ ...f.initial, permissionLevel: 'manual' });
    f.policies.set('source', ask);
    await assert.rejects(f.execute('chat_send', { chat_id: 'target', message: 'Needs approval' }), error => error.reason === 'approval_required');
    assert.equal(f.repository.listCommands().length, 1);
    const approved = await f.execute('chat_send', { chat_id: 'target', message: 'Approved by server host' }, { approvalGranted: true });
    assert.ok(approved.commandId);
    const recovery = createChatTools({ ...f.options, feature: () => ({ creationEnabled: false, recoveryEnabled: true }) });
    assert.equal((await recovery.execute('chat_read', { chat_id: 'source', view: 'activity' }, { caller: f.caller })).chat_id, 'source');
    await assert.rejects(recovery.execute('chat_send', { chat_id: 'target', message: 'Disabled' }, { caller: f.caller }), error => error.code === 'capability_disabled');
    await assert.rejects(f.execute('chat_send', { chat_id: 'target', message: 'Steer', mode: 'steer', execution_id: 'old' }, { toolCallId: 'steer', approvalGranted: true }), error => error.code === 'steer_unsupported');
  });
});

test('creating ordinary roots requires exact human confirmation and replays the same root', async () => {
  await fixture(async f => {
    const args = { title: 'Release review', client_request_id: 'create' };
    await assert.rejects(f.execute('chat_create', args, { approvalGranted: true, requestOrdinaryConfirmation: undefined }), { code: 'capability_unavailable' });
    await assert.rejects(f.execute('chat_create', args, { toolCallId: 'denied', requestOrdinaryConfirmation: f.confirm('deny') }), { code: 'policy_denied' });
    await assert.rejects(f.execute('chat_create', args, { toolCallId: 'tampered', requestOrdinaryConfirmation: input =>
      f.confirm()({ ...input, presentation: { ...input.presentation, ordinaryChatConsent: 'not-the-action' } }) }), { code: 'policy_denied' });
    assert.equal(f.repository.listChats().length, 4);
    const original = await f.execute('chat_create', args, { toolCallId: 'confirmed' });
    const retry = await f.execute('chat_create', args, { requestOrdinaryConfirmation: undefined });
    assert.equal(retry.chatId, original.chatId);
    assert.equal(retry.replayed, true);
    assert.equal(f.repository.listChats().length, 5);
    const chat = f.repository.getChat(original.chatId);
    assert.equal(chat.explicitOrdinaryRoot, true);
    assert.equal(chat.chatCommandVersion, 1);
    assert.equal(chat.agentConversation, undefined);
    assert.equal(chat.messageCount, 0);
    assert.equal(f.repository.listCommands({ chatId: chat.id }).length, 0);
    await assert.rejects(f.execute('chat_create', { ...args, title: 'Changed' }), { code: 'idempotency_conflict' });
    await assert.rejects(f.service.send(f.caller, { chatId: chat.id, mode: 'queue', message: 'Not confirmed', clientRequestId: 'send' }), { code: 'policy_denied' });
  });
});

test('Full access creates ordinary roots without asking, but only for human-started turns', async () => {
  await fixture(async f => {
    const result = await f.execute('chat_create', { title: 'Review', message: 'Inspect changelog', client_request_id: 'full' }, {
      requestOrdinaryConfirmation: () => assert.fail('Full access should not ask before creating a chat'),
    });
    assert.equal(f.repository.getChat(result.chatId).explicitOrdinaryRoot, true);
    assert.equal(f.repository.listCommands({ chatId: result.chatId }).length, 1);
  }, { permissionLevel: 'full' });
  await fixture(async f => {
    await assert.rejects(f.execute('chat_create', { title: 'Not requested' }, {
      requestOrdinaryConfirmation: () => assert.fail('An unattended turn should not open a request'),
    }), { code: 'policy_denied' });
  }, { permissionLevel: 'full', scheduler: true });
});

test('Full access keeps ordinary steer and Stop pinned without asking', async () => {
  await fixture(async f => {
    const noPrompt = { requestOrdinaryConfirmation: () => assert.fail('Full access must not open an approval') };
    const peer = await f.execute('chat_create', { title: 'Peer' }, noPrompt);
    await assert.rejects(f.execute('chat_send', { chat_id: peer.chatId, mode: 'steer', message: 'Unpinned' }, noPrompt),
      { code: 'invalid_request' });
    await assert.rejects(f.execute('chat_stop', { chat_id: peer.chatId }, noPrompt), { code: 'invalid_request' });
    const stop = await f.execute('chat_stop', { chat_id: peer.chatId, execution_id: 'old-execution' }, noPrompt);
    assert.equal(stop.result.stopRequested, false);
    assert.equal(f.repository.getCancellationEpoch(peer.chatId), 0);
    await assert.rejects(f.execute('chat_send', { chat_id: 'foreign-chat', message: 'Out of scope', client_request_id: 'foreign' }, noPrompt),
      error => ['cross_project_denied', 'workspace_denied'].includes(error.code));
  }, { permissionLevel: 'full' });
});

test('a prompt-free send is denied if Full access is revoked before admission', async () => {
  let downgrade;
  await fixture(async f => {
    const peer = await f.execute('chat_create', { title: 'Peer' });
    downgrade = () => {
      f.setLivePermission('auto');
      f.policies.set(peer.chatId, createChatPolicy({ ...f.initial, permissionLevel: 'auto' }));
    };
    await assert.rejects(f.execute('chat_send', { chat_id: peer.chatId, message: 'Do not admit' }, {
      requestOrdinaryConfirmation: () => assert.fail('Do not open an approval mid-admission'),
    }), { code: 'policy_denied' });
    assert.equal(f.repository.listCommands({ chatId: peer.chatId }).length, 0);
  }, { permissionLevel: 'full', beforeModelSelection: () => downgrade?.() });
});

test('Full access reads and waits without confirmation only inside the authorized scope', async () => {
  await fixture(async f => {
    const noPrompt = { requestOrdinaryConfirmation: () => assert.fail('Full access should not ask to read') };
    const fence = f.repository.claimExecution({ chatId: 'target', executionId: 'target-execution', ownerId: 'target-host' });
    f.repository.updateExecution('target-execution', { status: 'completed' }, { fence });
    assert.equal((await f.execute('chat_read', { chat_id: 'target' }, noPrompt)).chat_id, 'target');
    assert.equal((await f.execute('chat_wait', { chat_id: 'target', execution_id: 'target-execution' }, noPrompt)).state, 'terminal');
    await assert.rejects(f.execute('chat_read', { chat_id: 'foreign-chat' }, noPrompt),
      error => ['cross_project_denied', 'workspace_denied'].includes(error.code));
    f.setLivePermission('auto');
    let asked = 0;
    const confirm = f.confirm();
    assert.equal((await f.execute('chat_read', { chat_id: 'target' }, {
      requestOrdinaryConfirmation(input) { asked++; return confirm(input); },
    })).chat_id, 'target');
    assert.equal(asked, 1);
  }, { permissionLevel: 'full' });
});

test('a Full access wait fails closed if the source drops to Auto without opening a prompt', async () => {
  let downgrade;
  await fixture(async f => {
    downgrade = () => f.setLivePermission('auto');
    f.repository.claimExecution({ chatId: 'target', executionId: 'target-execution', ownerId: 'target-host' });
    await assert.rejects(f.execute('chat_wait', { chat_id: 'target' }, {
      requestOrdinaryConfirmation: () => assert.fail('Do not open a confirmation mid-wait'),
    }), { code: 'policy_denied', message: /Full access was revoked/ });
  }, { permissionLevel: 'full', options: { beforeWait: () => downgrade() } });
});

test('create-and-send admits one attributed turn and scopes reporting to its command', async () => {
  await fixture(async f => {
    const args = { title: 'Review', message: 'Inspect the changelog', report_back: true, client_request_id: 'review' };
    const result = await f.execute('chat_create', args);
    const record = f.repository.getCommand(result.commandId);
    assert.equal(record.chatId, result.chatId);
    assert.equal(record.command.message, args.message);
    assert.equal(record.command.provenance.actor, 'agent');
    assert.equal(record.command.provenance.sourceChatId, 'source');
    // Existing reports may have a deadline from the former dialog timeout.
    // They still belong to this active execution, even after slow setup.
    const grant = f.db.prepare("SELECT outbox_id, payload_json FROM chat_outbox WHERE kind='conversation.report'").get();
    f.db.prepare('UPDATE chat_outbox SET payload_json=? WHERE outbox_id=?')
      .run(JSON.stringify({ ...JSON.parse(grant.payload_json), expiresAt: 1 }), grant.outbox_id);
    assert.equal((await f.execute('chat_read', { chat_id: result.chatId }, { requestOrdinaryConfirmation: undefined })).command_id, result.commandId);
    assert.equal((await f.execute('chat_wait', { chat_id: result.chatId, timeout_ms: 0 }, { requestOrdinaryConfirmation: undefined })).command_id, result.commandId);
    assert.equal(f.repository.listCommands({ chatId: result.chatId }).length, 1);
  });
});

test('scheduled turns cannot bootstrap ordinary chat consent', async () => {
  await fixture(async f => {
    await assert.rejects(f.execute('chat_create', { title: 'Not requested' }, {
      requestOrdinaryConfirmation: () => assert.fail('An unattended turn should not open a request'),
    }), { code: 'policy_denied' });
    assert.equal(f.repository.listChats().length, 4);
  }, { scheduler: true });
});

test('creation is atomic across concurrent requests and a failed tool receipt', async () => {
  await fixture(async f => {
    const args = { title: 'Review', message: 'Inspect changelog', client_request_id: 'atomic-root' };
    await assert.rejects(f.execute('chat_create', args, { toolCallId: 'failing-receipt', settleOrdinaryCreation() {
      throw new Error('Simulated receipt failure');
    } }), /receipt failure/);
    assert.equal(f.repository.listChats().length, 4);
    const results = await Promise.all([
      f.execute('chat_create', args, { toolCallId: 'race-one' }),
      f.execute('chat_create', args, { toolCallId: 'race-two' }),
    ]);
    assert.equal(results[0].chatId, results[1].chatId);
    assert.equal(results.filter(result => result.replayed).length, 1);
    assert.equal(f.repository.listCommands({ chatId: results[0].chatId }).length, 1);
  });
});

test('changing source policy after confirmation prevents the uncommitted root and command', async () => {
  await fixture(async f => {
    const confirm = f.confirm();
    await assert.rejects(f.execute('chat_create', { title: 'Review', message: 'Inspect changelog' }, {
      requestOrdinaryConfirmation: async input => {
        const requestId = await confirm(input);
        f.revoke();
        return requestId;
      },
    }), { code: 'policy_denied' });
    assert.equal(f.repository.listChats().length, 4);
  });
});

test('creation verifies a selected existing checkout and never asks to use a foreign one', async () => {
  await fixture(async f => {
    await assert.rejects(f.execute('chat_create', { title: 'Foreign', workspace_id: 'other' }, {
      requestOrdinaryConfirmation: () => assert.fail('Foreign workspaces must be refused before requesting consent'),
    }), { code: 'workspace_denied' });
    const confirm = f.confirm();
    const result = await f.execute('chat_create', { title: 'Alternate', workspace_id: 'alternate' }, {
      requestOrdinaryConfirmation: input => {
        assert.equal(input.presentation.arguments.checkout, path.resolve('documentation'));
        return confirm(input);
      },
    });
    const created = f.repository.getChat(result.chatId);
    const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    assert.equal(normalize(created.worktreeRoot), normalize('documentation'));
    assert.equal(created.projectId, 'project');
  }, { alternate: true });
});
