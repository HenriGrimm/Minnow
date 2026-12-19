import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANTIGRAVITY_SIGNED_OUT_MESSAGE,
  antigravityEffortValue,
  antigravityModelChoice,
  antigravityPermissionAllowed,
  antigravityUnnamedMcpCall,
  createAntigravityUsageReader,
  openAntigravityAcp,
} from '../../server/generations/agent-cli/antigravity-acp.js';
import { listAgentCliModelsWithConfig, parseAntigravityModels } from '../../server/models/agent-cli-catalog.js';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { agentCliLoginUrl } from '../../server/models/agent-cli-login.js';
import { prepareAgentCliInvocation } from '../../server/generations/agent-cli/invocation.js';
import { antigravityManifestUrl } from '../../server/models/agent-cli-updates.js';
import { createAgentCliTranslator } from '../../server/generations/agent-cli/translate.js';

const FIXTURE = fileURLToPath(new URL('../fixtures/fake-antigravity-acp.mjs', import.meta.url));

async function withAgent(env, options, check) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-agy-acp-'));
  const diagnostics = [];
  let run;
  try {
    run = await openAntigravityAcp({ command: process.execPath, args: [FIXTURE], cwd: root,
      env: { ...process.env, AGY_FIXTURE_DIR: root, ...env }, selectedModel: options.model ?? '', selectedEffort: options.effort, mcpServers: [] },
    { tools: [{ name: 'read_file' }], saved: options.saved, onNativeData: chunk => diagnostics.push(chunk.toString()) });
    const rows = [];
    let finish;
    const terminal = new Promise(resolve => { finish = resolve; });
    let pending = '';
    run.child.stdout.on('data', chunk => {
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const row = JSON.parse(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        rows.push(row);
        if (row.type === 'result' || row.type === 'error') finish(row);
      }
    });
    const calls = async () => (await fs.readFile(path.join(root, 'calls.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    await check({ run, root, rows, terminal, diagnostics, calls });
  } finally { await run?.stop(); await fs.rm(root, { recursive: true, force: true }); }
}

const text = rows => rows.filter(row => row.type === 'assistant').map(row => row.message.content[0].text).join('');

test('Antigravity selects the slug\'s model and effort and keeps native tools asking', { timeout: 10_000 }, async () => {
  await withAgent({}, { model: 'gemini-4-neon-xhigh' }, async ({ run, rows, terminal, calls }) => {
    assert.equal(run.method, 'new');
    await run.send('Hello');
    assert.equal((await terminal).type, 'result');
    assert.equal(text(rows), 'Reply with gemini-4-neon/Extra.');
    assert.ok(rows.some(row => row.type === 'thinking' && row.text === 'Thinking.'));
    const log = await calls();
    assert.deepEqual(log.find(row => row.method === 'session/set_mode').params, { sessionId: 'agy-session', modeId: 'default' });
    assert.deepEqual(log.filter(row => row.method === 'session/set_config_option').map(row => [row.params.configId, row.params.value]),
      [['model', 'gemini-4-neon'], ['thought_level', 'Extra']]);
  });
});

test('Antigravity "auto" keeps the account\'s own model', { timeout: 10_000 }, async () => {
  await withAgent({ AGY_START_MODE: 'default' }, { model: 'auto' }, async ({ run, rows, terminal, calls }) => {
    await run.send('Hello');
    await terminal;
    assert.equal(text(rows), 'Reply with gemini-4-hydrogen/Medium.');
    const log = await calls();
    assert.equal(log.some(row => ['session/set_config_option', 'session/set_mode'].includes(row.method)), false);
  });
});

test('Antigravity refuses a model the account does not offer before any prompt', { timeout: 10_000 }, async () => {
  await assert.rejects(withAgent({}, { model: 'gemini-9-unknown' }, async () => {}), /does not offer the model "gemini-9-unknown"/);
});

test('Antigravity without a login reports a sign-in error', { timeout: 10_000 }, async () => {
  await assert.rejects(withAgent({ AGY_SIGNED_OUT: '1' }, {}, async () => {}), error => {
    assert.equal(error.message, ANTIGRAVITY_SIGNED_OUT_MESSAGE);
    return true;
  });
});

test('Antigravity cancels a native command, never approves it, and continues', { timeout: 10_000 }, async () => {
  await withAgent({}, {}, async ({ run, root, rows, terminal, diagnostics, calls }) => {
    await run.send('NATIVE please');
    assert.equal((await terminal).type, 'result');
    assert.match(diagnostics.join(''), /Antigravity rejected unexposed native tool "touch forbidden"/);
    assert.equal(await fs.access(path.join(root, 'forbidden')).then(() => true, () => false), false);
    const log = await calls();
    assert.equal(log.filter(row => row.method === 'session/prompt').length, 2);
    assert.deepEqual(log.find(row => row.method === 'response' && row.id === 99).result, { outcome: { outcome: 'cancelled' } });
    assert.match(text(rows), /^Reply with/);
  });
});

test('Antigravity approves a call to an exposed Minnow MCP tool', { timeout: 10_000 }, async () => {
  await withAgent({}, {}, async ({ run, rows, terminal }) => {
    await run.send('TOOL');
    assert.equal((await terminal).type, 'result');
    assert.equal(text(rows), 'Tool selected.');
  });
});

test('Antigravity resumes a chat with tool calls, and rebuilds one whose history changed', { timeout: 20_000 }, async () => {
  let saved;
  await withAgent({}, {}, async ({ run, terminal }) => {
    await run.send('TOOL');
    assert.equal((await terminal).type, 'result');
    saved = { nativeId: run.nativeId, nativeDigest: run.digest() };
  });
  await withAgent({}, { saved }, async ({ run }) => {
    assert.equal(run.method, 'resumed');
    assert.equal(run.digest(), saved.nativeDigest);
  });
  await withAgent({ AGY_CHANGED_HISTORY: '1' }, { saved }, async ({ run }) => assert.equal(run.method, 'rebuilt'));
});

test('Antigravity MCP identity needs the minnow server and an exposed tool', () => {
  const names = new Set(['read_file']);
  const allowed = toolCall => antigravityPermissionAllowed({ toolCall }, names);
  // Both shapes recorded from agy 1.6.1.
  assert.equal(allowed({ name: 'mcp_minnow_read_file', title: 'Run mcp_minnow_read_file', rawInput: { path: 'a', toolSummary: 'Read a' } }), true);
  assert.equal(allowed({ name: 'call_mcp_tool', title: 'MCP Tool read_file',
    rawInput: { ServerName: 'minnow', ToolName: 'read_file', Arguments: { path: 'a' } } }), true);
  assert.equal(allowed({ name: 'call_mcp_tool', rawInput: { ServerName: 'other', ToolName: 'read_file' } }), false);
  assert.equal(allowed({ name: 'call_mcp_tool', rawInput: { ServerName: 'minnow', ToolName: 'shell' } }), false);
  assert.equal(allowed({ name: 'call_mcp_tool', rawInput: { ToolName: 'read_file' } }), false);
  assert.equal(allowed({ name: 'mcp_other_read_file' }), false);
  assert.equal(allowed({ name: 'mcp_minnow_shell' }), false);
  assert.equal(allowed({ name: 'read_file' }), false);
  // A native tool cannot borrow the identity through text the model controls.
  assert.equal(allowed({ title: 'mcp_minnow_read_file' }), false);
  assert.equal(allowed({ name: 'run_command', title: 'mcp_minnow_read_file', rawInput: { ServerName: 'minnow', ToolName: 'read_file' } }), false);
  assert.equal(antigravityUnnamedMcpCall({ sessionUpdate: 'tool_call', toolCallId: 'x', rawInput: {} }), true);
  assert.equal(antigravityUnnamedMcpCall({ sessionUpdate: 'tool_call', title: 'run_command' }), false);
  assert.equal(antigravityUnnamedMcpCall({ sessionUpdate: 'tool_call_update', rawInput: {} }), false);
});

test('Antigravity model choice prefers an exact value, then slug minus effort', () => {
  const result = { configOptions: [
    { id: 'model', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { group: 'x', options: [{ value: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] }] },
    { id: 'thought_level', options: [{ value: 'None' }, { value: 'High' }, { value: 'Extra', name: 'Extra' }, { value: 'Max' }] },
  ] };
  assert.equal(antigravityModelChoice('auto', result), null);
  assert.equal(antigravityModelChoice('', result), null);
  assert.deepEqual(antigravityModelChoice('claude-opus-5-5', result), { via: 'config', value: 'claude-opus-5-5', effort: null });
  assert.deepEqual(antigravityModelChoice('gemini-4-neon-high', result), { via: 'config', value: 'gemini-4-neon', effort: 'high' });
  assert.deepEqual(antigravityModelChoice('Gemini 4 Neon', result), { via: 'config', value: 'gemini-4-neon', effort: null });
  assert.equal(antigravityModelChoice('gemini-9', result).value, null);
  assert.deepEqual(antigravityModelChoice('m-low', { models: { availableModels: [{ modelId: 'm' }] } }), { via: 'models', value: 'm', effort: 'low' });
  assert.equal(antigravityEffortValue('xhigh', result), 'Extra');
  assert.equal(antigravityEffortValue('none', result), 'None');
  assert.equal(antigravityEffortValue('max', result), 'Max');
  // Not offered: the nearest level below, else the nearest above.
  assert.equal(antigravityEffortValue('medium', result), 'None');
  assert.equal(antigravityEffortValue('low', { configOptions: [{ id: 'thought_level', options: [{ value: 'high' }, { value: 'max' }] }] }), 'high');
  assert.equal(antigravityEffortValue('low', {}), null);
});

test('agy models output folds effort rows into one model; signed-out output keeps the static row', async () => {
  // Recorded from agy 1.6.1: tab-separated, the account's default effort first.
  const text = [
    'gemini-helium-high\tGemini Helium (High)', 'gemini-helium-xhigh\tGemini Helium (XHigh)',
    'gemini-helium-medium\tGemini Helium (Medium)', 'gemini-helium-low\tGemini Helium (Low)',
    'claude-opus-5-5-max\tClaude Opus 5.5 (Max)', 'gemini-4-carbon\tGemini 4 Carbon', '',
  ].join('\n');
  const helium = { id: 'gemini-helium', display_name: 'Gemini Helium', max_context_length: 1_048_576,
    reasoning: { allowed_options: ['low', 'medium', 'high', 'xhigh'], default: 'high' } };
  assert.deepEqual(parseAntigravityModels(text), [helium,
    { id: 'claude-opus-5-5-max', display_name: 'Claude Opus 5.5 (Max)', max_context_length: 200_000, reasoning: 'none' },
    { id: 'gemini-4-carbon', display_name: 'Gemini 4 Carbon', max_context_length: 200_000, reasoning: 'none' },
  ]);
  assert.deepEqual(parseAntigravityModels('Fetching available models...\nError: Please sign in to view available models.'), []);
  const rows = await listAgentCliModelsWithConfig('antigravity-cli', { listModelsText: text });
  assert.deepEqual(rows.map(row => row.id), ['auto', 'gemini-helium', 'claude-opus-5-5-max', 'gemini-4-carbon']);
  assert.ok(rows.every(row => row.owned_by === 'google' && row.catalogVision === true));
  assert.equal(rows[0].max_context_length, 200_000);
  assert.deepEqual(rows[1].reasoning, helium.reasoning);
  assert.deepEqual(rows[2].reasoning.allowed_options, []);
  const offline = await listAgentCliModelsWithConfig('antigravity-cli', { listModelsText: 'Error: Please sign in' });
  assert.deepEqual(offline.map(row => row.id), ['auto']);
});

test('a signed-out agy keeps the last model list, so chats reach its sign-in error', { timeout: 20_000 }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-agy-catalog-'));
  const previous = process.env.MINNOW_HOME;
  process.env.MINNOW_HOME = home;
  resetMinnowHomeCache();
  try {
    // `node models` fails and lists nothing, like `agy models` without a login.
    const list = () => listAgentCliModelsWithConfig('antigravity-cli', { binPath: process.execPath, refresh: true });
    assert.deepEqual((await list()).map(row => row.id), ['auto']);
    await fs.mkdir(path.join(home, 'models-runtime'), { recursive: true });
    await fs.writeFile(path.join(home, 'models-runtime', 'antigravity-catalog-v1.json'),
      JSON.stringify({ identity: 'antigravity', models: parseAntigravityModels('gemini-helium-high\tGemini Helium (High)\ngemini-helium-low\tGemini Helium (Low)') }));
    assert.deepEqual((await list()).map(row => row.id), ['auto', 'gemini-helium']);
  } finally {
    if (previous === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = previous;
    resetMinnowHomeCache();
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('Antigravity applies the chat\'s thinking level over the one in a slug', { timeout: 10_000 }, async () => {
  for (const [model, effort, expected] of [['gemini-4-neon', 'xhigh', 'gemini-4-neon/Extra'], ['gemini-4-neon-high', 'low', 'gemini-4-neon/Low'], ['auto', 'high', 'gemini-4-hydrogen/High']]) {
    await withAgent({}, { model, effort }, async ({ run, rows, terminal }) => {
      await run.send('Hello');
      await terminal;
      assert.equal(text(rows), `Reply with ${expected}.`);
    });
  }
});

test('Antigravity sends images as ACP blocks and reports each request\'s tokens', { timeout: 10_000 }, async () => {
  await withAgent({}, {}, async ({ run, rows, terminal, calls }) => {
    await run.send([{ type: 'text', text: 'USAGE' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]);
    await terminal;
    assert.deepEqual((await calls()).find(row => row.method === 'session/prompt').params.prompt,
      [{ type: 'text', text: 'USAGE' }, { type: 'image', mimeType: 'image/png', data: 'AAAA' }]);
    const translator = createAgentCliTranslator('antigravity', () => {});
    for (const row of rows) translator.consume(row);
    const { usage } = translator.snapshot();
    assert.equal(usage.prompt_tokens, 210);
    assert.equal(usage.completion_tokens, 50);
    assert.equal(usage.prompt_tokens_details.cached_tokens, 100);
    assert.equal(usage.completion_tokens_details.reasoning_tokens, 9);
    assert.equal(usage.last_request_usage.prompt_tokens, 110);
    assert.equal(usage.last_request_usage.completion_tokens, 30);
  });
  const reader = createAntigravityUsageReader();
  assert.equal(reader.read({ used: 0 }), null);
});

test('Antigravity sign-in accepts only Google OAuth pages', () => {
  const url = 'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=x&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback';
  assert.equal(agentCliLoginUrl('antigravity', url), url);
  assert.equal(agentCliLoginUrl('antigravity', 'https://accounts.google.com/signin/elsewhere'), null);
  assert.equal(agentCliLoginUrl('antigravity', 'https://example.com/o/oauth2/auth'), null);
});

test('Antigravity runs as an ACP server with Minnow\'s bridge and no prompt on argv', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-agy-inv-'));
  try {
    const invocation = await prepareAgentCliInvocation({ kind: 'antigravity', profile: { binPath: process.execPath },
      body: { model: 'gemini-4-neon-high' }, tempDir: root, prompt: 'SECRET PROMPT', systemPrompt: 'system',
      bridgeConfig: { command: process.execPath, args: ['bridge.mjs'], env: { MINNOW_CLI_BRIDGE_TOKEN: 'token' } } });
    assert.equal(invocation.transport, 'acp');
    const home = path.join(root, 'antigravity-home');
    assert.deepEqual(invocation.args, ['acp', '--disable-telemetry', '--agent', 'minnow', '--gemini-dir', home]);
    // agy's own agent writes files in its folder without asking: ours has no native tools.
    const agent = await fs.readFile(path.join(root, '.agents', 'agents', 'minnow.md'), 'utf8');
    assert.match(agent, /^excludeDefaultComponents: true$/m);
    assert.match(agent, /^tools: \[\]$/m);
    const settings = JSON.parse(await fs.readFile(path.join(home, 'antigravity-cli', 'settings.json'), 'utf8'));
    for (const rule of ['read_file(*)', 'write_file(*)', 'command(*)']) assert.ok(settings.permissions.deny.includes(rule));
    assert.ok((await fs.stat(path.join(home, 'antigravity-cli', 'mcp'))).isFile());
    assert.equal(invocation.env.AGY_CLI_DISABLE_AUTO_UPDATE, '1');
    assert.equal(invocation.stdin, '');
    assert.equal(invocation.selectedModel, 'gemini-4-neon-high');
    assert.deepEqual(invocation.mcpServers, [{ name: 'minnow', command: process.execPath, args: ['bridge.mjs'],
      env: [{ name: 'MINNOW_CLI_BRIDGE_TOKEN', value: 'token' }] }]);
    assert.equal(invocation.keepStdinOpen, true);
    assert.equal('CURSOR_API_KEY' in invocation.env, false);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('Antigravity update feed is the installer\'s own manifest', () => {
  assert.match(antigravityManifestUrl('darwin', 'arm64'), /\/manifests\/darwin_arm64\.json$/);
  assert.match(antigravityManifestUrl('win32', 'x64'), /\/manifests\/windows_amd64\.json$/);
  assert.equal(antigravityManifestUrl('aix', 'x64'), null);
});

test('ACP rows from Antigravity translate like Cursor\'s', () => {
  const deltas = [];
  const translator = createAgentCliTranslator('antigravity', delta => deltas.push(delta));
  translator.consume({ type: 'thinking', text: 'Plan.' });
  translator.consume({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } });
  translator.consume({ type: 'result', subtype: 'success' });
  assert.equal(deltas.filter(delta => delta.content).map(delta => delta.content).join(''), 'Done.');
  assert.equal(deltas.filter(delta => delta.reasoning).map(delta => delta.reasoning).join(''), 'Plan.');
  assert.equal(translator.snapshot().terminal.ok, true);
});
