/**
 * File tools stamp whether a change created, edited or deleted the file, so the
 * chat can drop a file it created and removed again (a scratch PR body, say)
 * and still keep a deleted file that existed before the chat.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { captureWorkspaceSnapshot, codeChangeFromCommandSnapshot } from '../../server/tools/workspace-change-snapshot.js';
import { closeCodeDbForTests } from '../../server/brain/code/schema.js';

async function withHome(t, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-file-status-'));
  const previous = process.env.MINNOW_HOME;
  process.env.MINNOW_HOME = home; resetMinnowHomeCache();
  t.after(() => {
    closeCodeDbForTests();
    if (previous === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = previous;
    resetMinnowHomeCache(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const root = path.join(home, 'ws'); fs.mkdirSync(root);
  return fn(root);
}

test('file tools say whether they created, edited or deleted the file', t => withHome(t, async (root) => {
  const { executeServerTool } = await import('../../server/runtime/tools-middleware.js');
  const run = (name, args) => executeServerTool(name, args, { workspaceRoot: root });
  assert.equal((await run('save_file', { path: 'pr-body.md', content: 'one\ntwo\n' })).codeChange?.status, 'added');
  assert.equal((await run('save_file', { path: 'pr-body.md', content: 'one\nTWO\n' })).codeChange?.status, 'modified');
  assert.equal((await run('append_file', { path: 'pr-body.md', content: 'three\n' })).codeChange?.status, 'modified');
  assert.equal((await run('append_file', { path: 'log.md', content: 'first\n' })).codeChange?.status, 'added');
  assert.equal((await run('delete_path', { path: 'pr-body.md' })).codeChange?.status, 'deleted');
  const patch = await run('apply_patch', { patch: '*** Begin Patch\n*** Add File: new.md\n+hi\n*** Delete File: log.md\n*** End Patch' });
  assert.deepEqual(patch.codeChange?.files?.map((f) => [f.path, f.status]), [['new.md', 'added'], ['log.md', 'deleted']]);
}));

test('a shell command\'s change says which files it created or deleted', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-file-status-git-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main'); git('config', 'user.name', 'Minnow Test');
  git('config', 'user.email', 'test@example.test'); git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(cwd, 'keep.txt'), 'a\n'); fs.writeFileSync(path.join(cwd, 'old.txt'), 'gone\n');
  git('add', '.'); git('commit', '-m', 'base');
  const before = await captureWorkspaceSnapshot(cwd);
  fs.writeFileSync(path.join(cwd, 'keep.txt'), 'a\nb\n');
  fs.writeFileSync(path.join(cwd, 'tmp.md'), 'scratch\n');
  fs.rmSync(path.join(cwd, 'old.txt'));
  const change = await codeChangeFromCommandSnapshot(cwd, before);
  assert.deepEqual(Object.fromEntries(change.files.map((f) => [f.path, f.status])),
    { 'keep.txt': 'modified', 'old.txt': 'deleted', 'tmp.md': 'added' });
});
