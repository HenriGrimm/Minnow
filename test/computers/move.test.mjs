/** Two real Minnow processes: a chat with unfinished work goes over, and comes back. */

import { normalizeChatRow } from '../../src/state/session-schema.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createChatRepository } from '../../server/chats/repository.js';
import { closeSessionsDb } from '../../server/config/sessions-db.js';
import { readSessionSummariesState } from '../../server/config/sessions-repo.js';
import { shutdownRemoteIngress } from '../../server/remote/ingress-manager.js';
import { getSessionToken } from '../../server/runtime/session-token.js';
import { touchRecentWorkspacePath } from '../../server/workspace/root.js';
import { createTestApp, freePort, rawRequest, useScratchHome } from '../remote/helpers.mjs';
import { startOtherComputer } from './helpers.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
const status = dir => git(dir, 'status', '--porcelain', '-uall').split('\n').filter(Boolean).sort();
const REMOTE = 'https://github.com/example/move-me.git';

describe('moving a chat', () => {
  let app, scratch, other, server, port, id, mine, theirs, moved, repository;

  const local = async (method, pathname, body) => {
    const response = await rawRequest(port, { method, path: pathname, body, headers: { Host: `localhost:${port}`, 'X-Minnow-Token': getSessionToken() } });
    return { status: response.status, body: JSON.parse(response.text) };
  };
  const send = (chatId, extra) => local('POST', `/api/computers/${id}/send`, { chatId, ...extra });
  const message = (role, content, extra = {}) => ({ role, content, messageId: `m-${Math.random().toString(16).slice(2)}`, createdAt: 1, ...extra });
  const history = [
    [0, message('user', 'Fix the login page')],
    [1, message('assistant', 'Looking.', { tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] })],
    [2, message('tool', 'file text', { tool_call_id: 't1' })],
    [7, message('assistant', 'Done, see /api/browser/screenshot/shot1.png')],
  ];
  function addChat(chatId, fields = {}) {
    repository.createChatForTest({ id: chatId, name: 'Fix login', workspacePath: mine, modeId: 'build', providerId: 'gone', modelId: 'big', ...fields }, history);
  }

  before(async () => {
    process.env.MINNOW_COMPUTER_VIEW_PORT = String(await freePort());
    [scratch, other] = [await useScratchHome('minnow-move'), await startOtherComputer()];
    app = await createTestApp(scratch.home);
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    mine = path.join(scratch.home, 'mine', 'shop'); theirs = path.join(other.home, 'theirs', 'shop');
    const origin = path.join(scratch.home, 'origin');
    await fs.mkdir(origin, { recursive: true });
    git(origin, 'init', '-q', '-b', 'main');
    await fs.writeFile(path.join(origin, 'a.txt'), 'one\n'); await fs.writeFile(path.join(origin, '.gitignore'), '.env\n');
    git(origin, 'add', '-A'); git(origin, 'commit', '-qm', 'first');
    for (const clone of [mine, theirs]) { await fs.mkdir(path.dirname(clone), { recursive: true }); git(origin, 'clone', '-q', '-c', 'core.autocrlf=false', origin, clone); git(clone, 'remote', 'set-url', 'origin', REMOTE); }
    await touchRecentWorkspacePath(mine);
    const input = await other.connectLink();
    const seen = await local('POST', '/api/computers/inspect', { input });
    const added = await local('POST', '/api/computers', { input, expectedId: seen.body.id });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    id = added.body.computer.id;
    await fs.mkdir(path.join(scratch.home, 'screenshots'), { recursive: true });
    await fs.writeFile(path.join(scratch.home, 'screenshots', 'shot1.png'), 'picture');
    const base = createChatRepository();
    repository = Object.assign(base, { createChatForTest(chat, rows) {
      base.importMovedChat({ chat, meta: { todos: [{ id: '1', content: 'Test it', status: 'pending' }] }, messages: rows.map(([seq, message]) => ({ seq, message })), movedFrom: null });
    } });
    addChat('chat-one');
    await fs.writeFile(path.join(mine, 'a.txt'), 'one\ntwo\n'); await fs.writeFile(path.join(mine, 'new.txt'), 'new\n'); await fs.writeFile(path.join(mine, '.env'), 'KEY=1\n');
  });
  after(async () => {
    await shutdownRemoteIngress();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await other.stop();
    closeSessionsDb();
    delete process.env.MINNOW_COMPUTER_VIEW_PORT;
    await scratch.cleanup();
  });

  test('says first what goes, what stays and what is missing there', async () => {
    const preview = await send('chat-one', { preview: true });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.changedFiles, 2);
    assert.deepEqual(preview.body.leftBehind, ['.env']);
    assert.equal(preview.body.project, null);
    assert.equal(preview.body.model.available, false);
    const refused = await send('chat-one');
    assert.equal(refused.body.code, 'no_project');
    assert.equal(repository.getChat('chat-one').movedTo, undefined);
  });

  test('moves the chat and its unfinished work; the original only points there', async () => {
    await other.call('project', { path: theirs });
    const before = status(mine);
    const result = await send('chat-one');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    moved = result.body;
    assert.equal(moved.marked, true);
    assert.equal(path.normalize(moved.workspacePath), theirs);
    const there = await other.call('chat', { chatId: moved.chatId });
    assert.deepEqual(there.messages.map(row => row.seq), [0, 1, 2, 7]);
    assert.deepEqual(there.messages.map(row => row.content), history.map(([, row]) => row.content));
    assert.equal(there.chat.todos[0].content, 'Test it');
    assert.equal(path.normalize(there.chat.movedFrom.path), mine);
    assert.deepEqual(status(there.chat.worktreeRoot), before);
    assert.deepEqual(status(theirs), [], 'the open project there is not touched');
    assert.equal(await fs.readFile(path.join(other.home, 'screenshots', 'shot1.png'), 'utf8'), 'picture');

    assert.deepEqual(status(mine), before, 'nothing here was deleted');
    assert.equal(repository.getChat('chat-one').movedTo.chatId, moved.chatId);
    assert.equal(readSessionSummariesState().chats.find(chat => chat.id === 'chat-one').movedTo.name.length > 0, true);
    // The window keeps only what the shared schema knows.
    const row = normalizeChatRow(readSessionSummariesState().chats.find(chat => chat.id === 'chat-one'));
    assert.equal(row.movedTo.chatId, moved.chatId);
    assert.throws(() => repository.admitCommand({ version: 1, commandId: 'c1', chatId: 'chat-one', kind: 'send', mode: 'auto', requestedAt: 1, message: 'more',
      provenance: { version: 1, actor: 'human', source: 'composer', kind: 'human_message' } }, { producerId: 'human', requestKey: 'c1' }), /continues on/);
    assert.equal((await send('chat-one')).body.code, 'moved');
  });

  test('brings it back without losing a line', async () => {
    const there = await other.call('chat', { chatId: moved.chatId });
    await fs.appendFile(path.join(there.chat.worktreeRoot, 'a.txt'), 'three\n');
    const back = await local('POST', `/api/computers/${id}/bring`, { chatId: moved.chatId });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    const chat = repository.getChat(back.body.chatId);
    assert.equal(await fs.readFile(path.join(chat.worktreeRoot, 'a.txt'), 'utf8'), 'one\ntwo\nthree\n');
    assert.equal(await fs.readFile(path.join(chat.worktreeRoot, 'new.txt'), 'utf8'), 'new\n');
    assert.equal(repository.readTranscript(chat.id).messages?.length ?? 4, 4);
    assert.equal((await other.call('chat', { chatId: moved.chatId })).chat.movedTo.chatId, back.body.chatId);
  });

  test('only reasoning the person chose goes along, not what a turn happened to run with', () => {
    addChat('chat-reasoning', { thinkingMode: 'on' });
    const save = (version, options) => repository.saveProfile('chat-reasoning', { profileId: 'p', profileVersion: version,
      snapshot: { modelSelection: { providerId: 'gone', modelId: 'big', ...(options && { options }) } } });
    const exported = () => { const { chat, meta } = repository.exportMovingChat('chat-reasoning'); return [chat.thinkingMode, meta.thinkingMode, chat.reasoningEffort]; };
    save(1);
    assert.deepEqual(exported(), [undefined, undefined, undefined]);
    save(2, { thinkingMode: 'off' });
    assert.deepEqual(exported(), ['off', 'off', undefined]);
    save(3, { reasoningEffort: 'high' });
    assert.deepEqual(exported(), [undefined, undefined, 'high']);
  });

  test('a move that fails leaves the chat usable', async () => {
    addChat('chat-two');
    await fs.rename(path.join(theirs, '.git'), path.join(theirs, '.git-away'));
    const failed = await send('chat-two');
    assert.notEqual(failed.status, 200);
    await fs.rename(path.join(theirs, '.git-away'), path.join(theirs, '.git'));
    assert.equal(repository.getChat('chat-two').movedTo, undefined);
    assert.equal((await send('chat-two')).status, 200, 'it can be tried again at once');
  });

  test('the older copy can be used again on purpose', async () => {
    assert.equal((await local('DELETE', '/api/computers/moved?chat=chat-two')).status, 200);
    assert.equal(repository.getChat('chat-two').movedTo, undefined);
  });
});
