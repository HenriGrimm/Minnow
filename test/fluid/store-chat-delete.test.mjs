/**
 * Deleting a chat row removes its Fluid recordings through the real sessions
 * database: `deleteChatRows` schedules the cleanup, which runs only after the
 * row is gone.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-fluid-chat-delete-'));
process.env.MINNOW_HOME = home;

const { closeSessionsDb } = await import('../../server/config/sessions-db.js');
const { patchSessionState } = await import('../../server/config/sessions-repo.js');
const store = await import('../../server/fluid/store.js');

const SOURCE = { kind: 'tab', label: 'Docs tab', width: 1440, height: 900 };

function chat(id) {
  return {
    id, name: id, workspacePath: '', modelId: '', modeId: 'general', history: [],
    lastStats: null, modelInfo: {}, updatedAt: 1_700_000_000_000, lastMessageAt: 1_700_000_000_000,
  };
}

after(() => {
  closeSessionsDb();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('fluid chat delete hook', () => {
  test('the default lookup sees real chat rows, and a delete takes the recordings with it', async () => {
    patchSessionState({ chats: [chat('keep'), chat('drop')] });
    assert.equal(await store.fluidChatExists('drop'), true);
    assert.equal(await store.fluidChatExists('never-made'), false);

    const dropped = await store.createClip({ chatId: 'drop', source: SOURCE, detail: 'standard' });
    const kept = await store.createClip({ chatId: 'keep', source: SOURCE, detail: 'standard' });
    await store.patchClip(dropped.clipId, { state: 'ready' });
    await store.markClipSent(dropped.clipId);

    patchSessionState({ deleteChatIds: ['drop'] });
    for (let i = 0; i < 100 && await store.readClipManifest(dropped.clipId); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(await store.readClipManifest(dropped.clipId), null);
    assert.ok(await store.readClipManifest(kept.clipId));
    await assert.rejects(store.createClip({ chatId: 'drop', source: SOURCE, detail: 'standard' }), { code: 'chat_not_found' });
  });
});
