/** Chats of Claude Code and Codex shown in Minnow stay one conversation in both places. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { SOURCES } from '../../server/chat-import/index.js';
import { createLinkedChats, toTurns } from '../../server/chat-import/linked.js';
import { createChatRepository } from '../../server/chats/repository.js';
import { closeSessionsDb } from '../../server/config/sessions-db.js';
import { readConfigJson, writeConfigJson } from '../../server/config/store.js';
import { useScratchHome } from '../remote/helpers.mjs';

const jsonl = rows => `${rows.map(row => JSON.stringify(row)).join('\n')}\n`;
const now = Date.now();
const at = minute => new Date(now - 3_600_000 + minute * 60_000).toISOString();
const saved = {};
let scratch, project, repository, linked, open, kicked, sessions = 0;

before(async () => {
  scratch = await useScratchHome('minnow-linked-chats');
  project = path.join(scratch.home, 'work', 'shop');
  await fs.mkdir(project, { recursive: true });
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) saved[key] = process.env[key];
});

beforeEach(async () => {
  // Every test has its own chats in the other apps.
  sessions += 1;
  process.env.CLAUDE_CONFIG_DIR = path.join(scratch.home, `claude-${sessions}`);
  process.env.CODEX_HOME = path.join(scratch.home, `codex-${sessions}`);
  open = { claude: new Map(), codex: new Map() };
  kicked = [];
  repository = createChatRepository();
  linked = service();
});

afterEach(() => { linked.dispose(); for (const { chatId } of repository.listLinkedChats()) { repository.unlinkChat(chatId); } });

after(async () => {
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  closeSessionsDb();
  await scratch.cleanup();
});

const service = () => createLinkedChats({ repository, onChange: () => {}, kick: chatId => kicked.push(chatId),
  sources: Object.fromEntries(Object.entries(SOURCES).map(([id, app]) => [id, { ...app, openSessions: async () => open[id] }])) });

const uuid = kind => `${String(sessions).padStart(8, '0')}-0000-4000-8000-${kind.padStart(12, '0')}`;

/** A chat file of Claude Code. `say` adds a turn at the end, like a window there would. */
async function claudeChat() {
  const id = uuid('c1'), file = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-shop', `${id}.jsonl`);
  let last = null, count = 0;
  const add = (role, content) => {
    const row = { parentUuid: last, isSidechain: false, type: role, uuid: `u${count += 1}`, timestamp: at(count), cwd: project, sessionId: id, version: '2.1.358', entrypoint: 'cli',
      message: { role, content, ...(role === 'assistant' ? { id: `reply-${count}`, model: 'claude-test', stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 5 } } : {}) } };
    last = row.uuid;
    return row;
  };
  const turn = (question, answer) => [add('user', question), ...(answer ? [add('assistant', [{ type: 'text', text: answer }])] : [])];
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, jsonl(turn('Add a cart', 'Added.')));
  return { id, file, say: async (question, answer) => {
    const rows = (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    last = rows.findLast(row => row.uuid).uuid;
    await fs.appendFile(file, jsonl(turn(question, answer)));
  }, rewindTo: async uuid => { last = uuid; }, append: (...args) => fs.appendFile(file, jsonl(turn(...args))) };
}

async function codexChat() {
  const id = uuid('d1'), file = path.join(process.env.CODEX_HOME, 'sessions', '2026', '01', '05', `rollout-2026-01-05T09-00-00-${id}.jsonl`);
  const said = (role, text) => ({ type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, jsonl([
    { timestamp: at(1), ordinal: 1, type: 'session_meta', payload: { id, cwd: project, source: 'cli' } },
    { timestamp: at(2), ordinal: 2, type: 'event_msg', payload: { type: 'task_started', turn_id: 't' } },
    { timestamp: at(2), ordinal: 3, type: 'response_item', payload: said('user', 'Add a cart') },
    { timestamp: at(3), ordinal: 4, type: 'response_item', payload: said('assistant', 'Added.') },
    { timestamp: at(3), ordinal: 5, type: 'event_msg', payload: { type: 'task_complete', turn_id: 't' } },
  ]));
  return { id, file };
}

const shown = () => repository.listLinkedChats();
const texts = chatId => repository.readTranscript(chatId).messages.map(row => row.content);
const inApp = async (source, file) => (await SOURCES[source].read(file)).messages.map(row => row.content);
let written = 0;
/** What a finished turn in Minnow leaves in the chat. */
const sayHere = (chatId, question, answer) => repository.updateLinkedChat({ chatId, link: {}, append: [
  { role: 'user', content: question, messageId: `here-${written += 1}`, createdAt: Date.now() }, { role: 'assistant', content: answer, messageId: `here-${written += 1}`, createdAt: Date.now() }] });

for (const [source, make] of [['claude', claudeChat], ['codex', codexChat]]) {
  test(`${source}: the chat shows up once, and a reply from here is added to it`, async () => {
    const chat = await make();
    const { chats } = await linked.refresh(project);
    const [{ chatId, name }] = shown();
    assert.equal(shown().length, 1);
    assert.equal(name, 'Add a cart');
    assert.deepEqual(chats[chatId], { state: 'closed', held: false, waiting: false });
    assert.equal(repository.getActivity(chatId).unread ?? false, false);

    const before = await fs.readFile(chat.file, 'utf8');
    sayHere(chatId, 'Now a total', 'Total added.');
    await linked.sync(chatId, { fresh: true });
    const after = await fs.readFile(chat.file, 'utf8');
    assert.ok(after.startsWith(before) && after.length > before.length, 'what was there is untouched');
    assert.deepEqual(await inApp(source, chat.file), ['Add a cart', 'Added.', 'Now a total', 'Total added.']);
    // What was added there does not come back as something new.
    await linked.sync(chatId, { fresh: true });
    await linked.refresh(project);
    assert.deepEqual(texts(chatId), ['Add a cart', 'Added.', 'Now a total', 'Total added.']);
    assert.equal(await fs.readFile(chat.file, 'utf8'), after);
    assert.equal(shown().length, 1);
  });

  test(`${source}: a reply waits here while the chat is open there`, async () => {
    const chat = await make();
    await linked.refresh(project);
    const [{ chatId }] = shown(), before = await fs.readFile(chat.file, 'utf8');
    open[source].set(chat.id, {});
    sayHere(chatId, 'Now a total', 'Total added.');
    await linked.sync(chatId, { fresh: true });
    assert.equal(await fs.readFile(chat.file, 'utf8'), before);
    assert.deepEqual((await linked.refresh(project)).chats[chatId], { state: 'open', held: false, waiting: true });
    open[source].clear();
    await linked.sync(chatId, { fresh: true });
    assert.deepEqual(await inApp(source, chat.file), ['Add a cart', 'Added.', 'Now a total', 'Total added.']);
  });
}

test('what is said there appears here, and a message from here waits until it is done', async () => {
  const chat = await claudeChat();
  await linked.refresh(project);
  const [{ chatId }] = shown();
  await chat.say('And a discount');
  open.claude.set(chat.id, { working: true });
  assert.equal(await linked.beforeTurn(chatId), false);
  assert.deepEqual(texts(chatId), ['Add a cart', 'Added.', 'And a discount']);
  const { chats } = await linked.refresh(project);
  assert.deepEqual([chats[chatId].state, chats[chatId].held], ['working', true]);
  await fs.appendFile(chat.file, '');
  await chat.say('One more', 'Done.');
  open.claude.set(chat.id, { working: false });
  assert.equal(await linked.beforeTurn(chatId), true);
  assert.deepEqual(texts(chatId), ['Add a cart', 'Added.', 'And a discount', 'One more', 'Done.']);
});

test('going back in Claude Code goes back here, and keeps a reply that is not there yet', async () => {
  const chat = await claudeChat();
  await chat.say('A wrong turn', 'Oops.');
  await linked.refresh(project);
  const [{ chatId }] = shown();
  open.claude.set(chat.id, { working: false });
  sayHere(chatId, 'From here', 'Answer from here.');
  await chat.rewindTo('u2');
  await chat.append('A better turn', 'Right.');
  await linked.sync(chatId, { fresh: true });
  assert.deepEqual(texts(chatId), ['Add a cart', 'Added.', 'A better turn', 'Right.', 'From here', 'Answer from here.']);
});

test('a chat deleted here does not come back, and stays in the other app', async () => {
  const chat = await claudeChat();
  await linked.refresh(project);
  const [{ chatId }] = shown(), before = await fs.readFile(chat.file, 'utf8');
  repository.getDatabase().prepare('DELETE FROM chats WHERE id=?').run(chatId);
  linked.dispose(); linked = service();
  await linked.refresh(project);
  assert.equal(shown().length, 0);
  assert.equal(await fs.readFile(chat.file, 'utf8'), before);
});

test('changing an earlier message here makes a copy, and the original is shown again', async () => {
  const chat = await claudeChat();
  await chat.say('A second question', 'A second answer.');
  await linked.refresh(project);
  const [{ chatId }] = shown(), before = await fs.readFile(chat.file, 'utf8');
  repository.rewriteHistory({ chatId, index: 2, expectedHistoryDigest: repository.getChat(chatId).historyDigest });
  assert.equal(repository.getChat(chatId).linked ?? undefined, undefined);
  linked.dispose(); linked = service();
  await linked.refresh(project);
  assert.equal(shown().length, 1);
  assert.notEqual(shown()[0].chatId, chatId);
  assert.deepEqual(texts(chatId), ['Add a cart', 'Added.']);
  assert.equal(await fs.readFile(chat.file, 'utf8'), before);
});

test('going back on a reply that is only here keeps the chat linked', async () => {
  const chat = await claudeChat();
  await linked.refresh(project);
  const [{ chatId }] = shown();
  open.claude.set(chat.id, { working: false });
  sayHere(chatId, 'Only here', 'Yes.');
  repository.rewriteHistory({ chatId, index: 2, expectedHistoryDigest: repository.getChat(chatId).historyDigest });
  assert.equal(shown().length, 1);
  open.claude.clear();
  await chat.say('Next', 'Sure.');
  await linked.sync(chatId, { fresh: true });
  assert.deepEqual(texts(chatId), ['Add a cart', 'Added.', 'Next', 'Sure.']);
});

test('a name given here stays when the other app names the chat', async () => {
  const chat = await claudeChat();
  await linked.refresh(project);
  const [{ chatId }] = shown();
  const title = async customTitle => { await fs.appendFile(chat.file, jsonl([{ type: 'custom-title', customTitle, sessionId: chat.id }])); await linked.sync(chatId, { fresh: true }); };
  await title('Cart');
  assert.equal(repository.getChat(chatId).name, 'Cart');
  repository.getDatabase().prepare('UPDATE chats SET name=? WHERE id=?').run('My cart', chatId);
  await title('Cart and total');
  assert.equal(repository.getChat(chatId).name, 'My cart');
});

test('switched off, chats that were only shown go away and nothing new appears', async () => {
  await claudeChat();
  await linked.refresh(project);
  const [{ chatId }] = shown(), config = await readConfigJson('config.json').catch(() => ({}));
  assert.deepEqual(linked.removeAll(), [chatId]);
  repository.getDatabase().prepare('DELETE FROM chats WHERE id=?').run(chatId);
  await writeConfigJson('config.json', { ...config, showOtherAppChats: false });
  assert.deepEqual(await linked.refresh(project), { enabled: false, chats: {} });
  assert.equal(shown().length, 0);
  await writeConfigJson('config.json', { ...config, showOtherAppChats: true });
  await linked.refresh(project);
  assert.equal(shown().length, 1);
});

test('chats of another project and chats run by a script stay out', async () => {
  const chat = await claudeChat();
  const rows = (await fs.readFile(chat.file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const other = uuid('c2'), script = uuid('c3'), dir = path.dirname(chat.file);
  await fs.writeFile(path.join(dir, `${other}.jsonl`), jsonl(rows.map(row => ({ ...row, sessionId: other, cwd: path.join(scratch.home, 'elsewhere') }))));
  await fs.writeFile(path.join(dir, `${script}.jsonl`), jsonl(rows.map(row => ({ ...row, sessionId: script, entrypoint: 'sdk-cli' }))));
  await linked.refresh(project);
  assert.deepEqual(shown().map(row => row.linked.sessionId), [chat.id]);
});

test('tools and pictures go along with a turn, hidden notes do not', () => {
  const turns = toTurns([
    { role: 'user', content: 'Look', images: [{ dataUrl: 'data:image/png;base64,AA' }], createdAt: 1 },
    { role: 'user', content: 'internal', hiddenFromTranscript: true },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call:1', function: { name: 'read_file', arguments: '{"path":"a"}' } }, { id: 'call:2', function: { name: 'read_file', arguments: 'broken' } }], createdAt: 2 },
    { role: 'tool', tool_call_id: 'call:1', content: 'hi' },
    { role: 'assistant', content: 'It says hi.', createdAt: 3 },
  ]);
  assert.deepEqual(turns, [
    { role: 'user', text: 'Look', images: ['data:image/png;base64,AA'], at: 1 },
    { role: 'assistant', text: '', at: 2, calls: [{ id: 'call_1', name: 'read_file', args: { path: 'a' }, result: 'hi' }, { id: 'call_2', name: 'read_file', args: {}, result: 'No result was saved.' }] },
    { role: 'assistant', text: 'It says hi.', at: 3, calls: [] },
  ]);
});
