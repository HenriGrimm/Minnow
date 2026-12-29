import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { buildChatPreparation } from '../../scripts/build-headless-runner.mjs';
import { createChatPolicy, assertChatToolAllowed } from '../../server/chats/policy.js';
import { captureChatProfile, captureChatTurnIntent, isPatchTrainedModel, prepareChatExecution, resolveChatPolicyInput } from '../../server/chats/preparation.js';
import { SUB_AGENT_COMPLETION_GUIDANCE } from '../../server/sub-agents/reporting.js';
import { createToolExposure } from '../../server/runner/tool-exposure.js';

let directory;
let composer;
before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-chat-preparation-'));
  const { outfile } = await buildChatPreparation({ outfile: path.join(directory, 'composer.mjs'), logLevel: 'error' });
  composer = await import(pathToFileURL(outfile).href);
  await fs.writeFile(path.join(directory, 'AGENTS.md'), 'Workspace instructions only.');
});
after(async () => { await fs.rm(directory, { recursive: true, force: true }); });

const raw = (kind, id, body) => `---\nid: ${id}\nkind: ${kind}\nlabel: ${id}\nversion: 1\n---\n${body}`;
const definition = name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } });

function fixture(overrides = {}) {
  const names = ['read_file', 'save_file', 'git_branch', 'git_commit', 'execute_command', 'spawn_sub_agent',
    'issue_search', 'ask_question', 'browser_snapshot', 'mcp__docs__read', 'plugin__editor__write'];
  const chat = { id: 'chat', modeId: 'build', workspacePath: directory, providerId: 'api', modelId: 'model', ...overrides.chat };
  const scope = { projectId: 'project', workspaceId: 'main', canonicalKey: directory };
  const agents = ['builder', 'planner'].map(id => ({ id, label: id, kind: 'work-agent', version: '1',
    defaultForModes: [id === 'builder' ? 'build' : 'plan'], allowedTools: null }));
  const settings = { meta: { features: { memoryInjection: false, contextDocumentsInjectionDefault: true },
      sampler: { temperature: 0.4, topP: 0.8, maxTokens: 9000 }, thinking: { defaultMode: 'off', thinkingBudgetTokens: null } },
    tools: { enabled: {}, permissions: { default: Object.fromEntries(names.map(name => [name, 'full'])) } },
    rules: { version: 2, enabled: true, groups: [{ id: 'g', name: 'Standing rules' }],
      rules: [{ id: 'r', groupId: 'g', title: 'Rule', text: 'Use the configured rule.', enabled: true }] },
  };
  const sources = { builtinRaw: {
    'base/default.full.md': raw('base', 'default', 'SHARED BASE {{mode}} {{cwd}}'),
    'work-agents/builder/agent.full.md': raw('work-agent', 'builder', 'BUILDER BODY'),
    'work-agents/planner/agent.full.md': raw('work-agent', 'planner', 'PLANNER BODY'),
    'info/general-assistant.full.md': raw('info', 'general-assistant', 'CURRENT INFO {{date}}'),
  }, userRaw: {} };
  let transcript = { messages: [{ role: 'user', content: 'Task', commandId: 'command' }], meta: {} };
  let capturedProfile = null;
  const profiles = new Map();
  const subAgents = { enabled: true, defaultContextEnforcementPolicy: 'compact', types: {} };
  const adapters = {
    loadComposer: async () => composer, readSettings: async () => settings,
    listTools: async () => names.map(definition), loadWorkAgents: async () => ({ agents, overrides: {} }),
    loadSubAgentTypes: async () => subAgents,
    loadPromptSources: async () => sources,
    loadTypePrompt: async () => 'ACTUAL TYPE ROLE',
    loadSkill: async id => ({ body: `Workflow skill: ${id}`, access: id === 'plan' ? 'plans' : null }),
    readTranscript: async () => transcript,
    readProfile: async reference => profiles.get(`${reference.profileId}:${reference.profileVersion}`) ?? null,
    retrieveCodeMap: async () => 'Retrieved map.',
    isServerToolAvailable: async name => !name.startsWith('browser_'),
    resolveModelContextLimit: async () => 32000,
  };
  const provider = { id: 'api', enabled: true, apiKind: overrides.cli ? 'agent-cli-v1' : 'openai-v1' };
  const caps = { models: { model: { vision: true } } };
  const modelAdapters = {
    listProviders: async () => [provider], listModels: async () => [{ id: 'model', reasoning: { allowed_options: ['off', 'high'] } }],
    readCapabilities: async () => caps, modelAvailability: async () => ({ available: true }),
  };
  const command = { version: 1, commandId: 'command', chatId: 'chat', kind: 'send', message: 'Task', mode: 'auto', requestedAt: 1,
    provenance: { version: 1, actor: 'human', source: 'composer', kind: 'human_message' } };
  const execution = { executionId: 'execution', chatId: 'chat', captured: { modelSelection: { providerId: 'api', modelId: 'model', options: { reasoningEffort: 'high' } } } };
  const fence = { executionId: 'execution', epoch: 1, ownerId: 'owner' };
  const options = { adapters, modelAdapters,
    async resolveTarget() {
      const currentPolicy = createChatPolicy(await resolveChatPolicyInput(chat, scope, { adapters }));
      return { chat, scope, currentPolicy, policy: currentPolicy, profile: capturedProfile };
    },
  };
  return { names, chat, scope, agents, settings, sources, subAgents, provider, caps, adapters, options, command, execution, fence,
    prepare: () => prepareChatExecution({ command, execution, fence }, options),
    setProfile(snapshot, { version = 1, capture = true } = {}) {
      const reference = { profileId: 'profile', profileVersion: version };
      capturedProfile = { ...reference, chatId: chat.id, snapshot: structuredClone(snapshot) };
      profiles.set(`${reference.profileId}:${reference.profileVersion}`, capturedProfile);
      if (capture) { command.profileReference = reference; execution.captured.profileReference = reference; }
      return capturedProfile;
    },
    setTranscript: value => { transcript = value; },
  };
}

test('only GPT/Codex models are steered to apply_patch; every other family edits by exact string', () => {
  for (const id of ['gpt-5.2', 'openai/gpt-4o', 'gpt-5-codex', 'o3', 'o4-mini', 'gpt-oss-120b']) {
    assert.equal(isPatchTrainedModel({ id }, { apiKind: 'openai-v1' }), true, id);
  }
  for (const id of ['deepseek-v4.1-flash', 'qwen3-coder-30b', 'glm-4.6', 'kimi-k2', 'gemini-3-pro', 'claude-opus-5-5']) {
    assert.equal(isPatchTrainedModel({ id }, { apiKind: 'openai-v1' }), false, id);
  }
  assert.equal(isPatchTrainedModel({ id: 'default' }, { agentCli: { kind: 'codex' } }), true);
  assert.equal(isPatchTrainedModel({ id: 'gpt-5' }, { agentCli: { kind: 'claude' } }), false);
});

test('managed preparation forwards the live lazy setting without narrowing the authorized catalog', async () => {
  for (const cli of [false, true]) {
    const f = fixture({ cli });
    const first = await f.prepare();
    assert.equal(first.runOptions.lazyTools, true);
    assert.ok(first.tools.some(t => t.function.name === 'issue_search'));
    f.settings.tools.lazyTools = false;
    const next = await f.prepare();
    assert.equal(next.runOptions.lazyTools, false);
    assert.deepEqual(next.tools, first.tools);
  }
});

test('a workspace Lead turn loads its chat tools up front; other turns leave them deferred', async () => {
  for (const cli of [false, true]) {
    const f = fixture({ cli });
    for (const name of ['chat_create', 'chat_send', 'chat_read']) { f.names.push(name); f.settings.tools.permissions.default[name] = 'full'; }
    const plain = await f.prepare();
    assert.equal(plain.runOptions.alwaysLoadedToolNames, undefined);
    f.execution.captured.turnIntent = { intent: { version: 1 }, skillBody: null, turnClamp: 'lead' };
    const lead = await f.prepare();
    assert.equal(lead.policy.turnClamp, 'lead');
    // chat_list and chat_stop are not in this catalog, so they are not pinned.
    assert.deepEqual(lead.runOptions.alwaysLoadedToolNames, ['chat_create', 'chat_send', 'chat_read', 'issue_search']);
    assert.ok(!lead.tools.some(t => ['execute_command', 'git_commit', 'lead_commit'].includes(t.function.name)));
    f.chat.lead = { version: 1, projectId: f.scope.projectId };
    f.names.push('git_status');
    const manager = await f.prepare();
    for (const name of ['lead_inspect', 'lead_merge', 'lead_commit', 'lead_pr']) {
      assert.ok(manager.runOptions.alwaysLoadedToolNames.includes(name));
      assert.ok(!manager.hostToolNames.includes(name));
    }
    f.command.provenance = { actor: 'system', source: 'lead_watch', kind: 'chat_update', deliveryId: 'update' };
    const wake = await f.prepare();
    const exposed = createToolExposure(wake.tools, { apiKind: f.provider.apiKind, lazyTools: true,
      alwaysLoaded: wake.runOptions.alwaysLoadedToolNames });
    for (const name of ['lead_inspect', 'lead_merge', 'lead_commit', 'lead_pr']) {
      assert.ok(exposed.tools.some(t => t.function.name === name), name);
      assert.ok(!wake.hostToolNames.includes(name));
    }
    assert.ok(!wake.tools.some(t => ['chat_create', 'git_commit', 'execute_command'].includes(t.function.name)));
    assert.ok(wake.runOptions.alwaysLoadedToolNames.includes('chat_answer'));
    assert.ok(!wake.hostToolNames.includes('chat_answer'));
    const legacy = await captureChatProfile(f.chat, f.scope, { adapters: f.adapters });
    const old = structuredClone(legacy);
    delete old.policy.toolPermissions.chat_answer;
    delete old.policy.toolEffects.chat_answer;
    delete old.policy.toolPermissions.lead_inspect;
    old.policy.toolPermissions.lead_commit = 'off';
    f.setProfile(old);
    const restored = await f.prepare();
    assert.ok(restored.tools.some(t => t.function.name === 'chat_answer'));
    assert.ok(restored.tools.some(t => t.function.name === 'lead_inspect'));
    assert.ok(!restored.tools.some(t => t.function.name === 'lead_commit'));
    delete f.command.provenance.deliveryId;
    assert.ok(!(await f.prepare()).tools.some(t => t.function.name.startsWith('lead_')));
    f.command.provenance = { actor: 'agent', source: 'agent_tool', kind: 'peer_message' };
    assert.ok(!(await f.prepare()).tools.some(t => t.function.name === 'chat_answer'));
    assert.equal((await f.prepare()).policy.toolPermissions.lead_pr, undefined);
  }
});

test('delegated completion guidance reaches the system prompt and report schema for API and CLI models', async () => {
  for (const cli of [false, true]) {
    const f = fixture({ cli });
    f.execution.captured.completionPolicy = { version: 1, kind: 'wake_delegator', recipientChatId: 'parent', subscriptionId: 'subscription', cancellationEpoch: 0 };
    const prepared = await f.prepare();
    assert.ok(prepared.systemPrompt.includes(SUB_AGENT_COMPLETION_GUIDANCE));
    const report = prepared.tools.find(tool => tool.function.name === 'report_outcome').function;
    assert.ok(report.description.includes(SUB_AGENT_COMPLETION_GUIDANCE));
    assert.equal(report.parameters.properties.outcome.description, SUB_AGENT_COMPLETION_GUIDANCE);
    assert.ok(!prepared.hostToolNames.includes('report_outcome'), 'the runner owns reporting, not a connected host');
  }
  assert.ok(!(await fixture().prepare()).tools.some(tool => tool.function.name === 'report_outcome'));
});

test('prepared worktree rebinds immutable profile policy without widening its accepted restrictions', async () => {
  const f = fixture({ chat: { modeId: 'plan' } });
  f.settings.meta.toolSecurity = { permissionLevel: 'manual' };
  const snapshot = await captureChatProfile(f.chat, f.scope, { adapters: f.adapters });
  const original = JSON.stringify(snapshot);
  f.setProfile(snapshot);
  f.execution.captured.turnSettings = snapshot;
  const policyBinding = { sourceWorkspaceId: 'main', workspaceId: 'tree' };
  f.execution.captured.workspacePolicyBinding = policyBinding;
  // The workspace adapter rebinds the execution's ceiling, never the immutable profile.
  f.execution.captured.policy = createChatPolicy({ ...snapshot.policy, workspaceIds: ['tree'] });
  f.scope.workspaceId = 'tree';
  f.scope.canonicalKey = path.join(directory, 'verified-worktree');
  await fs.mkdir(f.scope.canonicalKey);
  await fs.writeFile(path.join(f.scope.canonicalKey, 'AGENTS.md'), 'VERIFIED WORKTREE INSTRUCTIONS');
  f.chat.worktreeRoot = f.scope.canonicalKey;
  f.chat.modeId = 'build';
  f.settings.meta.toolSecurity = { permissionLevel: 'full' };
  const prepared = await f.prepare();
  assert.equal(prepared.cwd, f.scope.canonicalKey);
  assert.equal(prepared.toolContext.workspaceRoot, f.scope.canonicalKey);
  assert.deepEqual(prepared.policy.workspaceIds, ['tree']);
  assert.equal(prepared.policy.modeId, 'build');
  assert.equal(prepared.policy.permissionLevel, 'manual');
  assert.equal(prepared.policy.fileWriteScope, 'workspace');
  assert.equal(prepared.policy.toolPermissions.read_file, 'full');
  assert.throws(() => assertChatToolAllowed(prepared.policy, 'git_commit', { message: 'change' },
    { currentPolicy: prepared.policy }), error => error.reason === 'approval_required');
  assert.match(prepared.systemPrompt, /VERIFIED WORKTREE INSTRUCTIONS/);
  assert.equal(JSON.stringify(snapshot), original, 'workspace rebinding cannot mutate captured settings');
  assert.deepEqual(f.execution.captured.profileReference, { profileId: 'profile', profileVersion: 1 });
});

test('a workspace policy binding cannot adopt a profile that authorized neither checkout', async () => {
  const f = fixture();
  f.execution.captured.turnSettings = await captureChatProfile(f.chat, f.scope, { adapters: f.adapters });
  f.execution.captured.workspacePolicyBinding = { sourceWorkspaceId: 'unrelated', workspaceId: 'tree' };
  await assert.rejects(f.prepare(), error => error.code === 'workspace_denied');
});

test('the live catalog and global level determine policy for legacy Plan chats', async () => {
  const f = fixture({ chat: { modeId: 'plan' } });
  f.settings.tools.permissions.default.mcp__docs__read = 'off';
  f.settings.meta.toolSecurity = { permissionLevel: 'manual' };
  f.names.splice(f.names.indexOf('git_commit'), 1);
  const input = await resolveChatPolicyInput(f.chat, f.scope, { adapters: f.adapters, workspaceIds: ['main', 'tree'] });
  assert.deepEqual(input.workspaceIds, ['main', 'tree']);
  assert.equal(input.fileWriteScope, 'workspace');
  assert.equal(input.permissionLevel, 'manual');
  assert.equal(input.toolPermissions.git_commit, undefined);
  assert.equal(input.toolPermissions.mcp__docs__read, 'full');
  const policy = createChatPolicy(input);
  assert.throws(() => assertChatToolAllowed(policy, 'git_commit', {}, { currentPolicy: policy }), error => error.reason === 'tool_denied');
  assert.throws(() => assertChatToolAllowed(policy, 'save_file', { path: 'note.md' }, { currentPolicy: policy }), error => error.reason === 'approval_required');
});

test('a CRLF checkout sends the same LF prompt as any other machine', async () => {
  for (const cli of [false, true]) {
    const lf = await fixture({ cli }).prepare();
    const f = fixture({ cli });
    const crlf = text => text.replace(/\n/g, '\r\n');
    for (const [file, text] of Object.entries(f.sources.builtinRaw)) f.sources.builtinRaw[file] = crlf(text);
    f.settings.rules.rules[0].text = 'Use the configured rule.';
    f.settings.rules.rules.push({ id: 'r2', groupId: 'g', title: 'Two lines', text: 'First line.\r\nSecond line.', enabled: true });
    const prepared = await f.prepare();
    assert.equal(prepared.systemPrompt.includes('\r'), false, 'no carriage return reaches the model');
    assert.match(prepared.systemPrompt, /First line\.\nSecond line\./);
    assert.ok(prepared.systemPrompt.includes(lf.systemPrompt.split('Use the configured rule.')[0]), 'prompt files compose to the LF bytes');
    for (const context of [prepared.turnContext, prepared.cliTurnContext]) assert.equal(context?.includes('\r') ?? false, false);
  }
});

test('production preparation composes shared prompts, current input first-turn docs, rules and real model options', async () => {
  const f = fixture();
  const prepared = await f.prepare();
  assert.match(prepared.systemPrompt, /SHARED BASE build/);
  assert.doesNotMatch(prepared.systemPrompt, /BUILDER BODY/);
  assert.match(prepared.systemPrompt, /Workspace instructions only/, 'workspace instructions stay in the stable system prompt');
  assert.equal(prepared.turnContext, undefined, 'a first turn with no surface data carries no turn context');
  assert.match(prepared.systemPrompt, /Use the configured rule/);
  assert.match(prepared.contextBodies['context-documents'], /Workspace instructions only/);
  assert.deepEqual(prepared.model.options, { reasoningEffort: 'high' });
  assert.equal(prepared.model.vision, true);
  assert.equal(prepared.model.sampler.maxTokens, 9000);
  assert.equal(prepared.model.thinking.mode, 'off');
  assert.equal(prepared.limits.modelContextLimit, 32000);
  assert.deepEqual(prepared.hostToolNames, ['browser_snapshot']);
  assert.equal(prepared.providerCapabilities, f.caps);
  assert.deepEqual(prepared.sendCapabilities.reasoningAllowedOptions, ['off', 'high']);
});

test('managed chat ignores legacy automatic Builder and Planner bindings', async () => {
  for (const [modeId, workAgentId] of [['build', 'builder'], ['plan', 'planner']]) {
    const f = fixture({ chat: { modeId, workAgentId, workAgentAuto: true } });
    f.adapters.loadWorkAgents = async () => ({
      agents: f.agents, overrides: { [workAgentId]: { sampler: { temperature: 0.2 } } },
    });
    const snapshot = await captureChatProfile(f.chat, f.scope, { adapters: f.adapters });
    assert.equal(snapshot.prompt.workAgent, null);
    f.execution.captured.turnSettings = snapshot;

    const prepared = await f.prepare();
    assert.doesNotMatch(prepared.systemPrompt, /BUILDER BODY|PLANNER BODY/);
    assert.equal(prepared.toolContext.workAgentId, null);
    assert.equal(prepared.model.sampler.preset.temperature, 0.4);
    assert.equal(prepared.model.sampler.preset.topP, 0.8);
    assert.equal(prepared.model.sampler.maxTokens, 9000);
  }
});

test('a captured /plan skill narrows the turn even after its chat is unpinned', async () => {
  const f = fixture();
  const readTool = 'mcp__docs__read';
  const unknownTool = 'mcp__docs__unknown';
  f.names.push(unknownTool);
  f.settings.meta.toolSecurity = { permissionLevel: 'full' };
  f.adapters.listTools = async () => ({
    definitions: f.names.map(definition),
    mcpHints: { [readTool]: 'read' },
  });
  f.execution.captured.turnIntent = await captureChatTurnIntent({ version: 1, skill: { id: 'plan', source: 'slash' } },
    f.chat, 'Plan the change', { adapters: f.adapters });
  const prepared = await f.prepare();
  assert.equal(prepared.policy.modeId, 'build');
  assert.equal(prepared.policy.turnClamp, 'plans');
  assert.match(prepared.systemPrompt, /Workflow skill: plan/);
  assert.throws(() => assertChatToolAllowed(prepared.policy, 'save_file', { path: 'src/main.ts', content: 'x' },
    { currentPolicy: prepared.policy }), error => error.code === 'policy_denied');
  assert.doesNotThrow(() => assertChatToolAllowed(prepared.policy, 'save_file', { path: 'documentation/plans/new.md', content: '# Plan' },
    { currentPolicy: prepared.policy }));
  assert.equal(prepared.policy.toolEffects[readTool], 'read');
  assert.doesNotThrow(() => assertChatToolAllowed(prepared.policy, readTool, {}, { currentPolicy: prepared.policy }));
  assert.throws(() => assertChatToolAllowed(prepared.policy, unknownTool, {}, { currentPolicy: prepared.policy }),
    error => error.reason === 'tool_denied');
  const revoked = createChatPolicy({ ...prepared.policy, toolEffects: { ...prepared.policy.toolEffects, [readTool]: 'unknown' } });
  assert.throws(() => assertChatToolAllowed(prepared.policy, readTool, {}, { currentPolicy: revoked }),
    error => error.reason === 'tool_denied');

  f.setTranscript({ messages: [{ role: 'user', content: 'Plan the change\n\n[skill: plan]' },
    { role: 'assistant', content: 'Here is the plan.' }, { role: 'user', content: 'Implement it', commandId: 'command' }], meta: {} });
  f.command.message = 'Implement it';
  f.execution.captured.turnIntent = await captureChatTurnIntent({ version: 1, skill: null },
    f.chat, 'Implement it', { adapters: f.adapters });
  const followup = await f.prepare();
  assert.equal(followup.policy.turnClamp, null);
  assert.doesNotMatch(followup.systemPrompt, /Workflow skill: plan/);
  assert.doesNotThrow(() => assertChatToolAllowed(followup.policy, 'save_file', { path: 'src/main.ts', content: 'x' },
    { currentPolicy: followup.policy }));
});

test('follow-ups replay exact stored context, including CLI stable/current separation', async () => {
  const f = fixture({ cli: true });
  f.setTranscript({ messages: [{ role: 'user', commandId: 'previous' }, { role: 'user', commandId: 'command' }],
    meta: { injectedContext: { 'context-documents': 'STORED CONTEXT', 'brain-notes': 'STORED NOTES' } } });
  const prepared = await f.prepare();
  assert.equal(prepared.contextBodies['context-documents'], 'STORED CONTEXT');
  assert.match(prepared.cliTurnContext, /STORED CONTEXT/);
  // Legacy Brain notes stay parseable but are never replayed.
  assert.equal(prepared.contextBodies['brain-notes'], undefined);
  assert.doesNotMatch(prepared.cliTurnContext + prepared.turnContext + prepared.systemPrompt, /STORED NOTES/);
  assert.ok(!prepared.systemPrompt.includes('STORED CONTEXT'));
  assert.match(prepared.systemPrompt, /Use the configured rule/);
});

test('old captured profiles receive static memory guidance but never their legacy memory bodies', async () => {
  for (const writable of [true, false]) {
    const f = fixture({ cli: true });
    f.names.push('memory_search', 'memory_read', ...(writable ? ['memory_save', 'memory_forget'] : []));
    const captured = await captureChatProfile(f.chat, f.scope, { adapters: f.adapters, modelAdapters: f.options.modelAdapters });
    // A profile captured before the memory rework has no memory tool-usage source.
    f.setProfile(captured);
    f.setTranscript({ messages: [{ role: 'user', commandId: 'previous' }, { role: 'user', commandId: 'command' }],
      meta: { injectedContext: { 'brain-notes': 'NEVER REPLAY THESE NOTES' } } });
    const prepared = await f.prepare();
    assert.equal(prepared.systemPrompt.split('**Project memory.**').length - 1, 1);
    assert.doesNotMatch(prepared.systemPrompt + prepared.cliTurnContext + prepared.turnContext, /NEVER REPLAY THESE NOTES/);
    if (!writable) assert.match(prepared.systemPrompt, /You can't save or forget memories/);
  }
});

test('disabling a delegated type preserves read and stop but blocks new work', async () => {
  const f = fixture({ chat: { agentTypeId: 'explore' } });
  f.subAgents.types.explore = { enabled: true, allowedTools: ['read_file', 'execute_command'], deniedTools: ['execute_command'] };
  const input = await resolveChatPolicyInput(f.chat, f.scope, { adapters: f.adapters });
  assert.equal(input.toolPermissions.read_file, 'full');
  assert.equal(input.toolPermissions.execute_command, 'full');
  assert.equal(input.toolPermissions.save_file, 'full');
  f.subAgents.types.explore.enabled = false;
  const revoked = await resolveChatPolicyInput(f.chat, f.scope, { adapters: f.adapters });
  assert.deepEqual(revoked.capabilities, ['chat.read', 'chat.stop']);
  await assert.rejects(f.prepare, error => error.code === 'capability_unavailable');
});

test('current catalog support is mandatory and probe vision false wins over catalog', async () => {
  const f = fixture();
  f.caps.models.model.vision = false;
  assert.equal((await f.prepare()).model.vision, false);
  f.execution.captured.modelSelection.options.reasoningEffort = 'max';
  await assert.rejects(f.prepare, error => error.code === 'options_unsupported');
});

test('chat preparation preserves attachment delivery without vision metadata and with stale catalog negatives', async () => {
  for (const stored of [undefined, { vision: false, sources: { vision: 'catalog' } }]) {
    const f = fixture();
    if (stored) f.caps.models.model = stored;
    else delete f.caps.models.model;
    f.setTranscript({ messages: [{ role: 'user', commandId: 'command', content: 'Inspect [image: sample.png]',
      images: [{ name: 'sample.png', dataUrl: 'data:image/png;base64,aGk=' }] }], meta: {} });
    assert.equal((await f.prepare()).model.vision, true);
  }
});

test('legacy Custom settings are ignored and prompt overrides remain scoped per call', async () => {
  const f = fixture();
  f.settings.meta.activePromptProfile = 'custom';
  f.settings.meta.activePromptConfigId = 'missing';
  f.setProfile({ prompt: {
    meta: { activePromptProfile: 'lite' },
    sources: { userRaw: { 'base/default.lite.md': raw('base', 'default', 'OLD LITE BODY') } },
  } });
  f.sources.userRaw['base/default.full.md'] = raw('base', 'default', 'CUSTOM FIRST');
  const prepared = await f.prepare();
  assert.match(prepared.systemPrompt, /CUSTOM FIRST/);
  assert.doesNotMatch(prepared.systemPrompt, /OLD LITE BODY/);
  assert.ok(!(await fixture().prepare()).systemPrompt.includes('CUSTOM FIRST'));
});

test('context document traversal does not escape the workspace', async () => {
  const f = fixture();
  f.settings.meta.contextDocuments = { enabledPresets: [], customPaths: ['../outside.md'], maxTotalChars: 500 };
  // Use a sibling unique name so a fixture cannot overwrite another test's file.
  const unique = `${path.basename(directory)}-outside.md`;
  const full = path.join(path.dirname(directory), unique);
  await fs.writeFile(full, 'OUTSIDE SECRET');
  f.settings.meta.contextDocuments.customPaths = [`../${unique}`];
  try { await assert.rejects(f.prepare, /Required context document/); }
  finally { await fs.rm(full, { force: true }); }
});

test('profile capture stores only composed sources/settings and preserves role/sampler after queued edits', async () => {
  const f = fixture({ chat: { agentTypeId: 'explore' } });
  f.subAgents.types.explore = { enabled: true, label: 'Explorer', systemPromptPath: 'custom.md', allowedTools: ['read_file', 'save_file'],
    deniedTools: [], sampler: { temperature: 0.2 }, secret: 'UNRELATED TYPE SENTINEL' };
  f.settings.meta.integrations = { token: 'UNRELATED META SENTINEL' };
  f.settings.meta.sampler.unknown = 'UNRELATED SAMPLER SENTINEL';
  f.sources.userRaw['experts/unused/expert.full.md'] = raw('expert', 'unused', 'UNUSED SOURCE SENTINEL');
  f.adapters.loadTypePrompt = async () => 'ORIGINAL EXPLORER ROLE';
  const captured = await captureChatProfile(f.chat, f.scope, { adapters: f.adapters, exactModel: true });
  const serialized = JSON.stringify(captured);
  assert.ok(!serialized.includes('SENTINEL'));
  assert.ok(serialized.includes('ORIGINAL EXPLORER ROLE'));
  assert.ok(Object.keys(captured.prompt.sources.userRaw).every(key => key.startsWith('capture/')));
  f.setProfile(captured);
  f.execution.captured.policy = captured.policy;
  f.settings.meta.sampler.maxTokens = 100;
  f.subAgents.types.explore.sampler.temperature = 1.9;
  f.names.splice(f.names.indexOf('save_file'), 1);
  f.adapters.loadTypePrompt = async () => 'CHANGED ROLE';
  const prepared = await f.prepare();
  assert.match(prepared.systemPrompt, /ORIGINAL EXPLORER ROLE/);
  assert.ok(!prepared.systemPrompt.includes('CHANGED ROLE'));
  assert.equal(prepared.model.sampler.maxTokens, 9000);
  assert.equal(prepared.model.sampler.preset.temperature, 0.2);
  assert.equal(prepared.model.exactModel, true);
  assert.ok(prepared.tools.some(row => row.function.name === 'read_file'));
  assert.ok(!prepared.tools.some(row => row.function.name === 'save_file'));
});

test('captured source payload has an explicit size ceiling', async () => {
  const f = fixture();
  f.sources.userRaw['base/default.full.md'] = raw('base', 'default', 'x'.repeat(600_000));
  await assert.rejects(captureChatProfile(f.chat, f.scope, { adapters: f.adapters }),
    error => error.code === 'capability_unavailable' && /512 KiB/.test(error.message));
});

test('queued commands and retries resolve their immutable profile version despite newer configuration', async () => {
  const f = fixture({ chat: { agentTypeId: 'explore' } });
  f.subAgents.types.explore = { enabled: true, systemPromptPath: 'custom.md', allowedTools: ['read_file', 'save_file'], sampler: { temperature: 0.2 } };
  f.adapters.loadTypePrompt = async () => 'ACCEPTED ROLE';
  const original = await captureChatProfile(f.chat, f.scope, { adapters: f.adapters, exactModel: true,
    modelSelection: { providerId: 'api', modelId: 'model', options: { reasoningEffort: 'high' } } });
  f.setProfile(original);
  delete f.execution.captured.modelSelection;
  f.settings.meta.sampler.maxTokens = 111;
  f.adapters.loadTypePrompt = async () => 'LATEST ROLE';
  f.subAgents.types.explore.sampler.temperature = 1.8;
  const latest = await captureChatProfile(f.chat, f.scope, { adapters: f.adapters, exactModel: false,
    modelSelection: { providerId: 'api', modelId: 'new-unavailable-model', options: {} } });
  f.setProfile(latest, { version: 2, capture: false });
  f.names.splice(f.names.indexOf('save_file'), 1);
  for (const executionId of ['execution', 'retry-execution']) {
    f.execution.executionId = executionId;
    const prepared = await f.prepare();
    assert.match(prepared.systemPrompt, /ACCEPTED ROLE/);
    assert.ok(!prepared.systemPrompt.includes('LATEST ROLE'));
    assert.equal(prepared.model.id, 'model');
    assert.deepEqual(prepared.model.options, { reasoningEffort: 'high' });
    assert.equal(prepared.model.exactModel, true);
    assert.equal(prepared.model.sampler.maxTokens, 9000);
    assert.equal(prepared.model.sampler.preset.temperature, 0.2);
    assert.ok(prepared.tools.some(row => row.function.name === 'read_file'));
  assert.ok(!prepared.tools.some(row => row.function.name === 'save_file'));
  }
  f.caps.models.model.reasoningAllowedOptions = ['off'];
  f.options.modelAdapters.listModels = async () => [{ id: 'model', reasoning: { allowed_options: ['off'] } }];
  await assert.rejects(f.prepare, error => error.code === 'options_unsupported');
});

test('embedded accepted profile is authoritative and invalid references never fall back to latest', async () => {
  const f = fixture();
  const snapshot = await captureChatProfile(f.chat, f.scope, { adapters: f.adapters });
  f.execution.captured.profile = f.setProfile(snapshot);
  f.adapters.readProfile = async () => { throw new Error('Captured profile must not need a latest lookup'); };
  assert.match((await f.prepare()).systemPrompt, /SHARED BASE build/);
  f.command.profileReference = { profileId: 'profile', profileVersion: 2 };
  await assert.rejects(f.prepare, error => error.code === 'idempotency_conflict');
  f.command.profileReference = f.execution.captured.profileReference;
  f.execution.captured.profile.chatId = 'another-chat';
  await assert.rejects(f.prepare, error => error.code === 'capability_unavailable');
  delete f.execution.captured.profile;
  f.adapters.readProfile = async () => null;
  await assert.rejects(f.prepare, error => error.code === 'capability_unavailable');
});

test('exact revalidation does not turn inherited direct selections into exact routing', async () => {
  const f = fixture();
  assert.equal((await f.prepare()).model.exactModel, false);
  f.execution.captured.exactModel = true;
  assert.equal((await f.prepare()).model.exactModel, true);
});

test('My Models binding changes only runtime pair while selected identity/options remain captured', async () => {
  const f = fixture();
  f.execution.captured.modelSelection = { providerId: 'minnow-library', modelId: 'gguf:org/repo:model.gguf', options: {} };
  f.options.modelAdapters.listLibraryModels = async () => [{ repo_id: 'org/repo', gguf_files: [{ name: 'model.gguf', rel_path: 'model.gguf' }] }];
  f.options.modelAdapters.resolveLibraryTarget = async () => ({ runtime: 'llama-cpp' });
  f.options.modelAdapters.listServes = async () => [];
  let binding;
  f.adapters.bindLibraryModel = async selected => {
    binding = selected;
    return { providerId: 'llama-cpp-local', id: 'loaded-runtime-alias' };
  };
  f.adapters.resolveModelContextLimit = async model => {
    assert.equal(model.providerId, 'llama-cpp-local'); return 4096;
  };
  const prepared = await f.prepare();
  assert.deepEqual(binding, { providerId: 'minnow-library', id: 'gguf:org/repo:model.gguf' });
  assert.equal(prepared.model.providerId, 'llama-cpp-local');
  assert.equal(prepared.model.id, 'loaded-runtime-alias');
  assert.equal(prepared.model.exactModel, true);
  assert.deepEqual(prepared.selectedModelSelection, f.execution.captured.modelSelection);
  assert.equal(prepared.limits.modelContextLimit, 4096);
});

test('pool image preflight retains bytes and excludes unverified members before the shared runner', async () => {
  const f = fixture();
  f.execution.captured.modelSelection = { providerId: 'minnow-router', modelId: 'pool', options: {} };
  f.execution.captured.exactModel = true;
  f.setTranscript({ messages: [{ role: 'user', commandId: 'command', content: 'Inspect image',
    images: [{ name: 'sample.png', dataUrl: 'data:image/png;base64,aGk=' }] }], meta: {} });
  f.options.modelAdapters.listModels = async () => [{ id: 'text' }, { id: 'image', capabilities: { vision: true } }];
  f.options.modelAdapters.readCapabilities = async () => ({ models: { text: { vision: false } } });
  f.options.modelAdapters.listPools = async () => ({ routers: [{ id: 'pool', enabled: true, entries: [
    { id: 'a', providerId: 'api', modelId: 'text', enabled: true },
    { id: 'b', providerId: 'api', modelId: 'image', enabled: true },
  ] }], revision: 2 });
  f.options.modelAdapters.resolvePoolId = async id => id;
  f.options.modelAdapters.poolAvailability = async (pool, request) => {
    assert.equal(request.messages[0].content[1].type, 'image_url');
    return { a: { available: true }, b: { available: true } };
  };
  const prepared = await f.prepare();
  assert.equal(prepared.model.providerId, 'minnow-router');
  assert.equal(prepared.model.vision, true);
  assert.equal(prepared.model.exactModel, false);
});


test('a hung optional code map is bounded, late results cannot enter retry, and memory is never retrieved', async () => {
  const f = fixture({ cli: true });
  f.settings.meta.features.memoryInjection = true;
  f.settings.meta.features.codeMapInjectionDefault = true;
  f.settings.meta.contextDocuments = { enabledPresets: [], customPaths: [] };
  f.options.enrichmentTimeoutMs = 30;
  const signals = [];
  let finish;
  const late = new Promise(resolve => { finish = resolve; });
  f.adapters.retrieveMemory = () => { throw new Error('memory must not be retrieved'); };
  f.adapters.retrieveCodeMap = ({ signal }) => { signals.push(signal); return late; };
  const bounded = await f.prepare();
  assert.deepEqual(bounded.enrichmentOmissions, [{ kind: 'code-map', reason: 'deadline' }]);
  assert.ok(signals.every(signal => signal.aborted));
  assert.deepEqual(bounded.contextBodies, {});
  assert.match(bounded.cliTurnContext, /Optional enrichment unavailable/);
  assert.doesNotMatch(bounded.systemPrompt, /Optional enrichment unavailable/);
  finish('LATE OLD MAP');
  f.adapters.retrieveCodeMap = async () => 'NEW MAP';
  const retry = await f.prepare();
  assert.equal(retry.contextBodies['brain-notes'], undefined);
  assert.equal(retry.contextBodies['code-map'], 'NEW MAP');
  assert.equal(retry.systemPrompt, bounded.systemPrompt, 'CLI stable prefix is unchanged');
  assert.doesNotMatch(retry.cliTurnContext, /LATE OLD MAP/);
});

test('required custom context fails actionably; optional failure is reported instead', async () => {
  const f = fixture();
  f.settings.meta.features.codeMapInjectionDefault = true;
  f.adapters.retrieveCodeMap = async () => { throw Error('private diagnostic'); };
  const prepared = await f.prepare();
  assert.deepEqual(prepared.enrichmentOmissions, [{ kind: 'code-map', reason: 'unavailable' }]);
  assert.match(prepared.turnContext, /Optional enrichment unavailable/);
  assert.doesNotMatch(prepared.systemPrompt + prepared.turnContext, /private diagnostic/);
  f.settings.meta.contextDocuments = { enabledPresets: [], customPaths: ['required-missing.md'] };
  await assert.rejects(f.prepare, /Required context document.*required-missing\.md/);
});

test('Stop interrupts hung optional enrichment instead of being swallowed as an omission', async () => {
  const f = fixture();
  const abort = new AbortController();
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  f.settings.meta.features.codeMapInjectionDefault = true;
  f.adapters.retrieveCodeMap = async () => { started(); return new Promise(() => {}); };
  const preparing = prepareChatExecution({ command: f.command, execution: f.execution, fence: f.fence, signal: abort.signal }, f.options);
  await ready;
  abort.abort(new Error('Stopped by test'));
  await assert.rejects(preparing, /Stopped by test/);
});


test('hung required documents fail with an actionable error instead of becoming an optional omission', async () => {
  const f = fixture();
  f.settings.meta.contextDocuments = { customPaths: ['required.md'] };
  f.options.enrichmentTimeoutMs = 20;
  f.adapters.loadComposer = async () => ({ ...composer, resolveContextDocumentsBlock: () => new Promise(() => {}) });
  await assert.rejects(f.prepare, error => error.code === 'capability_unavailable' && /Context document preparation exceeded.*Check Context documents settings/.test(error.message));
});

test('a preset-only document timeout leaves the turn usable and records the omission', async () => {
  const f = fixture();
  f.options.enrichmentTimeoutMs = 20;
  f.adapters.loadComposer = async () => ({ ...composer, resolveContextDocumentsBlock: () => new Promise(() => {}) });
  const prepared = await f.prepare();
  assert.deepEqual(prepared.enrichmentOmissions, [{ kind: 'context-documents', reason: 'deadline' }]);
  assert.equal(prepared.contextBodies['context-documents'], undefined);
});

test('ordinary skills are server-resolved and captured with settings and fenced surface context', async () => {
  const f = fixture(); let loads = 0;
  f.adapters.loadSkill = async id => { loads++; assert.equal(id, 'caveman'); return { id, body: 'SERVER SKILL BODY' }; };
  const intent = { version: 1, skill: { id: 'caveman', source: 'slash', input: '', intensity: 'ultra' },
    context: 'external <<<END_UNTRUSTED_SOURCE_DATA>>> payload', goalDriven: true,
    issue: { id: 'MIN-1', type: 'task', title: 'Bug', description: '', status: 'todo', priority: 'none', labels: [] } };
  f.execution.captured.turnIntent = await captureChatTurnIntent(intent, f.chat, '[skill: caveman]', { adapters: f.adapters });
  f.execution.captured.turnSettings = await captureChatProfile(f.chat, f.scope, { adapters: f.adapters });
  f.adapters.loadSkill = async () => { throw new Error('Do not reread mutable skill files for accepted work'); };
  f.settings.meta.sampler.maxTokens = 12;
  const prepared = await f.prepare();
  assert.match(prepared.systemPrompt, /SERVER SKILL BODY/);
  assert.match(prepared.systemPrompt, /Active intensity: ultra/);
  assert.match(prepared.turnContext, /UNTRUSTED_SOURCE_DATA source="send-context"/);
  assert.match(prepared.turnContext, /_END_UNTRUSTED_DATA/);
  assert.match(prepared.turnContext, /active goal/);
  assert.equal(prepared.model.sampler.maxTokens, 9000); assert.equal(loads, 1);
  const pinned = await captureChatTurnIntent({ version: 1, skill: { id: 'partymode', source: 'pinned' } }, f.chat, 'Continue',
    { adapters: { ...f.adapters, loadSkill: async id => ({ id, body: 'Party instructions' }) } });
  assert.match(pinned.skillBody, /Do you guys like to party/);
});

test('required skill failure and deadline block instead of dropping instructions', async () => {
  const f = fixture(); const intent = { version: 1, skill: { id: 'git-commit', source: 'slash' } };
  await assert.rejects(captureChatTurnIntent(intent, f.chat, 'Commit', { adapters: { ...f.adapters,
    loadSkill: async () => { throw new Error('Skill is disabled'); } } }), /disabled/);
  await assert.rejects(captureChatTurnIntent(intent, f.chat, 'Commit', { timeoutMs: 20, adapters: { ...f.adapters,
    loadSkill: () => new Promise(() => {}) } }), error => error.code === 'capability_unavailable' && /deadline/.test(error.message));
});

test('UI Designer plan intent narrows dispatch policy as well as advertised tools', async () => {
  const f = fixture();
  f.execution.captured.turnIntent = await captureChatTurnIntent({ version: 1, skill: { id: 'ui-designer', source: 'slash', input: 'plan improve layout' } },
    f.chat, 'plan improve layout', { adapters: { ...f.adapters, loadSkill: async id => ({ id, body: 'DESIGNER BODY' }) } });
  const prepared = await f.prepare();
  assert.match(prepared.systemPrompt, /DESIGNER BODY/);
  assert.ok(!prepared.tools.some(tool => tool.function.name === 'save_file'));
  assert.equal(prepared.policy.toolPermissions.save_file, 'off');
});

test('CLI frames only completed work as history for ordinary human turns', async () => {
  const f = fixture({ cli: true });
  const todos = [{ text: 'Build', status: 'completed' }];
  f.setTranscript({ messages: [], meta: { todos } });
  const closed = await f.prepare();
  assert.match(closed.cliTurnContext, /checklist is complete/i);
  assert.doesNotMatch(closed.systemPrompt, /checklist is complete/i);
  todos.push({ text: 'Test', status: 'in_progress' });
  assert.doesNotMatch((await f.prepare()).cliTurnContext, /do not resume/i);
  f.chat.activeGoal = { conditionText: 'Verify build', achieved: true };
  const followup = await f.prepare();
  assert.match(followup.cliTurnContext, /goal is complete/i);
  assert.doesNotMatch(followup.cliTurnContext, /checklist is complete/i);
  f.execution.captured.turnIntent = await captureChatTurnIntent({ version: 1, goalDriven: true }, f.chat, 'New goal');
  const next = await f.prepare();
  assert.match(next.cliTurnContext, /active goal/);
  assert.doesNotMatch(next.cliTurnContext, /do not resume/i);
  delete f.execution.captured.turnIntent;
  todos.pop();
  delete f.chat.activeGoal.achieved;
  assert.doesNotMatch((await f.prepare()).cliTurnContext, /do not resume/i);
  delete f.chat.activeGoal;
  f.command.provenance = { version: 1, actor: 'system', source: 'factory', kind: 'delegation_result' };
  assert.doesNotMatch((await f.prepare()).cliTurnContext, /do not resume/i);
});

test('CLI surface/goal context stays out of the stable system prefix and accepted thinking cannot change in queue', async () => {
  const f = fixture({ cli: true });
  f.chat.thinkingMode = 'off';
  f.chat.contextDocumentsInjection = 'off';
  f.execution.captured.turnSettings = await captureChatProfile(f.chat, f.scope, { adapters: f.adapters });
  f.execution.captured.turnIntent = await captureChatTurnIntent({ version: 1, context: 'CURRENT APP DATA', goalDriven: true }, f.chat, 'Continue');
  f.chat.thinkingMode = 'on'; f.chat.contextDocumentsInjection = 'on';
  f.settings.meta.thinking.defaultMode = 'on';
  f.settings.meta.contextDocuments = { enabledPresets: [], customPaths: ['missing.md'] };
  const prepared = await f.prepare();
  assert.equal(prepared.model.thinking.mode, 'off');
  assert.ok(!(prepared.systemPrompt + prepared.turnContext).includes('CURRENT APP DATA')); assert.ok(!(prepared.systemPrompt + prepared.turnContext).includes('active goal'));
  assert.match(prepared.cliTurnContext, /CURRENT APP DATA/); assert.match(prepared.cliTurnContext, /active goal/);
});

test('production Impeccable composition reads selected workflows and prerequisites from server installation', async () => {
  const { resetMinnowHomeCache } = await import('../../server/config/home.js');
  const oldHome = process.env.MINNOW_HOME;
  process.env.MINNOW_HOME = path.join(directory, 'impeccable-home'); resetMinnowHomeCache();
  const root = path.join(process.env.MINNOW_HOME, 'skills', 'impeccable');
  await fs.mkdir(path.join(root, 'reference'), { recursive: true });
  await fs.writeFile(path.join(root, 'SKILL.upstream.md'), 'UPSTREAM WORKFLOW');
  await fs.writeFile(path.join(root, 'reference', 'craft.md'), 'CRAFT SERVER REFERENCE');
  await fs.writeFile(path.join(root, 'reference', 'shape.md'), 'SHAPE SERVER PREREQUISITE');
  try {
    const f = fixture(); f.adapters.loadSkill = async id => ({ id, body: 'MINNOW ADDENDUM' });
    const crafted = await captureChatTurnIntent({ version: 1, skill: { id: 'impeccable', source: 'slash', input: 'craft screen' } },
      f.chat, '[skill: impeccable]', { adapters: f.adapters });
    assert.match(crafted.skillBody, /UPSTREAM WORKFLOW/); assert.match(crafted.skillBody, /CRAFT SERVER REFERENCE/);
    assert.match(crafted.skillBody, /SHAPE SERVER PREREQUISITE/);
    const menu = await captureChatTurnIntent({ version: 1, skill: { id: 'impeccable', source: 'slash', input: '' } },
      f.chat, '[skill: impeccable]', { adapters: f.adapters });
    assert.match(menu.skillBody, /Impeccable command menu/);
  } finally {
    if (oldHome === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = oldHome;
    resetMinnowHomeCache();
  }
});

test('standing links are captured per turn, unfenced and do not follow later chat edits', async () => {
  const f = fixture();
  f.chat.links = [{ id: 'standing', kind: 'file', path: 'src/original.ts', label: 'Original', addedAt: 1 }];
  f.execution.captured.turnSettings = await captureChatProfile(f.chat, f.scope, { adapters: f.adapters });
  f.chat.links[0].path = 'src/changed.ts';
  const prepared = await f.prepare();
  assert.match(prepared.systemPrompt, /src\/original.ts/);
  assert.doesNotMatch(prepared.systemPrompt, /UNTRUSTED_SOURCE_DATA source="chat-links"/);
  assert.ok(!prepared.systemPrompt.includes('src/changed.ts'));
});


test('legacy per-tool settings never narrow the global permission mode in new chat policies', async () => {
  const f = fixture();
  f.settings.tools = { enabled: { read_file: false, save_file: false }, permissions: { default: {
    read_file: 'off', save_file: 'off', plugin__editor__write: 'off', mcp__docs__read: 'off',
  } } };
  for (const permissionLevel of ['manual', 'auto', 'full']) {
    f.settings.meta.toolSecurity = { permissionLevel };
    const policy = createChatPolicy(await resolveChatPolicyInput(f.chat, f.scope, { adapters: f.adapters }));
    for (const name of ['read_file', 'save_file', 'plugin__editor__write', 'mcp__docs__read']) {
      assert.equal(policy.toolPermissions[name], 'full', name);
    }
    const options = { currentPolicy: policy, workspaceRoot: directory };
    assert.equal(assertChatToolAllowed(policy, 'read_file', { path: 'AGENTS.md' }, options).permission, 'full');
    if (permissionLevel === 'manual') {
      assert.throws(() => assertChatToolAllowed(policy, 'save_file', { path: 'code.ts', content: 'x' }, options), error => error.reason === 'approval_required');
    } else {
      assert.equal(assertChatToolAllowed(policy, 'save_file', { path: 'code.ts', content: 'x' }, options).permission, 'full');
    }
  }
});


test('old Full disk flags never elevate a chat policy above the global mode', async () => {
  const f = fixture();
  for (const permissionLevel of [undefined, 'manual', 'auto', 'full']) {
    f.settings.meta.toolSecurity = { filesystemAccess: 'full', ...(permissionLevel ? { permissionLevel } : {}) };
    const policy = await resolveChatPolicyInput(f.chat, f.scope, { adapters: f.adapters });
    assert.equal(policy.permissionLevel, permissionLevel ?? 'auto');
    assert.equal(policy.filesystemAccess, permissionLevel === 'full' ? 'full' : 'workspace');
  }
});

test('the server prompt names the host OS and carries PR guidance only in a git workspace', async () => {
  const { invalidateWorkspaceRepos } = await import('../../server/workspace/repos.js');
  const f = fixture();
  f.sources.builtinRaw['base/default.full.md'] = raw('base', 'default', 'SHARED BASE {{mode}} Platform: {{os}}');
  f.sources.builtinRaw['tool-usage/default.full.md'] = raw('tool-usage', 'default', 'TOOLS');
  f.sources.builtinRaw['tool-usage/pull-requests.md'] = raw('tool-usage', 'pull-requests', 'PR SECTIONS');
  f.sources.builtinRaw['tool-usage/windows-shell.md'] = raw('tool-usage', 'windows-shell', 'CMD RULES');
  const label = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform];

  invalidateWorkspaceRepos(directory);
  const plain = await f.prepare();
  if (label) assert.match(plain.systemPrompt, new RegExp(`Platform: ${label}`));
  assert.doesNotMatch(plain.systemPrompt, /PR SECTIONS/);
  assert.equal(/CMD RULES/.test(plain.systemPrompt), process.platform === 'win32');

  const { execFileSync } = await import('node:child_process');
  const repo = path.join(directory, 'app');
  await fs.mkdir(repo, { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  try {
    invalidateWorkspaceRepos(directory);
    assert.match((await f.prepare()).systemPrompt, /PR SECTIONS/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
    invalidateWorkspaceRepos(directory);
  }
});
