/**
 * Porcelain paths are relative to the repository root, so status reports that
 * root: a chat run from a subfolder can then compare its absolute file paths.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { status } from '../../server/git/git-ops.js';

test('status names the repository root, also from a subfolder', async (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-status-root-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  fs.mkdirSync(path.join(repo, 'app'));
  fs.writeFileSync(path.join(repo, 'app', 'new.txt'), 'x\n');
  const top = await status({ cwd: repo });
  const sub = await status({ cwd: path.join(repo, 'app') });
  const same = (a) => path.resolve(String(a)).toLowerCase() === path.resolve(repo).toLowerCase();
  assert.equal(top.ok, true);
  assert.ok(same(top.root), String(top.root));
  assert.ok(same(sub.root), String(sub.root));
  assert.deepEqual(sub.untracked?.map((file) => file.path), ['app/new.txt']);
});
