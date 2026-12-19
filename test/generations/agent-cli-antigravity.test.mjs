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
  openAntigravityAcp,
} from '../../server/generations/agent-cli/antigravity-acp.js';
import { listAgentCliModelsWithConfig, parseAntigravityModels } from '../../server/models/agent-cli-catalog.js';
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
      env: { ...process.env, AGY_FIXTURE_DIR: root, ...env }, selectedModel: options.model ?? '', mcpServers: [] },
    { tools: [{ name: 'read_file' }], onNativeData: chunk => diagnostics.push(chunk.toString()) });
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
    assert.match(diagnostics.join(''), /Antigravity rejected unexposed native tool "run_command"/);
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

test('Antigravity MCP identity needs the minnow server and an exposed tool', () => {
  const names = new Set(['read_file']);
  const allowed = toolCall => antigravityPermissionAllowed({ toolCall }, names);
  assert.equal(allowed({ title: 'mcp_minnow_read_file' }), true);
  assert.equal(allowed({ title: 'minnow: read_file' }), true);
  assert.equal(allowed({ title: 'mcp__minnow__read_file' }), true);
  assert.equal(allowed({ title: 'read_file' }), false);
  assert.equal(allowed({ title: 'mcp_other_read_file' }), false);
  assert.equal(allowed({ title: 'mcp_minnow_shell' }), false);
  assert.equal(allowed({ title: 'Edit', rawInput: { serverName: 'minnow', toolName: 'read_file' } }), true);
  assert.equal(allowed({ title: 'mcp_minnow_read_file', rawInput: { serverName: 'other', toolName: 'read_file' } }), false);
  assert.equal(allowed({ rawInput: { serverName: 'minnow' } }), false);
  assert.equal(allowed({ rawInput: { toolName: 'read_file' } }), false);
  assert.equal(allowed({ _meta: { antigravity: { serverName: 'minnow', toolName: 'read_file' } } }), true);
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
  assert.equal(antigravityEffortValue('low', result), null);
});

test('agy models output becomes catalog rows; signed-out output keeps the static row', async () => {
  const text = [
    'Fetching available models...',
    'Available models:',
    '  gemini-4-neon-medium - Gemini 4 Neon (Medium)',
    '  gemini-4-hydrogen-high - Gemini 4 Hydrogen (High) (default)',
    '  claude-opus-5-5-max - Claude Opus 5.5 (Max)',
    '',
  ].join('\n');
  assert.deepEqual(parseAntigravityModels(text), [
    { id: 'gemini-4-neon-medium', display_name: 'Gemini 4 Neon (Medium)', max_context_length: 512_000, reasoning: 'none' },
    { id: 'gemini-4-hydrogen-high', display_name: 'Gemini 4 Hydrogen (High)', max_context_length: 200_000, reasoning: 'none' },
    { id: 'claude-opus-5-5-max', display_name: 'Claude Opus 5.5 (Max)', max_context_length: 200_000, reasoning: 'none' },
  ]);
  assert.deepEqual(parseAntigravityModels('Fetching available models...\nError: Please sign in to view available models.'), []);
  const rows = await listAgentCliModelsWithConfig('antigravity-cli', { listModelsText: text });
  assert.deepEqual(rows.map(row => row.id), ['auto', 'gemini-4-neon-medium', 'gemini-4-hydrogen-high', 'claude-opus-5-5-max']);
  assert.ok(rows.every(row => row.owned_by === 'google' && row.catalogVision === false && row.reasoning.allowed_options.length === 0));
  const offline = await listAgentCliModelsWithConfig('antigravity-cli', { listModelsText: 'Error: Please sign in' });
  assert.deepEqual(offline.map(row => row.id), ['auto']);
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
    assert.deepEqual(invocation.args, ['acp', '--disable-telemetry']);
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
