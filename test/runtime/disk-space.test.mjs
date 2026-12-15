/**
 * Every free-space check reads `bavail` (what this user may write), not
 * `bfree`, which also counts blocks the filesystem keeps back for root.
 */

import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { after, afterEach, before, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { closeSessionsDb, getSessionsDb } from '../../server/config/sessions-db.js';
import { writeWholeSessionState } from '../../server/config/sessions-repo.js';
import { snapshotSessionsDb } from '../../server/config/sessions-snapshot.js';
import { resetVoiceDownloadsForTests, startVoiceDownload } from '../../server/voice/download.js';
import { useScratchHome } from '../helpers/scratch-home.mjs';

const GB = 1024 ** 3;
const previousStatfs = fsp.statfs;
const previousFetch = globalThis.fetch;
let scratch;

/** A volume with plenty of blocks free in total but almost none this user may write. */
function rootReservedDisk(availBytes) {
  fsp.statfs = async () => ({ type: 0, bsize: 4096, blocks: 1e9, bfree: Math.floor(100 * GB / 4096), bavail: Math.floor(availBytes / 4096), files: 0, ffree: 0 });
  syncBuiltinESMExports();
}

before(() => {
  scratch = useScratchHome('disk-space-');
  resetMinnowHomeCache();
});

afterEach(async () => {
  fsp.statfs = previousStatfs;
  syncBuiltinESMExports();
  globalThis.fetch = previousFetch;
  await resetVoiceDownloadsForTests();
});

after(async () => {
  closeSessionsDb();
  scratch.restore();
  resetMinnowHomeCache();
  await fsp.rm(scratch.home, { recursive: true, force: true, maxRetries: 3 });
});

test('a voice model larger than the space this user may write is refused up front', async () => {
  globalThis.fetch = async (input) => {
    if (String(input).includes('/tree/main')) return Response.json([{ path: 'model.bin', size: 3 * GB, type: 'file' }]);
    return new Response(new ReadableStream({ pull: () => new Promise(() => {}) }));
  };
  rootReservedDisk(1 * GB);
  await assert.rejects(startVoiceDownload({ kind: 'tts', modelId: 'org/voice-test' }), (error) => {
    assert.equal(error.code, 'insufficient_disk_space');
    assert.match(error.message, /^This voice model needs 3\.49 GB, but only 1\.00 GB is free on the drive with your voice models \(.+\)\. Free up 2\.49 GB, then try again\.$/);
    return true;
  });
});

test('a sessions snapshot is skipped when only root-reserved space is left', async () => {
  writeWholeSessionState({
    version: 6, activeId: 'a', sidebarCollapsed: false, lastActiveChatIdByWorkspace: {}, lastActiveChatIdByApp: {}, groups: [],
    chats: [{ id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', name: 'A', workspacePath: '', modelId: '', modeId: 'build',
      history: [{ role: 'user', content: 'hello' }], lastStats: null, modelInfo: {}, updatedAt: 1, lastMessageAt: 1 }],
  });
  rootReservedDisk(4096);
  const result = await snapshotSessionsDb(getSessionsDb(), { force: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'low_disk');
});
