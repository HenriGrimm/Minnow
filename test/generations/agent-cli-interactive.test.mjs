import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { openClaudeInteractive, createInteractiveTranscript, supportsClaudeInteractiveVersion } from '../../server/generations/agent-cli/claude-interactive.js';
import { createAgentCliBridge } from '../../server/generations/agent-cli/bridge.js';
import { createAgentCliTranslator } from '../../server/generations/agent-cli/translate.js';

async function fixture(t, invocationExtra = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-interactive-test-'));
  const cwd = path.join(root, 'work'), config = path.join(root, 'config'), id = randomUUID();
  await fs.mkdir(cwd);
  const file = path.join(config, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  let exit, data, command, killed = false, run, spawnArgs;
  const events = [], commands = [];
  t.after(async () => { await run?.stop(); assert.equal(path.dirname(root), os.tmpdir()); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  let ready;
  const bridge = { ready: new Promise(resolve => { ready = resolve; }), queuePrompt: () => `/mcp__minnow__message ${'a'.repeat(32)}` };
  run = await openClaudeInteractive({ command: 'fake-claude', args: [], cwd, env: {}, transport: 'claude-interactive', ...invocationExtra }, {
    bridge, nativeId: id, configRoot: config,
    spawnPty: (_command, args) => (spawnArgs = args, { pid: 0, onData: fn => { data = fn; }, onExit: fn => { exit = fn; },
      write(value) { commands.push(value); if (value.startsWith('\x1b[200~')) command = value.slice(6, -6); },
      kill() { if (!killed) { killed = true; exit({ exitCode: 1 }); } },
    }),
  });
  run.child.stdout.on('data', chunk => { for (const line of chunk.toString().trim().split('\n')) events.push(JSON.parse(line)); });
  const settings = JSON.parse(await fs.readFile(path.join(cwd, 'claude-interactive-settings.json'), 'utf8'));
  const hook = settings.hooks.Stop[0].hooks[0];
  const post = (event, extra = {}) => fetch(hook.url, { method: 'POST', headers: hook.headers,
    body: JSON.stringify({ session_id: id, cwd, prompt_id: 'prompt', ...event }), ...extra });
  const thinking = (delta, index = 0, extra = {}, request = {}) => fetch(hook.url.replace('/hook', '/thinking'), {
    method: 'POST', headers: hook.headers,
    body: JSON.stringify({ session_id: id, cwd, turn_id: 'turn', step_index: 0, block_index: 0, index, delta, ...extra }),
    ...request,
  });
  const text = (value, index = 0, extra = {}) => fetch(hook.url.replace('/hook', '/thinking'), {
    method: 'POST', headers: hook.headers,
    body: JSON.stringify({ session_id: id, cwd, turn_id: 'turn', step_index: 0, step_call: 1, block_index: 0, index, text: value, ...extra }),
  });
  const begin = async () => { ready(true); await run.send('Payload stays out of the PTY'); await post({ hook_event_name: 'UserPromptSubmit', prompt: command }); await delay(10); };
  const row = (messageId, content, stop = 'tool_use', output = 17) => ({ type: 'assistant', uuid: randomUUID(),
    message: { id: messageId, role: 'assistant', model: 'claude-opus-5-5', stop_reason: stop, content,
      usage: { input_tokens: 2, cache_creation_input_tokens: 20, cache_read_input_tokens: 200, output_tokens: output, output_tokens_details: { thinking_tokens: 6 } } } });
  const append = row => fs.appendFile(file, JSON.stringify(row) + '\n');
  const waitResult = async () => {
    const deadline = Date.now() + 2000;
    while (!events.some(e => e.type === 'result') && Date.now() < deadline) await delay(20);
    assert.ok(events.some(e => e.type === 'result'), 'completion must arrive');
    return events.find(e => e.type === 'result');
  };
  const shown = () => events.filter(e => e.type === 'interactive_text').map(e => e.text);
  const diagnostics = [];
  run.child.stderr.on('data', chunk => diagnostics.push(chunk.toString()));
  return { root, cwd, file, run, events, commands, post, thinking, text, shown, diagnostics, begin, row, append, waitResult, ready, exit: code => exit({ exitCode: code }), data: value => data(value), bridge, settings, spawnArgs };
}

const translated = events => {
  const deltas = [], translator = createAgentCliTranslator('claude', delta => deltas.push(delta));
  events.forEach(translator.consume);
  return deltas.map(d => d.content ?? '').join('');
};

test('Fast mode rides in the one settings file the interactive session passes', async t => {
  const f = await fixture(t, { args: ['--model', 'opus'], claudeSettings: { fastMode: true } });
  assert.equal(f.spawnArgs.filter(arg => arg === '--settings').length, 1);
  assert.equal(f.spawnArgs[f.spawnArgs.indexOf('--settings') + 1], path.join(f.cwd, 'claude-interactive-settings.json'));
  assert.equal(f.settings.fastMode, true);
  assert.equal(f.settings.promptSuggestionEnabled, false);
  assert.ok(f.settings.hooks.Stop, 'the hooks stay in the same file');
});

test('first-run display and security notice complete without accepting login or later model output', async t => {
  const f = await fixture(t);
  f.data('Choose a login method. Press Enter to continue');
  await delay(350); assert.equal(f.commands.length, 0);
  f.data('Choose the text style that looks best with your terminal');
  f.data('Choose the text style that looks best with your terminal');
  await delay(350); assert.deepEqual(f.commands, ['\r\n']);
  const notice = 'Security notes: https://code.claude.com/docs/en/security Press Enter to continue';
  f.data(notice); f.data(notice);
  await delay(350); assert.deepEqual(f.commands, ['\r\n', '\r\n']);
  f.ready(true); await delay(10);
  f.data(`Accessing workspace: ${f.cwd}\nNo, exit\nYes, I trust this folder`);
  await delay(450); assert.equal(f.commands.length, 2, 'model output cannot drive startup input');
});

test('failed startup emits the actionable error before cleanup exits', async t => {
  const f = await fixture(t), diagnostics = [];
  f.run.child.stderr.on('data', chunk => diagnostics.push(chunk.toString()));
  f.ready(false);
  await assert.rejects(f.run.send('Not submitted'), /setup or sign-in/);
  assert.match((await f.waitResult()).error, /setup or sign-in/);
  assert.match(diagnostics.join(''), /Starting interactive session/);
  assert.match(diagnostics.join(''), /setup or sign-in/);
  assert.equal(f.commands.length, 0);
  const exited = await fixture(t); exited.exit(0);
  assert.match((await exited.waitResult()).error, /exited during startup/);
});

test('interactive support is version gated before any prompt is sent', () => {
  for (const version of [null, 'unknown', '2.1.288', '1.9.999']) assert.equal(supportsClaudeInteractiveVersion(version), false);
  for (const version of ['2.1.289 (Claude Code)', '2.1.290', '2.2.0', '3.0.0']) assert.equal(supportsClaudeInteractiveVersion(version), true);
});

test('interactive hooks stream ordered text, deduplicate retries and wait for final native usage', async t => {
  const f = await fixture(t); await f.begin();
  await f.post({ hook_event_name: 'MessageDisplay', message_id: 'display', index: 1, delta: 'world', final: true });
  await f.post({ hook_event_name: 'MessageDisplay', message_id: 'display', index: 0, delta: 'Hello ', final: false });
  await f.post({ hook_event_name: 'MessageDisplay', message_id: 'display', index: 1, delta: 'world', final: true });
  await f.append(f.row('api-1', [{ type: 'text', text: 'Hello world' }], 'end_turn'));
  await f.post({ hook_event_name: 'Stop', last_assistant_message: 'Hello world' });
  assert.equal((await f.waitResult()).subtype, 'success');
  const deltas = [], translator = createAgentCliTranslator('claude', delta => deltas.push(delta));
  f.events.forEach(translator.consume);
  assert.equal(deltas.map(d => d.content ?? '').join(''), 'Hello world');
  assert.equal(translator.snapshot().usage.prompt_tokens, 222);
  assert.equal(translator.snapshot().usage.completion_tokens, 17);
  assert.equal(translator.snapshot().usage.completion_tokens_details.reasoning_tokens, 6);
  assert.ok(f.commands.every(c => !c.includes('Payload')));
});

test('early MCP dispatch releases before native commit and preserves late output across the handoff', async t => {
  const f = await fixture(t); await f.begin();
  const call = { function: { name: 'ping', arguments: '{"a":1}' } };
  const tool = id => ({ type: 'tool_use', id, name: 'mcp__minnow__ping', input: { a: 1 } });
  const started = performance.now();
  assert.equal(await f.run.beforeHandoff(call), null, 'native Claude may wait for the tool result before persisting');
  assert.ok(performance.now() - started < 750, 'uncommitted tool calls must not incur a multi-second transcript wait');
  f.run.pauseOutput();
  await f.append(f.row('api-1', [tool('tool-1'), { type: 'text', text: 'After dispatch.' }]));
  await delay(300);
  assert.equal(f.events.some(e => e.event?.type === 'message_start'), false, 'events between generations must be retained');
  f.run.resumeOutput();
  assert.equal(f.events.filter(e => e.type === 'interactive_text').map(e => e.text).join(''), 'After dispatch.');
  const later = f.run.beforeHandoff(call);
  await f.append(f.row('api-2', [tool('tool-2')], 'tool_use', 25));
  assert.equal((await later).id, 'api-2');
  assert.deepEqual(f.events.filter(e => e.event?.type === 'message_start').map(e => e.event.message.usage.output_tokens), [17, 25]);
  assert.equal(f.run.completedText, '');
});

test('Stop waits for a fresh response even when the previous tool message has identical text', async t => {
  const f = await fixture(t); await f.begin();
  await f.append(f.row('tool-response', [{ type: 'tool_use', id: 'same-call', name: 'mcp__minnow__ping', input: {} }, { type: 'text', text: 'Same.' }]));
  await f.run.beforeHandoff({ function: { name: 'ping', arguments: '{}' } });
  await f.post({ hook_event_name: 'Stop', last_assistant_message: 'Same.' });
  await delay(200);
  assert.equal(f.events.some(e => e.type === 'result'), false);
  await f.append(f.row('final-response', [{ type: 'text', text: 'Same.' }], 'end_turn', 31));
  assert.equal((await f.waitResult()).subtype, 'success');
  assert.deepEqual(f.events.filter(e => e.event?.type === 'message_start').map(e => e.event.message.usage.output_tokens), [17, 31]);
});

test('multi-block replies reconcile the final hook with all native text blocks', async t => {
  const f = await fixture(t); await f.begin();
  await f.append(f.row('multi', [{ type: 'text', text: 'First.' }], 'end_turn'));
  await f.append(f.row('multi', [{ type: 'text', text: ' Last.' }], 'end_turn'));
  await f.post({ hook_event_name: 'Stop', last_assistant_message: 'Last.' });
  assert.equal((await f.waitResult()).subtype, 'success');
  assert.equal(f.events.filter(e => e.type === 'interactive_text').map(e => e.text).join(''), 'First. Last.');
  assert.equal(f.events.filter(e => e.event?.type === 'message_start').length, 1);
});

test('live reply text streams ahead of the line-batched display and is never repeated by the display or commit', async t => {
  const f = await fixture(t); await f.begin();
  assert.equal((await f.text('Hello ')).status, 200);
  assert.deepEqual(f.shown(), ['Hello '], 'a partial line is visible before Claude displays it');
  assert.equal(f.events.some(e => e.event?.type === 'message_start'), false, 'preview text does not finalize usage');
  assert.equal((await f.text('Hello ')).status, 200, 'a repeated delivery is acknowledged');
  await f.text('world.\nSec', 1);
  await f.post({ hook_event_name: 'MessageDisplay', message_id: 'display', index: 0, delta: 'Hello world.\n', final: false });
  await f.text('ond line.', 2);
  await f.post({ hook_event_name: 'MessageDisplay', message_id: 'display', index: 1, delta: 'Second line.', final: true });
  await f.append(f.row('live', [{ type: 'text', text: 'Hello world.\nSecond line.' }], 'end_turn'));
  await f.post({ hook_event_name: 'Stop', last_assistant_message: 'Hello world.\nSecond line.' });
  assert.equal((await f.waitResult()).subtype, 'success');
  assert.deepEqual(f.shown(), ['Hello ', 'world.\nSec', 'ond line.']);
  assert.equal(translated(f.events), 'Hello world.\nSecond line.');
  assert.equal(f.run.completedText, 'Hello world.\nSecond line.');
  assert.doesNotMatch(f.diagnostics.join(''), /preview stopped/);
});

test('live reply text keeps its order across steps and a tool handoff while commits catch up', async t => {
  const f = await fixture(t); await f.begin();
  await f.text('Checking.');
  await f.append(f.row('first', [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'call-1', name: 'mcp__minnow__ping', input: {} }]));
  assert.equal((await f.run.beforeHandoff({ function: { name: 'ping', arguments: '{}' } })).id, 'first');
  f.run.pauseOutput();
  await f.text(' All', 0, { step_index: 1, step_call: 2 });
  await f.text(' done', 1, { step_index: 1, step_call: 2 });
  await f.text('.', 0, { step_index: 1, step_call: 2, block_index: 2 });
  assert.deepEqual(f.shown(), ['Checking.'], 'text after the handoff waits for the next generation');
  f.run.resumeOutput();
  assert.deepEqual(f.shown(), ['Checking.', ' All', ' done', '.']);
  await f.append(f.row('second', [{ type: 'text', text: ' All done' }, { type: 'thinking', thinking: 'Between.' }, { type: 'text', text: '.' }], 'end_turn', 25));
  await f.post({ hook_event_name: 'Stop', last_assistant_message: '.' });
  assert.equal((await f.waitResult()).subtype, 'success');
  assert.deepEqual(f.shown(), ['Checking.', ' All', ' done', '.']);
  assert.equal(translated(f.events), 'Checking. All done.');
  assert.deepEqual(f.events.filter(e => e.event?.type === 'message_start').map(e => e.event.message.usage.output_tokens), [17, 25]);
});

test('reply text that arrives out of order stops the preview and Claude\'s display delivers the rest once', async t => {
  const f = await fixture(t); await f.begin();
  assert.equal((await f.text('Hel', 0, { session_id: 'other' })).status, 400);
  assert.equal((await f.text('Hel', 0, { step_call: -1 })).status, 400);
  assert.equal((await f.text(42)).status, 400);
  assert.equal(f.shown().length, 0);
  assert.equal((await f.text('Hel')).status, 200, 'rejected requests leave the preview running');
  assert.equal((await f.text('world', 2)).status, 400);
  assert.equal((await f.text('lo ', 1)).status, 200);
  assert.deepEqual(f.shown(), ['Hel'], 'no text after a missing chunk');
  await f.post({ hook_event_name: 'MessageDisplay', message_id: 'display', index: 0, delta: 'Hello world', final: true });
  await f.append(f.row('gap', [{ type: 'text', text: 'Hello world' }], 'end_turn'));
  await f.post({ hook_event_name: 'Stop', last_assistant_message: 'Hello world' });
  assert.equal((await f.waitResult()).subtype, 'success');
  assert.deepEqual(f.shown(), ['Hel', 'lo world']);
  assert.equal(translated(f.events), 'Hello world');
  assert.match(f.diagnostics.join(''), /Reply preview stopped \(a chunk was missing\)/);
});

test('reply text over the size limit stops the preview and the transcript completes the reply once', async t => {
  const f = await fixture(t); await f.begin();
  const limit = 16 * 1024 * 1024, head = 'x'.repeat(limit - 1000), tail = 'y'.repeat(2000);
  assert.equal((await f.text(head)).status, 200);
  assert.equal((await f.text(tail, 1)).status, 400);
  assert.equal((await f.text('z', 0, { block_index: 1 })).status, 200);
  assert.deepEqual(f.shown().map(text => text.length), [head.length]);
  await f.append(f.row('large', [{ type: 'text', text: head + tail }], 'end_turn'));
  const deadline = Date.now() + 5000;
  while (f.shown().length < 2 && Date.now() < deadline) await delay(20);
  assert.equal(f.shown().length, 2);
  assert.equal(f.shown()[1], tail);
  assert.match(f.diagnostics.join(''), /Reply preview stopped \(it exceeded its size limit\)/);
});

test('a preview that disagrees with Claude\'s record stops without failing the turn; display and transcript must still agree', async t => {
  const f = await fixture(t); await f.begin();
  await f.text('Here is the pl');
  await f.post({ hook_event_name: 'MessageDisplay', message_id: 'display', index: 0, delta: 'Here\'s my plan.', final: true });
  await f.append(f.row('restarted', [{ type: 'text', text: 'Here\'s my plan.' }], 'end_turn'));
  await f.post({ hook_event_name: 'Stop', last_assistant_message: 'Here\'s my plan.' });
  assert.equal((await f.waitResult()).subtype, 'success');
  assert.deepEqual(f.shown(), ['Here is the pl', 'Here\'s my plan.'], 'shown text is never withdrawn; the record follows it');
  assert.equal(f.run.completedText, 'Here\'s my plan.');
  assert.match(f.diagnostics.join(''), /disagreed with Claude's transcript/);
  const behind = await fixture(t); await behind.begin();
  await behind.post({ hook_event_name: 'MessageDisplay', message_id: 'display', index: 0, delta: 'Shown first.\n', final: false });
  await delay(20);
  assert.equal((await behind.text('Shown later')).status, 200);
  assert.deepEqual(behind.shown(), ['Shown first.\n']);
  assert.match(behind.diagnostics.join(''), /disagreed with the shown reply/);
  const strict = await fixture(t); await strict.begin();
  await strict.post({ hook_event_name: 'MessageDisplay', message_id: 'display', index: 0, delta: 'Shown.\n', final: false });
  await strict.append(strict.row('other', [{ type: 'text', text: 'Recorded.' }], 'end_turn'));
  assert.match((await strict.waitResult()).error, /disagree/, 'without preview text a mismatch is still a failure');
});

test('hook authentication, origin and session checks reject unrelated requests', async t => {
  const f = await fixture(t);
  assert.equal((await f.post({}, { headers: {} })).status, 403);
  assert.equal((await f.post({}, { headers: { Origin: 'https://example.com' } })).status, 403);
  await f.begin();
  const response = await f.post({ hook_event_name: 'UserPromptSubmit', prompt: 'unrequested message', session_id: 'other' });
  assert.equal((await response.json()).decision, 'block');
  assert.equal((await f.waitResult()).is_error, true);
});

test('native thinking blocks reach the stream before the response commits and are not repeated at handoff', async t => {
  const f = await fixture(t); await f.begin();
  await f.append(f.row('thinking', [{ type: 'thinking', thinking: 'Checking the inputs.', signature: 'private-signature' }], null));
  const deadline = Date.now() + 2000;
  while (!f.events.some(e => e.type === 'interactive_reasoning') && Date.now() < deadline) await delay(20);
  assert.deepEqual(f.events.find(e => e.type === 'interactive_reasoning'), { type: 'interactive_reasoning', text: 'Checking the inputs.' });
  assert.equal(f.events.some(e => e.event?.type === 'message_start'), false, 'partial blocks cannot finalize usage');
  await f.append(f.row('thinking', [{ type: 'tool_use', id: 'call-thinking', name: 'mcp__minnow__ping', input: {} }]));
  await f.run.beforeHandoff({ function: { name: 'ping', arguments: '{}' } });
  const deltas = [], translator = createAgentCliTranslator('claude', delta => deltas.push(delta));
  f.events.forEach(translator.consume);
  assert.equal(deltas.map(d => d.reasoning ?? '').join(''), 'Checking the inputs.');
  assert.equal(translator.snapshot().usage.completion_tokens, 17);
  assert.equal(JSON.stringify(f.events).includes('private-signature'), false);
});

test('live native thinking arrives before transcript flush and is not replayed at commit', async t => {
  const f = await fixture(t); await f.begin();
  assert.equal((await f.thinking('Checking ')).status, 200);
  assert.deepEqual(f.events.filter(e => e.type === 'interactive_reasoning').map(e => e.text), ['Checking ']);
  assert.equal(f.events.some(e => e.event?.type === 'message_start'), false);
  await f.thinking('the inputs.', 1);
  await f.thinking('Checking ', 0);
  await f.append(f.row('live-thinking', [{ type: 'thinking', thinking: 'Checking the inputs.', signature: 'private-signature' },
    { type: 'text', text: 'Done.' }], 'end_turn'));
  await f.post({ hook_event_name: 'Stop', last_assistant_message: 'Done.' });
  assert.equal((await f.waitResult()).subtype, 'success');
  assert.deepEqual(f.events.filter(e => e.type === 'interactive_reasoning').map(e => e.text), ['Checking ', 'the inputs.']);
  assert.equal(JSON.stringify(f.events).includes('private-signature'), false);
  await f.run.stop();
  await assert.rejects(fs.access(path.join(f.cwd, 'minnow-reasoning')), { code: 'ENOENT' });
});

test('live thinking retains identical blocks and transcript fallback across a paused tool handoff', async t => {
  const f = await fixture(t); await f.begin();
  await f.thinking('Check.');
  f.run.pauseOutput();
  await f.thinking('Check.', 0, { step_index: 1 });
  await f.thinking('Next.', 0, { step_index: 1, block_index: 1 });
  assert.equal(f.events.filter(e => e.type === 'interactive_reasoning').length, 1);
  f.run.resumeOutput();
  await f.append(f.row('first', [{ type: 'thinking', thinking: 'Check.' }, { type: 'text', text: 'One.' }], 'end_turn'));
  await f.append(f.row('second', [{ type: 'thinking', thinking: 'Check.' }, { type: 'thinking', thinking: 'Next. More.' },
    { type: 'thinking', thinking: 'Transcript only.' }, { type: 'text', text: 'Two.' }], 'end_turn'));
  await f.post({ hook_event_name: 'Stop', last_assistant_message: 'Two.' });
  assert.equal((await f.waitResult()).subtype, 'success');
  assert.equal(f.events.filter(e => e.type === 'interactive_reasoning').map(e => e.text).join(''),
    'Check.Check.Next. More.Transcript only.');
});

test('streaming tool input reaches the stream as its name, size and opening only', async t => {
  const f = await fixture(t); await f.begin();
  assert.equal((await f.thinking('', 0, { tool: 'mcp__minnow__save_file' })).status, 200);
  assert.equal((await f.thinking('', 0, { tool: 'mcp__minnow__save_file', tool_chars: 4096, tool_head: '{"path":"index.html"' })).status, 200);
  assert.deepEqual(f.events.filter(e => e.type === 'interactive_tool'), [
    { type: 'interactive_tool', name: 'mcp__minnow__save_file' },
    { type: 'interactive_tool', name: 'mcp__minnow__save_file', chars: 4096, head: '{"path":"index.html"' },
  ]);
  assert.equal((await f.thinking('', 0, { tool: 'x'.repeat(129) })).status, 400);
  assert.equal((await f.thinking('', 0, { tool: 'save_file', tool_chars: -1 })).status, 400);
  assert.equal((await f.thinking('', 0, { tool: 'save_file', tool_chars: 1, tool_head: 'x'.repeat(513) })).status, 400);
  assert.equal((await f.thinking('', 0, { tool: 'save_file', session_id: 'other' })).status, 400);
  assert.equal(f.events.filter(e => e.type === 'interactive_tool').length, 2);
});

test('thinking delivery rejects another session, invalid sequence and an unauthenticated request', async t => {
  const f = await fixture(t); await f.begin();
  assert.equal((await f.thinking('wrong', 0, { session_id: 'other' })).status, 400);
  assert.equal((await f.thinking('wrong', 0, { cwd: '/other' })).status, 400);
  assert.equal((await f.thinking('wrong', 1)).status, 400);
  assert.equal((await f.thinking('wrong', -1)).status, 400);
  assert.equal((await f.thinking('wrong', 0, {}, { headers: {} })).status, 403);
  assert.equal((await f.thinking('wrong', 0, {}, { headers: { Origin: 'https://example.com' } })).status, 403);
  assert.equal(f.events.some(e => e.type === 'interactive_reasoning'), false);
  assert.equal((await f.thinking('')).status, 200);
  assert.equal((await f.thinking('Accepted.')).status, 200);
  assert.equal(f.events.filter(e => e.type === 'interactive_reasoning').length, 1);
});

test('repeated delivery of the same prompt hook is acknowledged without starting another turn', async t => {
  const f = await fixture(t); await f.begin();
  const command = f.commands.find(value => value.startsWith('\x1b[200~')).slice(6, -6);
  const response = await f.post({ hook_event_name: 'UserPromptSubmit', prompt: command });
  assert.deepEqual(await response.json(), {});
  await delay(20);
  assert.equal(f.events.filter(e => e.event?.type === 'content_block_start').length, 1);
  assert.equal(f.events.some(e => e.is_error), false);
  await f.append(f.row('retry', [{ type: 'text', text: 'Done.' }], 'end_turn'));
  await f.post({ hook_event_name: 'Stop', last_assistant_message: 'Done.' });
  assert.equal((await f.waitResult()).subtype, 'success');
});

test('prompt hook retries cannot change identity', async t => {
  for (const change of [{ cwd: 'other-directory' }, { session_id: 'other-session' }]) {
    const f = await fixture(t); await f.begin();
    const prompt = f.commands.find(value => value.startsWith('\x1b[200~')).slice(6, -6);
    const response = await f.post({ hook_event_name: 'UserPromptSubmit', prompt, ...change });
    assert.equal((await response.json()).decision, 'block');
    assert.ok(f.events.some(e => e.is_error), JSON.stringify(change));
  }
});

test('unsolicited submissions stay blocked without losing an active tool handoff', async t => {
  const f = await fixture(t); await f.begin();
  const prompt = f.commands.find(value => value.startsWith('\x1b[200~')).slice(6, -6);
  await f.append(f.row('tool', [{ type: 'tool_use', id: 'pending-call', name: 'mcp__minnow__ping', input: {} }]));
  await f.run.beforeHandoff({ function: { name: 'ping', arguments: '{}' } });
  f.run.pauseOutput();
  for (const change of [{ prompt_id: 'other-prompt' }, { prompt_id: undefined }, { prompt: 'unrequested input' }]) {
    const response = await f.post({ hook_event_name: 'UserPromptSubmit', prompt, ...change });
    assert.equal((await response.json()).decision, 'block');
  }
  f.run.resumeOutput();
  assert.equal(f.events.some(e => e.type === 'result'), false);
  assert.equal(f.events.filter(e => e.event?.type === 'content_block_start').length, 1);
  assert.equal(f.commands.length, 2, 'a blocked submission must not write to the PTY');
  await f.append(f.row('continued', [{ type: 'text', text: 'Tool result received.' }], 'end_turn'));
  await f.post({ hook_event_name: 'Stop', last_assistant_message: 'Tool result received.' });
  assert.equal((await f.waitResult()).subtype, 'success');
  assert.equal(f.events.some(e => e.is_error), false);
});

test('completed-turn replay is blocked and a subsequent Minnow message can still complete', async t => {
  const f = await fixture(t); await f.begin();
  const prompt = f.commands.find(value => value.startsWith('\x1b[200~')).slice(6, -6);
  await f.append(f.row('done', [{ type: 'text', text: 'Done.' }], 'end_turn'));
  await f.post({ hook_event_name: 'Stop', last_assistant_message: 'Done.' });
  await f.waitResult();
  const response = await f.post({ hook_event_name: 'UserPromptSubmit', prompt });
  assert.equal((await response.json()).decision, 'block');
  assert.equal(f.events.some(e => e.is_error), false);
  f.bridge.queuePrompt = () => `/mcp__minnow__message ${'b'.repeat(32)}`;
  await f.run.send('Follow up');
  await f.post({ hook_event_name: 'UserPromptSubmit', prompt: `/mcp__minnow__message ${'b'.repeat(32)}`, prompt_id: 'next-prompt' });
  await f.append(f.row('follow-up', [{ type: 'text', text: 'Follow-up done.' }], 'end_turn'));
  await f.post({ hook_event_name: 'Stop', last_assistant_message: 'Follow-up done.', prompt_id: 'next-prompt' });
  const deadline = Date.now() + 2000;
  while (f.events.filter(e => e.type === 'result').length < 2 && Date.now() < deadline) await delay(20);
  assert.deepEqual(f.events.filter(e => e.type === 'result').map(e => e.subtype), ['success', 'success']);
});

test('a mismatched command for a pending Minnow message remains a failure', async t => {
  const f = await fixture(t); f.ready(true);
  await f.run.send('Pending message');
  const response = await f.post({ hook_event_name: 'UserPromptSubmit', prompt: 'different command' });
  assert.equal((await response.json()).decision, 'block');
  assert.match((await f.waitResult()).error, /submitted command did not match/);
});

test('rate-limit failure is recorded without inventing a percentage or successful completion', async t => {
  const f = await fixture(t); await f.begin();
  await f.post({ hook_event_name: 'StopFailure', error: 'rate_limit', error_details: 'Allowance exhausted.' });
  assert.match((await f.waitResult()).error, /Allowance exhausted/);
  assert.deepEqual(f.events.find(e => e.type === 'rate_limit_event').rate_limit_info, { status: 'rejected' });
});

test('an unexpected zero exit is a failure; intentional cancellation closes the PTY and hook listener', async t => {
  const f = await fixture(t); await f.begin(); f.exit(0);
  assert.equal((await f.waitResult()).is_error, true);
  const second = await fixture(t); await second.begin(); await second.run.stop();
  assert.equal((await second.run.done).code, 1);
  assert.equal(second.events.some(e => e.type === 'result' && e.subtype === 'success'), false);
  await assert.rejects(second.post({ hook_event_name: 'Stop' }));
});

test('cancellation releases a tool response still streaming and a cancelled startup never spawns', async t => {
  const f = await fixture(t); await f.begin();
  const pending = assert.rejects(f.run.beforeHandoff({ function: { name: 'ping', arguments: '{}' } }), /closed/);
  await f.run.stop(); await pending;
  const controller = new AbortController(); controller.abort();
  await assert.rejects(openClaudeInteractive({}, { signal: controller.signal, spawnPty() { assert.fail('must not spawn'); } }), /abort/i);
});

test('startup trust acceptance is limited to the exact private directory', async t => {
  const f = await fixture(t);
  f.data('Accessing workspace: other-folder\nNo, exit\nYes, I trust this folder');
  await delay(450); assert.equal(f.commands.length, 0);
  f.data(`Accessing workspace: ${f.cwd}\nNo, exit\nYes, I trust this folder`);
  const deadline = performance.now() + 5_000;
  while (f.commands.length < 2 && performance.now() < deadline) await delay(20);
  assert.deepEqual(f.commands, ['\x1b[B', '\r\n']);
});

test('transcript reader preserves split UTF-8 records and rejects shrinkage', async t => {
  const f = await fixture(t), reader = createInteractiveTranscript([f.file]);
  const row = Buffer.from(JSON.stringify(f.row('split', [{ type: 'text', text: '🌊' }])) + '\n');
  const split = row.indexOf(Buffer.from('🌊')) + 1;
  await fs.writeFile(f.file, row.subarray(0, split));
  assert.equal((await reader.read()).messages.size, 0);
  await fs.appendFile(f.file, row.subarray(split));
  assert.equal((await reader.read()).messages.get('split').content[0].text, '🌊');
  await fs.writeFile(f.file, '');
  await assert.rejects(reader.read(), /verification/);
});

test('private MCP prompt delivery is authenticated, single use and supports images', async t => {
  const f = await fixture(t);
  const bridge = await createAgentCliBridge({ tools: [], tempDir: f.cwd, onCall() {}, interactive: true });
  t.after(() => bridge.close());
  const text = '/clear\n!do not execute\n' + 'long text '.repeat(10000);
  const command = bridge.queuePrompt([{ type: 'text', text }, { type: 'image', source: { media_type: 'image/png', data: 'aGVsbG8=' } }]);
  assert.match(command, /^\/mcp__minnow__message [a-f0-9]{32}$/);
  assert.throws(() => bridge.queuePrompt('overlap'), /not ready/);
  const url = new URL('/prompt', bridge.config.env.MINNOW_CLI_BRIDGE_URL);
  const body = JSON.stringify({ nonce: command.split(' ')[1] });
  assert.equal((await fetch(url, { method: 'POST', body })).status, 403);
  const headers = { authorization: `Bearer ${bridge.config.env.MINNOW_CLI_BRIDGE_TOKEN}` };
  const result = await fetch(url, { method: 'POST', headers, body }).then(r => r.json());
  assert.equal(result.messages[0].content.text, text);
  assert.deepEqual(result.messages[1].content, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' });
  assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 409);
});

test('a PTY that dies without reporting onExit still settles the session from the process table', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-interactive-lost-exit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = path.join(root, 'work'); await fs.mkdir(cwd);
  let ready, gone = false;
  const bridge = { ready: new Promise(resolve => { ready = resolve; }), queuePrompt: () => `/mcp__minnow__message ${'a'.repeat(32)}` };
  // node-pty on Windows: kill() and process death never reach onExit.
  const run = await openClaudeInteractive({ command: 'fake-claude', args: [], cwd, env: {}, transport: 'claude-interactive' }, {
    bridge, nativeId: randomUUID(), configRoot: path.join(root, 'config'), exitWatchMs: 20,
    isPidAlive: () => !gone,
    spawnPty: () => ({ pid: 0, onData: () => {}, onExit: () => {},
      write() {}, kill() {} }),
  });
  t.after(() => run.stop());
  const events = [];
  run.child.stdout.on('data', chunk => { for (const line of chunk.toString().trim().split('\n')) events.push(JSON.parse(line)); });
  ready(true);
  await run.send('Work on it.');
  gone = true;
  const exit = await Promise.race([run.done, delay(2000).then(() => null)]);
  assert.ok(exit, 'done must settle once the process is gone');
  assert.equal(run.child.exitCode, 1);
  assert.ok(events.some(e => e.type === 'result' && e.is_error && /ended without reporting an exit/.test(e.error)),
    'an in-flight turn learns its CLI is gone');
});

test('stop confirms a silent PTY exit instead of leaving done pending', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-interactive-stop-exit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = path.join(root, 'work'); await fs.mkdir(cwd);
  let killed = false;
  const bridge = { ready: Promise.resolve(true), queuePrompt: () => `/mcp__minnow__message ${'a'.repeat(32)}` };
  const run = await openClaudeInteractive({ command: 'fake-claude', args: [], cwd, env: {}, transport: 'claude-interactive' }, {
    bridge, nativeId: randomUUID(), configRoot: path.join(root, 'config'), exitWatchMs: 60_000,
    isPidAlive: () => !killed,
    spawnPty: () => ({ pid: 0, onData: () => {}, onExit: () => {}, write() {}, kill() { killed = true; } }),
  });
  await run.stop();
  assert.equal(killed, true);
  assert.ok(await Promise.race([run.done.then(() => true), delay(500).then(() => false)]), 'stop must settle done');
});
