/**
 * The serve list is read from serves.json once. A caller that arrives while
 * that read is still running must wait for it: it used to see an empty list,
 * so a running local model looked absent right after startup.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { getServesIndexPath } from '../../server/models/paths.js';
import { getServe, listServes, resetServesForTests } from '../../server/models/serve.js';

/** A stopped row: the startup reconcile leaves it alone, so no probe runs. */
function stoppedRow(modelLabel) {
  return {
    id: randomUUID(),
    modelLabel,
    modelPath: path.join(os.tmpdir(), modelLabel),
    runtime: 'llama-cpp',
    status: 'stopped',
    port: 0,
    startedAt: 1,
    stoppedAt: 2,
  };
}

async function writeServesIndex(serves) {
  await fs.mkdir(path.dirname(getServesIndexPath()), { recursive: true });
  await fs.writeFile(getServesIndexPath(), `${JSON.stringify({ version: 1, serves }, null, 2)}\n`);
}

describe('serve list first load', () => {
  /** @type {string | undefined} */
  const previousHome = process.env.MINNOW_HOME;
  /** @type {string} */
  let homeDir;

  beforeEach(async () => {
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-serve-load-race-'));
    process.env.MINNOW_HOME = homeDir;
    resetMinnowHomeCache();
    await resetServesForTests();
  });

  afterEach(async () => {
    await resetServesForTests();
    await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  after(() => {
    if (previousHome === undefined) delete process.env.MINNOW_HOME;
    else process.env.MINNOW_HOME = previousHome;
    resetMinnowHomeCache();
  });

  test('callers that arrive during the first read all see the saved serves', async () => {
    const row = stoppedRow('race-model');
    await writeServesIndex([row]);

    const [first, second, third] = await Promise.all([getServe(row.id), getServe(row.id), listServes()]);

    assert.equal(first?.id, row.id);
    assert.equal(second?.id, row.id, 'the second caller must wait for the read, not see an empty list');
    assert.deepEqual(third.map((serve) => serve.id), [row.id]);
  });

  test('a read still running when the cache is reset does not land afterwards', async () => {
    const before = stoppedRow('before-reset');
    await writeServesIndex([before]);
    const staleRead = getServe(before.id);

    await resetServesForTests();
    const current = stoppedRow('after-reset');
    await writeServesIndex([current]);

    assert.equal((await getServe(current.id))?.id, current.id);
    await staleRead;
    assert.equal(await getServe(before.id), null, 'the read from before the reset must not replace the list');
    assert.equal((await getServe(current.id))?.id, current.id);
  });
});
