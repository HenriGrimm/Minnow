import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createChatLiveBroker } from '../../server/chat-turns/live.js';
import { closeSessionsDb } from '../../server/config/sessions-db.js';
import { patchSessionState, readSessionSummariesState, writeWholeSessionState } from '../../server/config/sessions-repo.js';
import { readConfigJson, writeConfigJson } from '../../server/config/store.js';

let home, savedHome;
before(async () => {
  savedHome = process.env.MINNOW_HOME;
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-chat-settings-'));
  process.env.MINNOW_HOME = home;
  writeWholeSessionState({ version: 6, activeId: 'chat', groups: [], chats: [
    { id: 'chat', name: 'Draft', workspacePath: '/project', providerId: 'one', modelId: 'old', modeId: 'general',
      cliFastMode: true, history: [], updatedAt: 1000 },
  ] });
  await writeConfigJson('model-reasoning-defaults.json', { defaults: { 'two\u001fnew': 'high' } });
});
after(async () => {
  closeSessionsDb();
  if (savedHome === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = savedHome;
  await fs.rm(home, { recursive: true, force: true });
});

const saved = () => readSessionSummariesState().chats.find(chat => chat.id === 'chat');
function broker(turns = []) {
  const live = createChatLiveBroker({ turns: { list: () => turns, listLegacy: () => turns } });
  const events = [];
  live.subscribe('/project', event => events.push(event), 'phone');
  return { live, frames: () => events.filter(event => event.kind === 'frame').map(event => event.frame) };
}
let next = 0;
const configure = (live, patch) => live.submit({ id: `c${++next}`, chatId: 'chat', action: 'configure', patch }, 'phone');

test('a model picked with no window open is saved, remembered and shown on connected views', async () => {
  const { live, frames } = broker();
  const revision = readSessionSummariesState().revision;
  assert.deepEqual(await configure(live, { modelSelectValue: 'two\u001fnew' }), { id: 'phone:c1', ok: true, pending: false });
  const chat = saved();
  assert.deepEqual([chat.providerId, chat.modelId, chat.reasoningEffort, chat.cliFastMode], ['two', 'new', 'high', undefined]);
  assert.equal((await readConfigJson('default-model.json')).value, 'two\u001fnew');
  assert.equal(frames().at(-1).fields.modelId, 'new');
  assert.equal(frames().at(-1).running, false);
  assert.deepEqual(readSessionSummariesState({ sinceRevision: revision }).chats.map(row => row.id), ['chat'], 'other windows see it as a change');
});

test('name, mode, speed, pin and archive are saved, and pin and archive keep the chat in place', async () => {
  const { live, frames } = broker();
  await configure(live, { name: '  Renamed ' });
  await configure(live, { modeId: 'plan' });
  await configure(live, { cliFastMode: { enabled: true, modelKey: 'two\u001fnew' } });
  const { updatedAt } = saved();
  await configure(live, { pinned: true });
  await configure(live, { archived: true });
  const chat = saved();
  assert.deepEqual([chat.name, chat.modeId, chat.cliFastMode, chat.updatedAt], ['Renamed', 'plan', true, updatedAt]);
  assert.ok(chat.pinnedAt > 0 && chat.archivedAt > 0);
  await configure(live, { pinned: false });
  assert.equal(saved().pinnedAt, undefined);
  assert.equal(frames().at(-1).fields.pinnedAt, null, 'null clears the field on a view');
});

test('invalid settings, a stale speed change and an unknown chat are refused without a write', async () => {
  const { live } = broker();
  const { revision } = readSessionSummariesState();
  for (const patch of [undefined, {}, { modeId: 'other' }, { pinned: 'yes' }, { workspacePath: '/elsewhere' }, { modelSelectValue: ' ' }]) {
    await assert.rejects(configure(live, patch), error => error.status === 400);
  }
  await assert.rejects(configure(live, { cliFastMode: { enabled: true, modelKey: 'one\u001fold' } }), /model changed/);
  await assert.rejects(live.submit({ id: 'gone', chatId: 'gone', action: 'configure', patch: { pinned: true } }, 'phone'), error => error.status === 404);
  assert.equal(readSessionSummariesState().revision, revision);
});

test('an open window still applies its own chats, and a running chat is never changed behind its owner', async () => {
  const open = broker();
  const sent = [];
  open.live.register('pc', '/project', event => sent.push(event));
  assert.equal((await configure(open.live, { pinned: true })).pending, true);
  assert.equal(sent.at(-1).command.action, 'configure');
  await assert.rejects(configure(broker([{ chatId: 'chat', ownerId: 'owner' }]).live, { pinned: true }), error => error.status === 503);
});

test('a retry of the same change is applied once', async () => {
  const { live } = broker();
  const command = { id: 'same', chatId: 'chat', action: 'configure', patch: { name: 'Once' } };
  await live.submit(command, 'phone');
  const { revision } = readSessionSummariesState();
  assert.equal((await live.submit(command, 'phone')).ok, true);
  assert.equal(readSessionSummariesState().revision, revision);
});

test('a save composed before the change does not overwrite it', async () => {
  const before = readSessionSummariesState();
  await configure(broker().live, { name: 'From the other computer' });
  assert.throws(() => patchSessionState({ chats: [{ ...saved(), name: 'Stale' }], chatBaseRevisions: before.chatRevisions }), error => error.statusCode === 409);
  assert.equal(saved().name, 'From the other computer');
});
