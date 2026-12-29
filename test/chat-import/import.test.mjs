/** Chats of Claude Code and Codex, as those apps save them, become Minnow chats. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import zlib from 'node:zlib';
import { createChatImportMiddleware } from '../../server/chat-import/routes.js';
import { importChatFile, importChats, listImportableChats } from '../../server/chat-import/index.js';
import { createChatRepository } from '../../server/chats/repository.js';
import { closeSessionsDb } from '../../server/config/sessions-db.js';
import { readConfigJson } from '../../server/config/store.js';
import { useScratchHome } from '../remote/helpers.mjs';

const CLAUDE_ID = '11111111-1111-4111-8111-111111111111';
const CODEX_ID = '22222222-2222-4222-8222-222222222222';
const PACKED_ID = '33333333-3333-4333-8333-333333333333';
const at = minute => new Date(Date.UTC(2026, 0, 5, 9, minute)).toISOString();
const jsonl = rows => `${rows.map(row => JSON.stringify(row)).join('\n')}\n`;

let scratch, project, claudeDir;
const saved = {};

async function put(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  return file;
}

/** One Claude Code record. Each follows the last one unless told otherwise. */
function claudeChat(cwd) {
  let last = null, count = 0;
  const rows = [];
  const add = (type, content, extra = {}) => {
    const uuid = `u${count += 1}`;
    rows.push({ parentUuid: last, isSidechain: false, type, uuid, timestamp: at(count), cwd, sessionId: CLAUDE_ID,
      message: { role: type, content, ...(type === 'assistant' ? { id: extra.reply ?? `reply-${count}`, model: 'claude-test' } : {}) }, ...extra });
    last = uuid;
    return uuid;
  };
  return { rows, add, from: uuid => { last = uuid; } };
}

const codexRow = (type, payload, minute, extra = {}) => ({ timestamp: at(minute), type, payload, ...extra });
const said = (role, text) => ({ type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });

before(async () => {
  scratch = await useScratchHome('minnow-chat-import');
  project = path.join(scratch.home, 'work', 'shop');
  claudeDir = path.join(scratch.home, 'claude');
  await fs.mkdir(project, { recursive: true });
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) saved[key] = process.env[key];
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.CODEX_HOME = path.join(scratch.home, 'codex');
});

after(async () => {
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  closeSessionsDb();
  await scratch.cleanup();
});

const options = () => ({ workspacePath: project, providerId: 'p', modelId: 'm' });
const transcript = chatId => createChatRepository().readTranscript(chatId);
const brief = messages => messages.map(row => row.role === 'tool' ? `tool: ${row.content}` : row.tool_calls
  ? `${row.role}: ${row.content ?? ''} [${row.tool_calls.map(call => `${call.function.name} ${call.function.arguments}`).join(', ')}]` : `${row.role}: ${row.content ?? row.summaryText}`);

test('a Claude Code chat keeps the branch in use, its tools and its title', async () => {
  const chat = claudeChat(project);
  const start = chat.add('user', 'Look at the cart <system-reminder>be brief</system-reminder>');
  chat.add('assistant', [{ type: 'text', text: 'This answer was replaced.' }]);
  chat.from(start);
  chat.add('assistant', [{ type: 'thinking', thinking: 'private' }], { reply: 'r1' });
  chat.add('assistant', [{ type: 'text', text: 'Reading it.' }], { reply: 'r1' });
  chat.add('assistant', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: path.join(project, 'cart.js') } }], { reply: 'r1' });
  chat.add('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'let total' }]);
  chat.add('assistant', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } }, { type: 'tool_use', id: 't3', name: 'TodoWrite', input: { todos: [] } }]);
  chat.add('user', [{ type: 'tool_result', tool_use_id: 't2', content: 'Exit code 2\nfailed', is_error: true }, { type: 'tool_result', tool_use_id: 't3', content: 'ok' }]);
  chat.add('assistant', [{ type: 'tool_use', id: 't4', name: 'Bash', input: { command: 'sleep 9' } }]);
  chat.add('user', 'A note from Claude Code', { isMeta: true });
  chat.add('user', [{ type: 'text', text: 'Stop there.' }, { type: 'image', source: {} }]);
  await put(path.join(claudeDir, 'projects', '-shop', `${CLAUDE_ID}.jsonl`), jsonl([...chat.rows, { type: 'custom-title', customTitle: 'Cart total', sessionId: CLAUDE_ID }]));

  const listed = await listImportableChats(project);
  assert.deepEqual(listed.map(row => [row.id, row.title, row.inProject, row.chatId]), [[`claude:${CLAUDE_ID}`, 'Cart total', true, undefined]]);
  const [result] = await importChats([`claude:${CLAUDE_ID}`], options());
  assert.equal(result.title, 'Cart total');
  assert.deepEqual(brief(transcript(result.chatId).messages), [
    'user: Look at the cart',
    'assistant: Reading it. [read_file {"path":"cart.js"}]',
    'tool: let total',
    'assistant:  [execute_command {"command":"npm test"}]',
    'tool: npm test (exit 2)\n\nstdout:\nfailed',
    'assistant:  [execute_command {"command":"sleep 9"}]',
    'tool: No result was saved in the original chat.',
    'user: Stop there.\n\n[Image not imported]',
  ]);

  const chatRow = createChatRepository().getChat(result.chatId);
  assert.equal(path.normalize(chatRow.workspacePath), project);
  assert.equal(createChatRepository().getActivity(result.chatId).unread, false);
  assert.equal(chatRow.lastMessageAt, Date.parse(at(chat.rows.length)), 'it keeps its place in time');
  assert.equal((await listImportableChats(project))[0].chatId, result.chatId, 'the list offers the imported chat');
});

test('a Codex chat keeps its summary in place of what it covered', async () => {
  const rows = [
    codexRow('session_meta', { id: CODEX_ID, cwd: path.join(scratch.home, 'work', 'other') }, 0),
    codexRow('response_item', said('user', '<environment_context>\n<cwd>x</cwd>\n</environment_context>'), 1),
    codexRow('response_item', said('user', 'Add a search box'), 2),
    codexRow('response_item', { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: '{"cmd":"ls"}' }, 3),
    codexRow('response_item', { type: 'function_call_output', call_id: 'c1', output: 'Wall time: 1 seconds\nProcess exited with code 0\nOutput:\napp.js' }, 3),
    codexRow('response_item', said('assistant', 'Added.'), 4),
    codexRow('compacted', { message: 'Another language model started to solve this problem and so on, use it in your own analysis:\nThe search box is in app.js.' }, 5),
    codexRow('response_item', said('user', 'Now style it'), 6),
    codexRow('response_item', said('assistant', 'Styled.'), 7),
  ];
  await put(path.join(process.env.CODEX_HOME, 'sessions', '2026', '01', '05', `rollout-2026-01-05T09-00-00-${CODEX_ID}.jsonl`), jsonl(rows));
  await put(path.join(process.env.CODEX_HOME, 'session_index.jsonl'), jsonl([{ id: CODEX_ID, thread_name: 'Search box' }]));

  const row = (await listImportableChats(project)).find(chat => chat.source === 'codex');
  assert.deepEqual([row.title, row.inProject], ['Search box', false]);
  const [{ chatId }] = await importChats([row.id], options());
  const { messages, compaction } = transcript(chatId);
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'tool', 'assistant', 'context', 'user', 'assistant']);
  assert.equal(messages[2].content, 'ls (exit 0)\n\nstdout:\napp.js');
  assert.equal(messages[4].importedFrom, 'Codex');
  assert.equal(messages[4].droppedTurns, 1);
  assert.equal(compaction.foldThroughRow, 3);
  assert.match(compaction.summary, /\[Summary from before this chat was imported\]\nThe search box is in app\.js\./);
});

test('packed Codex files are read, and the turns Minnow ran itself are not offered', { skip: !zlib.zstdCompressSync }, async () => {
  const chat = (id, cwd, text) => jsonl([codexRow('session_meta', { id, cwd }, 0), codexRow('response_item', said('user', text), 1)]);
  const dir = path.join(process.env.CODEX_HOME, 'archived_sessions');
  await put(path.join(dir, `rollout-2026-01-01T09-00-00-${PACKED_ID}.jsonl.zst`), zlib.zstdCompressSync(chat(PACKED_ID, project, 'Packed question')));
  const own = PACKED_ID.replaceAll('3', '4');
  await put(path.join(dir, `rollout-2026-01-01T09-00-00-${own}.jsonl`), chat(own, path.join(scratch.home, 'cli-sessions', 'x'), 'From Minnow'));
  const listed = await listImportableChats(project);
  assert.equal(listed.find(row => row.id === `codex:${PACKED_ID}`)?.title, 'Packed question');
  assert.equal(listed.some(row => row.id === `codex:${own}`), false);
});

test('a chat written down for Minnow keeps every message and adds its summary', async () => {
  const file = await put(path.join(scratch.home, 'minnow-chat.jsonl'), jsonl([
    { type: 'minnow-chat', version: 1, title: 'Garden shop', source: 'Claude project' },
    { type: 'summary', text: 'Prices include tax.' },
    { type: 'message', role: 'user', text: 'Plan the delivery page', at: at(1) },
    { type: 'message', role: 'assistant', text: 'It needs the zones first.', at: at(2) },
  ]));
  const { chatId, title } = await importChatFile(file, options());
  const { messages, compaction } = transcript(chatId);
  assert.equal(title, 'Garden shop');
  assert.deepEqual(messages.map(message => message.role), ['context', 'user', 'assistant']);
  assert.equal(compaction.foldThroughRow, -1, 'nothing is folded');
  assert.match(compaction.summary, /Prices include tax\./);
  await assert.rejects(importChatFile(await put(path.join(scratch.home, 'other.jsonl'), '{"a":1}\n'), options()), /does not recognize/);
});

test('one missing chat does not stop the rest', async () => {
  const results = await importChats([`claude:${CLAUDE_ID}`, 'claude:gone'], options());
  assert.ok(results[0].chatId);
  assert.match(results[1].error, /no longer/);
});

test('only the person at this computer can read its other apps', async () => {
  const middleware = createChatImportMiddleware();
  let kind = 'device';
  const server = http.createServer((req, res) => { req.minnowAuth = { kind }; void middleware(req, res, () => { res.statusCode = 404; res.end(); }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/chat-import/`;
  const headers = { Connection: 'close' };
  try {
    for (const [method, route] of [['GET', 'chats'], ['POST', 'chats'], ['POST', 'file'], ['POST', 'linked'], ['PUT', 'linked']]) {
      assert.equal((await fetch(url + route, { method, headers })).status, 403, `${method} ${route}`);
    }
    kind = 'host';
    assert.equal((await fetch(`${url}chats`, { headers })).status, 200);
    assert.equal((await fetch(`${url}chats`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{"ids":[]}' })).status, 400);
    const setShown = body => fetch(`${url}linked`, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body });
    assert.equal((await setShown('{}')).status, 400);
    assert.equal((await setShown('{"enabled":true}')).status, 200);
    assert.equal((await readConfigJson('config.json')).showOtherAppChats, true);
    const upload = await fetch(`${url}file`, { method: 'POST', headers, body: 'not a chat' });
    assert.equal(upload.status, 400);
    assert.match((await upload.json()).error, /does not recognize/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
