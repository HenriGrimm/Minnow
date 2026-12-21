import assert from 'node:assert/strict';
import { test, before, after, afterEach } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { createGenerationState, cancel } from '../../server/generations/store.js';
import { pumpAgentCliSession, __setAgentCliSessionMocksForTests, __resetAgentCliSessionMocksForTests } from '../../server/generations/agent-cli/session.js';
import { disposeCliSessions } from '../../server/generations/agent-cli/lifecycle.js';
import { getAgentCliOutput } from '../../server/generations/agent-cli/output.js';
import { cliCacheDir, readCliCheckpoint, writeCliCheckpoint } from '../../server/generations/agent-cli/checkpoints.js';
import { pruneSupersededToolImages, toolImageFollowUpFromAttachments } from '../../server/runner/tool-image-follow-up.js';
let root, processes = 0, invocations = [], kind = 'claude';
const states = [], previous = { home: process.env.MINNOW_HOME, claude: process.env.CLAUDE_CONFIG_DIR };
before(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-cli-persistent-')); process.env.MINNOW_HOME = root; process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude-config'); resetMinnowHomeCache(); });
afterEach(async () => { await __resetAgentCliSessionMocksForTests(); for (const state of states) clearTimeout(state.evictTimer); states.length = 0; });
after(async () => { for (const [key, value] of [['MINNOW_HOME', previous.home], ['CLAUDE_CONFIG_DIR', previous.claude]]) {
  if (value == null) delete process.env[key]; else process.env[key] = value;
} resetMinnowHomeCache(); await fs.rm(root, { recursive: true, force: true }); });
function setup(nextKind = 'claude', extraEnv = {}) {
  kind = nextKind; processes = 0; invocations = [];
  __setAgentCliSessionMocksForTests({ prepareInvocation: async input => {
    processes++; invocations.push(input);
    const fixture = fileURLToPath(new URL(`../fixtures/fake-${kind === 'claude' ? 'claude-session' : 'cursor-acp'}.mjs`, import.meta.url));
    return { command: process.execPath, args: kind === 'claude' ? [fixture, input.resumeId || input.sessionId, input.resumeId ? 'resume' : 'new'] : [fixture],
      cwd: input.tempDir, keepStdinOpen: true, transport: kind === 'cursor' ? 'acp' : 'stream-json',
      selectedModel: kind === 'cursor' ? 'fixture' : undefined,
      stdin: `${JSON.stringify({ type: 'user', message: { role: 'user', content: input.prompt } })}\n`,
      env: { ...process.env, ...input.bridgeConfig.env, CURSOR_DATA_DIR: path.join(path.dirname(input.tempDir), 'cursor-data'), ...extraEnv } };
  } });
}

test('interactive send failure survives a clean process exit during cleanup and reaches the CLI view', async () => {
  kind = 'claude';
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.exitCode = null;
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  __setAgentCliSessionMocksForTests({
    prepareInvocation: async input => ({ transport: 'claude-interactive', stdin: JSON.stringify({ message: { content: input.prompt } }), env: {} }),
    openInteractive: async () => ({ child, done,
      send: async () => { throw new Error('Native startup needs setup.'); },
      stop: async () => { child.exitCode = 0; finish({ code: 0, stderr: '' }); },
    }),
  });
  const result = await generate('interactive-startup-failure', [{ role: 'user', content: 'Hello.' }], { settings: { interactive: true } });
  assert.equal(result.outcome.outcome, 'fatal');
  assert.equal(result.state.errorMessage, 'Native startup needs setup.');
  assert.match(getAgentCliOutput('interactive-startup-failure').output, /Native startup needs setup/);
  assert.equal(getAgentCliOutput('interactive-startup-failure').status, 'exited');
});

test('interactive handoffs retain concurrent tool calls while later native commit checks are pending', async () => {
  kind = 'claude';
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  let finish, secondStarted;
  const done = new Promise(resolve => { finish = resolve; });
  const second = new Promise(resolve => { secondStarted = resolve; });
  __setAgentCliSessionMocksForTests({
    prepareInvocation: async input => ({ transport: 'claude-interactive', keepStdinOpen: true,
      stdin: JSON.stringify({ message: { content: input.prompt } }), env: input.bridgeConfig.env }),
    openInteractive: async invocation => ({ child, done,
      async send() {
        child.stdout.write(`${JSON.stringify({ type: 'interactive_reasoning', text: 'Compare both calls.' })}\n`);
        const post = value => fetch(invocation.env.MINNOW_CLI_BRIDGE_URL, { method: 'POST',
          headers: { authorization: `Bearer ${invocation.env.MINNOW_CLI_BRIDGE_TOKEN}` },
          body: JSON.stringify({ name: 'ping', arguments: { value } }) }).catch(() => {});
        void post(1);
        await new Promise(resolve => setTimeout(resolve, 30));
        void post(2);
      },
      async beforeHandoff(call) {
        assert.ok(Buffer.concat(states.at(-1).chunks).toString().includes(call.id), 'tool progress is visible before waiting for native commit');
        if (JSON.parse(call.function.arguments).value === 1) await second;
        else { secondStarted(); await new Promise(resolve => setTimeout(resolve, 450)); }
        return null;
      },
      stop: async () => { child.exitCode = 0; finish({ code: 0, stderr: '' }); },
    }),
  });
  const result = await generate('concurrent-interactive-handoff', [{ role: 'user', content: 'Two calls.' }], {
    settings: { interactive: true }, tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object' } } }],
  });
  assert.equal(result.state.status, 'complete', result.state.errorMessage);
  const calls = result.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []);
  const reasoning = result.rows.map(row => row.choices?.[0]?.delta).filter(delta => delta?.reasoning);
  assert.equal(reasoning.map(delta => delta.reasoning).join(''), 'Compare both calls.');
  assert.ok(reasoning.every(delta => delta.reasoning_format === undefined));
  assert.deepEqual(calls.map(call => JSON.parse(call.function.arguments).value).sort(), [1, 2]);
  assert.equal((await readCliCheckpoint('fixture-claude-durable', 'concurrent-interactive-handoff')).clean, false);
});

test('interactive Claude verifies a native batch once while publishing every member', async () => {
  kind = 'claude';
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  let finish, checks = 0;
  const done = new Promise(resolve => { finish = resolve; });
  __setAgentCliSessionMocksForTests({
    prepareInvocation: async input => ({ transport: 'claude-interactive', keepStdinOpen: true,
      stdin: JSON.stringify({ message: { content: input.prompt } }), env: input.bridgeConfig.env }),
    openInteractive: async invocation => ({ child, done,
      async send() {
        void fetch(invocation.env.MINNOW_CLI_BRIDGE_URL, { method: 'POST',
          headers: { authorization: `Bearer ${invocation.env.MINNOW_CLI_BRIDGE_TOKEN}` },
          body: JSON.stringify({ name: 'mn_read_batch', arguments: { calls: [
            { name: 'read_file', arguments: { path: 'a' } }, { name: 'read_file', arguments: { path: 'b' } },
          ] } }) }).catch(() => {});
      },
      async beforeHandoff(call) {
        checks++;
        assert.equal(call.function.name, 'mn_read_batch');
        assert.equal(JSON.parse(call.function.arguments).calls.length, 2);
        await new Promise(resolve => setTimeout(resolve, 100));
        return null;
      },
      stop: async () => { child.exitCode = 0; finish({ code: 0, stderr: '' }); },
    }),
  });
  const first = await generate('interactive-batch', [{ role: 'user', content: 'Read both.' }], {
    settings: { interactive: true }, tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
  });
  assert.equal(first.state.status, 'complete', first.state.errorMessage);
  assert.equal(checks, 1);
  assert.equal(first.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []).length, 2);
});

test('interactive Claude retains late native calls and delivers three screenshots in one turn', async () => {
  kind = 'claude';
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  let finish, post, opened = 0;
  const done = new Promise(resolve => { finish = resolve; });
  const replies = [];
  __setAgentCliSessionMocksForTests({
    prepareInvocation: async input => ({ transport: 'claude-interactive', keepStdinOpen: true,
      stdin: JSON.stringify({ message: { content: input.prompt } }), env: input.bridgeConfig.env }),
    openInteractive: async invocation => {
      opened++;
      post = value => fetch(invocation.env.MINNOW_CLI_BRIDGE_URL, { method: 'POST',
        headers: { authorization: `Bearer ${invocation.env.MINNOW_CLI_BRIDGE_TOKEN}` },
        body: JSON.stringify({ name: 'ping', arguments: { value } }) })
        .then(response => response.json()).then(result => {
          replies.push(result.content);
          if (replies.length === 3) child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success' })}\n`);
        }).catch(() => {});
      return { child, done, send: async () => { void post(1); }, beforeHandoff: async () => null,
        stop: async () => { child.exitCode = 0; finish({ code: 0, stderr: '' }); } };
    },
  });
  const messages = [{ role: 'user', content: 'Three calls from one native response.' }];
  const options = { settings: { interactive: true }, tools: [{ type: 'function', function: {
    name: 'ping', parameters: { type: 'object', properties: { value: { type: 'number' } } },
  } }] };
  const first = await generate('between-generations', messages, options);
  assert.equal(first.state.status, 'complete', first.state.errorMessage);
  // Native Claude can dispatch another block after the first handoff has
  // finished, while Minnow is still executing tools with no active generation.
  const late = [post(2)];
  const shots = ['desktop', 'mobile', 'check'].map(view => Buffer.from(view).toString('base64'));
  await new Promise(resolve => setTimeout(resolve, 50));
  for (const [result, value] of [[first, 1], [null, 2], [null, 3]]) {
    const current = result ?? await generate('between-generations', messages, options);
    assert.equal(current.state.status, 'complete', current.state.errorMessage);
    const calls = current.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []).map(({ index, ...call }) => call);
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0].function.arguments).value, value);
    messages.push({ role: 'assistant', content: current.text, tool_calls: calls },
      { role: 'tool', tool_call_id: calls[0].id, content: `result-${value}` },
      toolImageFollowUpFromAttachments([{ type: 'image', dataUrl: `data:image/png;base64,${shots[value - 1]}` }], calls[0].id));
    if (value === 2) late.push(post(3));
  }
  const pruned = pruneSupersededToolImages(messages);
  assert.equal(pruned.droppedImages, 1);
  const final = await generate('between-generations', pruned.messages, options);
  assert.equal(final.state.status, 'complete', final.state.errorMessage);
  assert.equal(opened, 1);
  await Promise.all(late);
  assert.deepEqual(replies.map(parts => parts[0].text), ['result-1', 'result-2', 'result-3']);
  assert.deepEqual(replies.map(parts => parts[1].data), shots);
});

test('Claude heartbeats cannot hide an announced MCP call that never reaches the bridge', async () => {
  kind = 'claude';
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  __setAgentCliSessionMocksForTests({
    prepareInvocation: async () => ({ transport: 'claude-interactive', keepStdinOpen: true, stdin: '{}', env: {} }),
    openInteractive: async () => ({ child, done,
      async send() {
        const emit = event => child.stdout.write(`${JSON.stringify(event)}\n`);
        emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'missing-dispatch' } } });
        emit({ type: 'assistant', message: { id: 'missing-dispatch', content: [
          { type: 'tool_use', id: 'native-save', name: 'mcp__minnow__save_file', input: { path: 'runtime.ts', content: 'generated' } },
        ] } });
        // Long native inference is allowed; dispatch is only expected after
        // message_stop. Progress for an older call must not fail this round.
        emit({ type: 'tool_progress', tool_use_id: 'native-save', tool_name: 'mcp__minnow__save_file', elapsed_time_seconds: 90 });
        emit({ type: 'stream_event', event: { type: 'message_stop' } });
        emit({ type: 'tool_progress', tool_use_id: 'old-call', tool_name: 'mcp__minnow__save_file', elapsed_time_seconds: 90 });
        emit({ type: 'tool_progress', tool_use_id: 'native-save-heartbeat', parent_tool_use_id: 'native-save',
          tool_name: 'mcp__minnow__save_file', elapsed_time_seconds: 30, heartbeat: true });
      },
      stop: async () => { child.exitCode = 0; finish({ code: 0, stderr: '' }); },
    }),
  });
  const result = await generate('missing-mcp-dispatch', [{ role: 'user', content: 'Write runtime.ts.' }], { settings: { interactive: true } });
  assert.equal(result.state.status, 'error');
  assert.match(result.state.errorMessage, /Claude MCP dispatch stalled.*save_file.*30 seconds.*No tool execution started/);
});

test('a natively ended Claude conversation never silently rebuilds into a new session', async () => {
  setup('claude');
  const providerId = 'fixture-claude-durable', chatId = 'native-ended';
  await writeCliCheckpoint(cliCacheDir(providerId, chatId), { providerId, chatId, clean: false, nativeEnded: true });
  const result = await generate(chatId, [{ role: 'user', content: 'Continue.' }]);
  assert.equal(result.state.status, 'error');
  assert.match(result.state.errorMessage, /ended this conversation/);
  assert.equal(processes, 0);
  assert.equal((await readCliCheckpoint(providerId, chatId)).nativeEnded, true);
});
async function generate(chatId, messages, options = {}) {
  const providerId = `fixture-${kind}-durable`;
  const state = createGenerationState({ providerId, chatId, fallbackRole: 'default', body: {
    model: 'fixture', stream: true, messages, tools: options.tools ?? [], minnow_cli_turn_context: options.context } }); states.push(state);
  const run = pumpAgentCliSession({ state, runtime: { profile: { agentCli: { kind, maxConcurrent: 1, ...options.settings } }, secrets: options.secrets ?? {} },
    candidate: { providerId, modelId: 'fixture' }, index: 0, idleMs: 2000, maxMs: 5000, canFailover: options.canFailover ?? false });
  if (options.abort) setTimeout(() => cancel(state), 100);
  const outcome = await run;
  const rows = Buffer.concat(state.chunks).toString().split('\n\n').filter(row => row.startsWith('data: {')).map(row => JSON.parse(row.slice(6)));
  const text = rows.map(row => row.choices?.[0]?.delta?.content ?? '').join('');
  return { state, outcome, rows, text };
}
for (const provider of ['claude', 'cursor']) test(`${provider} sends incremental follow-ups, persists clean checkpoints and resumes after shutdown`, async () => {
  setup(provider);
  const chat = `${provider}-warm`, messages = [{ role: 'system', content: 'Stable rules.' }, { role: 'user', content: 'Start.' }];
  const first = await generate(chat, messages, { context: 'Current file: one.ts' });
  assert.equal(first.state.status, 'complete', first.state.errorMessage); assert.equal(first.text, 'Reply 1.');
  messages.push({ role: 'assistant', content: first.text }, { role: 'user', content: 'Next.' });
  const second = await generate(chat, messages, { context: 'Current file: two.ts' });
  assert.equal(second.state.status, 'complete', second.state.errorMessage); assert.equal(second.text, 'Reply 2.');
  assert.equal(processes, 1); assert.equal(getAgentCliOutput(chat).session.sessionState, 'idle');
  if (provider === 'claude') {
    assert.equal(second.rows.at(-1).usage.prompt_tokens, 11); assert.equal(second.rows.at(-1).usage.completion_tokens, 3);
    assert.ok(Math.abs(second.rows.at(-1).minnow_cli.cost_usd - .01) < .000001);
    assert.ok(second.rows.at(-1).minnow_cli.timings.claude_snapshot_ms >= 0);
  }
  assert.equal((await readCliCheckpoint(`fixture-${kind}-durable`, chat)).clean, true);
  await disposeCliSessions();
  messages.push({ role: 'assistant', content: second.text }, { role: 'user', content: 'After restart.' });
  const third = await generate(chat, messages);
  assert.equal(third.state.status, 'complete', third.state.errorMessage); assert.equal(third.text, 'Reply 3.'); assert.equal(processes, 2);
  assert.equal(third.rows.at(-1).minnow_cli.continuation, 'resumed');
  assert.equal(invocations.at(-1).prompt.includes('Stable rules.'), false, 'resume must not replay the original transcript');
});
test('Claude can persistently select stream-json instead of the interactive terminal', async () => {
  setup('claude');
  const messages = [{ role: 'user', content: 'Start.' }];
  const first = await generate('explicit-stream-json', messages, { settings: { interactive: false } });
  assert.equal(first.state.status, 'complete', first.state.errorMessage);
  assert.equal(invocations[0].interactive, false);
  messages.push({ role: 'assistant', content: first.text }, { role: 'user', content: 'Continue.' });
  const next = await generate('explicit-stream-json', messages, { settings: { interactive: false } });
  assert.equal(next.state.status, 'complete', next.state.errorMessage);
  assert.equal(processes, 1);
  assert.equal(next.rows.at(-1).minnow_cli.transport, 'stream-json');
});

test('Claude waits for the complete streamed response before handing off an early tool call', async () => {
  setup('claude', { FAKE_CLAUDE_STREAM_AFTER_TOOL: '1' });
  const chat = 'streaming-handoff', messages = [{ role: 'user', content: 'TOOL' }];
  const options = { tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }] };
  const first = await generate(chat, messages, options);
  assert.equal(first.state.status, 'complete', first.state.errorMessage);
  assert.equal(first.text, 'Still finishing the response.');
  assert.equal(first.rows.at(-1).usage.completion_tokens, 12000);
  assert.equal(first.rows.at(-1).usage.last_request_usage.completion_tokens, 12000);
  assert.equal(first.rows.at(-1).usage.last_request_usage.prompt_tokens, 11);
  assert.equal(first.rows.at(-1).usage.completion_tokens_details.reasoning_tokens, 5400);
  assert.equal(first.rows.at(-1).minnow_cli.rate_limit.utilization, .83);
  assert.ok(first.rows.some(row => row.choices.length === 0 && row.minnow_cli?.rate_limit?.window === 'five_hour'));
  assert.equal(getAgentCliOutput(chat).session.rateLimit.status, 'allowed_warning');
  assert.equal((await readCliCheckpoint('fixture-claude-durable', chat)).clean, true);
  const calls = first.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []);
  assert.equal(calls.length, 1);
  messages.push({ role: 'assistant', content: first.text, tool_calls: calls },
    { role: 'tool', tool_call_id: calls[0].id, content: 'Source read once.' });
  const second = await generate(chat, messages, options);
  assert.equal(second.state.status, 'complete', second.state.errorMessage);
  assert.equal(second.text, 'Used Source read once.');
  assert.equal(second.rows.at(-1).usage.completion_tokens, 3, 'prior response must not be counted twice');
  assert.equal(second.rows.at(-1).usage.total_tokens, 14, 'terminal turn totals cannot be charged again');
  assert.equal(second.rows.at(-1).usage.last_request_usage.total_tokens, 14);
  assert.equal(processes, 1);
});

test('unbound requests never share a conversation or write a durable chat binding', async () => {
  setup(); const messages = [{ role: 'user', content: 'Start.' }];
  const first = await generate(null, messages), second = await generate(null, messages);
  assert.equal(first.state.status, 'complete', first.state.errorMessage);
  assert.equal(second.state.status, 'complete', second.state.errorMessage);
  assert.equal(first.text, 'Reply 1.'); assert.equal(second.text, 'Reply 1.'); assert.equal(processes, 2);
  assert.equal(await readCliCheckpoint('fixture-claude-durable', null), null);
});

test('Claude budget starts a resumed process for each user turn', async () => {
  setup(); const messages = [{ role: 'user', content: 'Start.' }];
  const first = await generate('budget', messages, { settings: { maxBudgetUsd: 1 } });
  messages.push({ role: 'assistant', content: first.text }, { role: 'user', content: 'Next.' });
  const second = await generate('budget', messages, { settings: { maxBudgetUsd: 1 } });
  assert.equal(second.state.status, 'complete', second.state.errorMessage); assert.equal(processes, 2); assert.ok(invocations[1].resumeId);
});
test('modified live Claude native history rebuilds before the next inference', async () => {
  setup(); const chat = 'live-tampered', messages = [{ role: 'user', content: 'Start.' }];
  const first = await generate(chat, messages);
  const record = await readCliCheckpoint('fixture-claude-durable', chat);
  const nativeFile = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', invocations[0].tempDir.replace(/[^a-zA-Z0-9]/g, '-'), `${record.nativeId}.jsonl`);
  const native = await fs.readFile(nativeFile, 'utf8');
  await fs.writeFile(nativeFile, native.replace('Start.', 'Edited.'));
  messages.push({ role: 'assistant', content: first.text }, { role: 'user', content: 'Next.' });
  const second = await generate(chat, messages);
  assert.equal(second.state.status, 'complete', second.state.errorMessage);
  assert.equal(processes, 2); assert.equal(second.rows.at(-1).minnow_cli.continuation, 'rebuilt');
  assert.equal(invocations[1].resumeId, undefined);
});

test('modified Claude native snapshots rebuild before inference', async () => {
  setup(); const chat = 'tampered', messages = [{ role: 'user', content: 'Start.' }];
  const first = await generate(chat, messages); await disposeCliSessions();
  const record = await readCliCheckpoint('fixture-claude-durable', chat);
  await fs.appendFile(path.join(cliCacheDir('fixture-claude-durable', chat), `${record.nativeId}.jsonl`), 'tampered');
  messages.push({ role: 'assistant', content: first.text }, { role: 'user', content: 'Next.' });
  const second = await generate(chat, messages);
  assert.equal(second.state.status, 'complete', second.state.errorMessage); assert.equal(second.rows.at(-1).minnow_cli.continuation, 'rebuilt'); assert.equal(invocations[1].resumeId, undefined);
});
test('interrupted Claude checkpoints remain dirty and rebuild from saved history', async () => {
  setup(); const chat = 'interrupted', messages = [{ role: 'user', content: 'HANG' }];
  const first = await generate(chat, messages, { abort: true }); assert.equal(first.state.status, 'cancelled');
  assert.equal((await readCliCheckpoint('fixture-claude-durable', chat)).clean, false);
  const second = await generate(chat, [{ role: 'user', content: 'Recorded history, now continue.' }]);
  assert.equal(second.state.status, 'complete', second.state.errorMessage); assert.equal(invocations[1].resumeId, undefined);
});
test('deleting an already evicted chat removes its durable binding', async () => {
  setup(); await generate('deleted', [{ role: 'user', content: 'Start.' }]); await disposeCliSessions();
  await disposeCliSessions(row => row.chatId === 'deleted', { forget: true });
  assert.equal(await readCliCheckpoint('fixture-claude-durable', 'deleted'), null);
});
test('Cursor tool results return through the same native prompt, once', async () => {
  setup('cursor'); const chat = 'cursor-tools', messages = [{ role: 'user', content: 'TOOL' }];
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
  const first = await generate(chat, messages, { tools });
  assert.equal(first.state.status, 'complete', first.state.errorMessage);
  const calls = first.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []).map(({ index, ...call }) => call);
  assert.equal(calls.length, 1); assert.equal(getAgentCliOutput(chat).session.sessionState, 'awaiting-tools');
  messages.push({ role: 'assistant', content: '', tool_calls: calls }, { role: 'tool', tool_call_id: calls[0].id, content: 'Actual source' });
  const second = await generate(chat, messages, { tools });
  assert.equal(second.state.status, 'complete', second.state.errorMessage); assert.equal(second.text, 'Used Actual source'); assert.equal(processes, 1);
});
test('Cursor recovers after an MCP update names another provider without executing it', async () => {
  setup('cursor', { ACP_FOREIGN_MCP: '1' }); const chat = 'cursor-foreign-mcp', messages = [{ role: 'user', content: 'TOOL' }];
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
  const first = await generate(chat, messages, { tools });
  const calls = first.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []).map(({ index, ...call }) => call);
  assert.equal(first.state.status, 'complete', first.state.errorMessage);
  assert.equal(calls.length, 0);
  assert.equal(first.text, 'Reply 2.'); assert.equal(processes, 1);
  assert.match(getAgentCliOutput(chat).output, /rejected unexposed native tool "other: read_file"/);
});
for (const text of ['NATIVE', 'EDIT_NATIVE']) test(`Cursor recovers from ${text} without granting execution or losing the native session`, async () => {
  setup('cursor'); const result = await generate(`cursor-${text}`, [{ role: 'user', content: text }]);
  assert.equal(result.state.status, 'complete', result.state.errorMessage); assert.equal(processes, 1);
  assert.equal(result.text, 'Reply 2.');
  assert.match(getAgentCliOutput(`cursor-${text}`).output, new RegExp(`rejected unexposed native tool "${text === 'NATIVE' ? 'Shell' : 'Edit File'}"`));
  assert.equal(await fs.access(path.join(path.dirname(invocations[0].tempDir), 'cursor-data/forbidden')).then(() => true, () => false), false);
  assert.equal((await readCliCheckpoint('fixture-cursor-durable', `cursor-${text}`)).clean, true);
  await disposeCliSessions();
  const next = await generate(`cursor-${text}`, [{ role: 'user', content: text }, { role: 'assistant', content: result.text }, { role: 'user', content: 'Next.' }]);
  assert.equal(next.state.status, 'complete', next.state.errorMessage);
  assert.equal(next.rows.at(-1).minnow_cli.continuation, 'resumed');
});

test('Cursor still rejects unsupported blocking extensions with their name', async () => {
  setup('cursor'); const result = await generate('cursor-blocking', [{ role: 'user', content: 'BLOCKING' }]);
  assert.equal(result.state.status, 'error'); assert.equal(processes, 1);
  assert.match(result.state.errorMessage, /blocking extension \(cursor\/create_plan\)/);
});

test('Cursor native tool recovery continues through Minnow tool results exactly once and resumes from disk', async () => {
  setup('cursor', { ACP_RECOVERY_TOOL: '1', ACP_EDIT_PERMISSION: '1' });
  const chat = 'cursor-native-recovery-tools', messages = [{ role: 'user', content: 'EDIT_NATIVE' }];
  const options = { tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }] };
  const first = await generate(chat, messages, options);
  assert.equal(first.state.status, 'complete', first.state.errorMessage);
  const calls = first.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []).map(({ index, ...call }) => call);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, 'read_file');
  messages.push({ role: 'assistant', content: first.text, tool_calls: calls }, { role: 'tool', tool_call_id: calls[0].id, content: 'Actual source' });
  const second = await generate(chat, messages, options);
  assert.equal(second.state.status, 'complete', second.state.errorMessage);
  assert.equal(second.text, 'Used Actual source'); assert.equal(processes, 1);
  assert.equal((await readCliCheckpoint('fixture-cursor-durable', chat)).clean, true);
  await disposeCliSessions();
  messages.push({ role: 'assistant', content: second.text }, { role: 'user', content: 'Next.' });
  const third = await generate(chat, messages, options);
  assert.equal(third.state.status, 'complete', third.state.errorMessage);
  assert.equal(third.rows.at(-1).minnow_cli.continuation, 'resumed');
});

for (const failure of ['ACP_UNAVAILABLE', 'ACP_WRONG_MODEL']) test(`Cursor selects isolated replay before inference for ${failure}`, async () => {
  setup('cursor'); const log = path.join(root, `acp-preflight-${failure}.log`);
  __setAgentCliSessionMocksForTests({ prepareInvocation: async input => {
    processes++; invocations.push(input);
    const acp = Boolean(input.acp);
    return { command: process.execPath, args: [fileURLToPath(new URL(acp ? '../fixtures/fake-cursor-acp.mjs' : '../fixtures/fake-agent-cli.mjs', import.meta.url))],
      cwd: input.tempDir, keepStdinOpen: acp, transport: acp ? 'acp' : 'stream-json', stdin: input.prompt, selectedModel: 'fixture',
      env: { ...process.env, [failure]: '1', ACP_CALL_LOG: log, FAKE_AGENT_CLI_SCENARIO: 'cursor', ...input.bridgeConfig.env } };
  } });
  const result = await generate('cursor-fallback', [{ role: 'user', content: 'Continue.' }]);
  assert.equal(result.state.status, 'complete', result.state.errorMessage); assert.equal(processes, 2);
  assert.equal(result.rows.at(-1).minnow_cli.transport, 'replay');
  assert.match(getAgentCliOutput('cursor-fallback').session.reason, /ACP unavailable.*isolated replay/);
  assert.equal((await fs.readFile(log, 'utf8')).includes('session/prompt'), false);
  // The next turn goes straight to replay instead of repeating the failed preflight.
  const next = await generate('cursor-fallback', [{ role: 'user', content: 'Continue.' }, { role: 'assistant', content: result.text }, { role: 'user', content: 'Again.' }]);
  assert.equal(next.state.status, 'complete', next.state.errorMessage); assert.equal(processes, 3);
  assert.equal(invocations[2].acp, false);
  assert.equal((await fs.readFile(log, 'utf8')).match(/^initialize$/gm).length, 1);
  assert.match(getAgentCliOutput('cursor-fallback').session.reason, /ACP unavailable.*isolated replay/);
});

test('a crash after Claude inference starts never switches transport or retries a provider', async () => {
  setup(); const result = await generate('crash', [{ role: 'user', content: 'CRASH' }], { canFailover: true });
  assert.equal(result.outcome.outcome, 'fatal'); assert.equal(processes, 1);
  assert.equal((await readCliCheckpoint('fixture-claude-durable', 'crash')).clean, false);
});

for (const change of ['instructions', 'tools', 'account', 'settings', 'history']) test(`Claude reconstructs after changed ${change}`, async () => {
  setup(); const chat = `change-${change}`, messages = [{ role: 'system', content: 'Rules.' }, { role: 'user', content: 'Start.' }];
  const first = await generate(chat, messages);
  messages.push({ role: 'assistant', content: first.text }, { role: 'user', content: 'Next.' });
  const options = {};
  if (change === 'instructions') messages[0].content = 'New rules.';
  if (change === 'history') messages[1].content = 'Edited start.';
  if (change === 'tools') options.tools = [{ type: 'function', function: { name: 'new_tool', parameters: { type: 'object' } } }];
  if (change === 'account') options.secrets = { cliToken: 'new-fixture-account' };
  if (change === 'settings') options.settings = { contextWindowTokens: 400000 };
  const second = await generate(chat, messages, options);
  assert.equal(second.state.status, 'complete', second.state.errorMessage); assert.equal(processes, 2);
  assert.equal(second.rows.at(-1).minnow_cli.continuation, 'rebuilt'); assert.equal(invocations[1].resumeId, undefined);
});

test('Claude receives screenshot pixels through the pending tool result without replaying history', async () => {
  const log = path.join(root, 'claude-image-results.log'); setup('claude', { FAKE_CLAUDE_RESULT_LOG: log });
  const chat = 'claude-images', messages = [{ role: 'user', content: 'TOOL' }];
  const options = { tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }] };
  const first = await generate(chat, messages, options);
  const calls = first.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []).map(({ index, ...call }) => call);
  const dataUrl = 'data:image/png;base64,aW1hZ2U=';
  messages.push({ role: 'assistant', content: '', tool_calls: calls },
    { role: 'tool', tool_call_id: calls[0].id, content: 'Screenshot saved.' },
    toolImageFollowUpFromAttachments([{ type: 'image', dataUrl }]));
  const second = await generate(chat, messages, options);
  assert.equal(second.state.status, 'complete', second.state.errorMessage);
  assert.equal(processes, 1, 'a screenshot must not restart Claude and invalidate its prompt cache');
  assert.equal(second.rows.at(-1).minnow_cli.continuation, 'reused');
  assert.equal(second.text, 'Used Screenshot saved.');
  assert.deepEqual(JSON.parse((await fs.readFile(log, 'utf8')).trim()).content,
    [{ type: 'text', text: 'Screenshot saved.' }, { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }]);
  messages.push({ role: 'assistant', content: second.text }, { role: 'user', content: 'Next.' });
  const third = await generate(chat, messages, options);
  assert.equal(third.state.status, 'complete', third.state.errorMessage);
  assert.equal(processes, 1, 'the caller-owned screenshot row remains part of the continuation prefix');
});

for (const restart of [false, true]) test(`Claude screenshot pruning ${restart ? 'resumes the verified thread after restart' : 'reuses the live thread'}`, async () => {
  const chat = `claude-pruning-${restart}`, log = path.join(root, `${chat}.log`);
  setup('claude', { FAKE_CLAUDE_RESULT_LOG: log });
  const options = { tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }] };
  const shots = ['desktop', 'mobile', 'check'];
  const encoded = shots.map(view => Buffer.from(view).toString('base64'));
  let messages = [];
  for (const [index, view] of shots.entries()) {
    messages.push({ role: 'user', content: `TOOL ${view}` });
    const pending = await generate(chat, messages, options);
    assert.equal(pending.state.status, 'complete', pending.state.errorMessage);
    const calls = pending.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []).map(({ index, ...call }) => call);
    assert.equal(calls.length, 1);
    messages.push({ role: 'assistant', content: pending.text, tool_calls: calls },
      { role: 'tool', tool_call_id: calls[0].id, content: `Screenshot ${view}` },
      toolImageFollowUpFromAttachments([{ type: 'image', dataUrl: `data:image/png;base64,${encoded[index]}` }], calls[0].id));
    const pruned = pruneSupersededToolImages(messages);
    assert.equal(pruned.droppedImages, index === 2 ? 1 : 0);
    messages = pruned.messages;
    if (index === 2 && restart) await disposeCliSessions();
    const result = await generate(chat, messages, options);
    assert.equal(result.state.status, 'complete', result.state.errorMessage);
    assert.equal(result.rows.at(-1).minnow_cli.continuation, index === 2 && restart ? 'resumed' : 'reused');
    messages.push({ role: 'assistant', content: result.text });
  }
  const receipts = (await fs.readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(receipts.map(row => row.content.find(part => part.type === 'image')?.data), encoded.slice(0, restart ? 2 : 3));
  assert.equal(processes, restart ? 2 : 1);
  if (restart) {
    const resumed = invocations.at(-1);
    assert.ok(resumed.resumeId);
    assert.match(resumed.prompt, /Screenshot check/);
    assert.doesNotMatch(resumed.prompt, /Screenshot desktop|Screenshot mobile|screenshot dropped/);
    assert.deepEqual(resumed.body.agentCliImages.map(image => image.source.data), encoded.slice(-1));
  }
});

for (const restart of [false, true]) test(`Claude read batch preserves native checkpoints and ${restart ? 'recovers recorded results after restart' : 'continues in the same process'}`, async () => {
  const log = path.join(root, `claude-batch-${restart}.log`);
  setup('claude', { FAKE_CLAUDE_RESULT_LOG: log });
  const chat = `claude-batch-${restart}`, messages = [{ role: 'user', content: 'BATCH_TOOL' }];
  const options = { tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }] };
  const first = await generate(chat, messages, options);
  assert.equal(first.state.status, 'complete', first.state.errorMessage);
  const calls = first.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []).map(({ index, ...call }) => call);
  assert.deepEqual(calls.map(call => JSON.parse(call.function.arguments).path), ['src/main.ts', 'src/other.ts']);
  assert.equal((await readCliCheckpoint('fixture-claude-durable', chat)).clean, true, 'one native batch verifies both ordinary handoffs');
  messages.push({ role: 'assistant', content: '', tool_calls: calls },
    ...calls.map((call, i) => ({ role: 'tool', tool_call_id: call.id, content: i ? 'Error: denied' : 'Actual source' })));
  if (restart) await disposeCliSessions();
  const second = await generate(chat, messages, options);
  assert.equal(second.state.status, 'complete', second.state.errorMessage);
  if (restart) {
    assert.equal(second.rows.at(-1).minnow_cli.continuation, 'resumed');
    assert.ok(invocations.at(-1).prompt.includes('Error: denied'));
  } else {
    assert.equal(processes, 1);
    const result = JSON.parse((await fs.readFile(log, 'utf8')).trim());
    assert.deepEqual(result.content.map(item => JSON.parse(item.text).content), ['Actual source', 'Error: denied']);
  }
});

for (const restart of [false, true]) test(`Claude tool handoff executes once${restart ? ' through interrupted native recovery' : ' and resumes after a completed turn'}`, async () => {
  const log = path.join(root, `claude-tool-${restart}.log`); setup('claude', { FAKE_CLAUDE_TOOL_LOG: log });
  const chat = `claude-tool-${restart}`, messages = [{ role: 'user', content: 'TOOL' }];
  const options = { tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }], settings: { maxBudgetUsd: 1 } };
  const first = await generate(chat, messages, options);
  const calls = first.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []).map(({ index, ...call }) => call);
  assert.equal(calls.length, 1);
  messages.push({ role: 'assistant', content: '', tool_calls: calls }, { role: 'tool', tool_call_id: calls[0].id, content: 'Actual source' });
  if (restart) await disposeCliSessions();
  const second = await generate(chat, messages, options);
  assert.equal(second.state.status, 'complete', second.state.errorMessage);
  assert.equal((await fs.readFile(log, 'utf8')).trim(), 'read_file', 'recorded tools must never execute twice');
  if (!restart) {
    assert.equal(second.text, 'Used Actual source'); assert.equal(processes, 1, 'budget covers every tool continuation in one process');
    assert.equal(second.rows.at(-1).minnow_cli.cost_usd, undefined);
    assert.equal(second.rows.at(-1).minnow_cli.native_turn_cost_usd, .02);
  } else {
    assert.equal(second.rows.at(-1).minnow_cli.continuation, 'resumed'); assert.ok(invocations.at(-1).prompt.includes('Actual source'));
    assert.ok(invocations.at(-1).resumeId);
  }
  messages.push({ role: 'assistant', content: second.text }, { role: 'user', content: 'Next.' });
  await disposeCliSessions(); const third = await generate(chat, messages, options);
  assert.equal(third.state.status, 'complete', third.state.errorMessage); assert.equal(third.rows.at(-1).minnow_cli.continuation, 'resumed');
  assert.equal(third.rows.at(-1).minnow_cli.cost_usd, .01);
});

test('Claude preserves a verified handoff when inference is interrupted after tool execution', async () => {
  const log = path.join(root, 'interrupted-tool.log');
  setup('claude', { FAKE_CLAUDE_TOOL_LOG: log, FAKE_CLAUDE_HANG_AFTER_TOOL: '1' });
  const messages = [{ role: 'user', content: 'TOOL with expensive original context' }];
  const options = { tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }] };
  const first = await generate('mid-tool-crash', messages, options);
  const calls = first.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []).map(({ index, ...call }) => call);
  messages.push({ role: 'assistant', content: '', tool_calls: calls }, { role: 'tool', tool_call_id: calls[0].id, content: 'Recorded result' });
  const second = await generate('mid-tool-crash', messages, { ...options, abort: true });
  assert.equal(second.state.status, 'cancelled');
  await disposeCliSessions();
  const saved = await readCliCheckpoint('fixture-claude-durable', 'mid-tool-crash');
  assert.equal(saved.clean, false);
  assert.deepEqual(saved.recovery.pendingCalls, [calls[0].id]);
  const third = await generate('mid-tool-crash', messages, options);
  assert.equal(third.state.status, 'complete', third.state.errorMessage);
  assert.equal(third.rows.at(-1).minnow_cli.continuation, 'resumed');
  assert.equal(third.rows.at(-1).minnow_cli.model, 'resolved-claude-model');
  assert.ok(invocations.at(-1).prompt.includes('Recorded result'));
  assert.equal(invocations.at(-1).prompt.includes('expensive original context'), false);
  assert.equal((await fs.readFile(log, 'utf8')).trim(), 'read_file');
});

for (const handoff of [false, true]) test(`Claude retains its process with trimmed ${handoff ? 'tool' : 'reply'} history`, async () => {
  setup('claude', { FAKE_CLAUDE_WHITESPACE: '1', FAKE_CLAUDE_STREAM_AFTER_TOOL: '1' });
  const chat = `trimmed-${handoff}`, messages = [{ role: 'user', content: handoff ? 'TOOL' : 'Start.' }];
  const options = { tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }] };
  const first = await generate(chat, messages, options);
  assert.equal(first.state.status, 'complete', first.state.errorMessage);
  assert.ok(first.text.endsWith('\n'));
  const calls = first.rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []);
  messages.push({ role: 'assistant', content: first.text.trim(), ...(calls.length ? { tool_calls: calls } : {}) });
  messages.push(handoff ? { role: 'tool', tool_call_id: calls[0].id, content: 'Read once.' } : { role: 'user', content: 'Next.' });
  const second = await generate(chat, messages, options);
  assert.equal(second.state.status, 'complete', second.state.errorMessage);
  assert.equal(second.rows.at(-1).minnow_cli.continuation, 'reused');
  assert.equal(processes, 1);
  await disposeCliSessions();
  messages.push({ role: 'assistant', content: second.text.trim() }, { role: 'user', content: 'After restart.' });
  const third = await generate(chat, messages, options);
  assert.equal(third.state.status, 'complete', third.state.errorMessage);
  assert.equal(third.rows.at(-1).minnow_cli.continuation, 'resumed');
});

test('a CLI whose exit is never reported does not lock its chat out of a new CLI', async () => {
  kind = 'claude';
  const { spawnSync } = await import('node:child_process');
  // A real pid that has already exited: the process table, not node-pty's
  // exit event, must confirm the termination.
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  let opened = 0;
  __setAgentCliSessionMocksForTests({
    prepareInvocation: async input => ({ transport: 'claude-interactive', keepStdinOpen: true,
      stdin: JSON.stringify({ message: { content: input.prompt } }), env: input.bridgeConfig.env }),
    openInteractive: async () => {
      opened++;
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
      if (opened === 1) {
        child.pid = deadPid;
        return { child, done: new Promise(() => {}), stop: async () => {},
          send: async () => { throw new Error('Claude interactive session ended without reporting an exit.'); } };
      }
      return { child, done: new Promise(() => {}), beforeHandoff: async () => null,
        stop: async () => { child.exitCode = 0; child.emit('close', 0); },
        send: async () => { child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success' })}\n`); } };
    },
  });
  const messages = [{ role: 'user', content: 'Hello.' }];
  const first = await generate('lost-exit', messages, { settings: { interactive: true } });
  assert.equal(first.outcome.outcome, 'fatal');
  await new Promise(resolve => setTimeout(resolve, 2600));
  const second = await generate('lost-exit', messages, { settings: { interactive: true } });
  assert.equal(second.state.status, 'complete', second.state.errorMessage);
  assert.equal(opened, 2);
});
