import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveUserCodeNode } from '../../server/lsp/node-runtime.js';

test('run_javascript keeps the user\'s own node when PATH has one', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-user-node-'));
  try {
    const name = process.platform === 'win32' ? 'node.exe' : 'node';
    await fs.writeFile(path.join(dir, name), '', { mode: 0o755 });
    assert.deepEqual(resolveUserCodeNode({ PATH: dir }), { command: 'node' });
    assert.deepEqual(resolveUserCodeNode({ Path: dir }), { command: 'node' });
  } finally { await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('without node on PATH it runs the bundled runtime instead of failing to spawn', () => {
  const resolved = resolveUserCodeNode({ PATH: path.join(os.tmpdir(), 'minnow-no-node-here') });
  assert.equal(resolved.command, process.execPath);
  // Plain Node needs no flag; Electron must be told to act as Node.
  assert.deepEqual(resolved.env, process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : undefined);
});
