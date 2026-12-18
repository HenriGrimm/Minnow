/**
 * A wrong path to read_file names the files the model probably meant, so a
 * wrong directory costs one retry instead of a list_directory walk.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { executeServerTool } from '../../server/runtime/tools-middleware.js';

let root = '';

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-read-missing-'));
  await fs.mkdir(path.join(root, 'src', 'chat'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'chat', 'loop.ts'), 'export const loop = 1;\n');
});

after(async () => { if (root) await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

describe('read_file on a missing path', () => {
  it('suggests workspace files with the same name', async () => {
    const { result } = await executeServerTool('read_file', { path: 'src/loop.ts' }, { workspaceRoot: root });
    assert.match(result, /^Error: ENOENT: file not found\. Did you mean: src\/chat\/loop\.ts\?$/);
  });

  it('falls back to the directory hint when nothing has that name', async () => {
    const { result } = await executeServerTool('read_file', { path: 'src/chat/nothing.ts' }, { workspaceRoot: root });
    // JSON.stringify escapes the Windows separator.
    assert.match(result, /Check the path with list_directory in "src(\\\\|\/)chat"/);
  });
});
