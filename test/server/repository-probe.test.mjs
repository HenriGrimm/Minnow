import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mayHaveGitRepository } from '../../server/git/repository-probe.js';
import { snapshotCreateForCheckpoint } from '../../server/git/git-ops.js';
import { execFileSync } from 'node:child_process';

async function scratch(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-git-probe-')));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const nested = path.join(root, 'sub', 'folder');
  await fs.mkdir(nested, { recursive: true });
  return { root, nested };
}

test('plain folders skip Git until an ancestor gains a repository marker', async t => {
  const { root, nested } = await scratch(t);
  assert.equal(await mayHaveGitRepository(nested, {}), false);
  if (process.platform === 'win32') assert.equal(await mayHaveGitRepository(nested.toLowerCase(), {}), false);
  const marker = path.join(root, '.git');
  await fs.writeFile(marker, 'gitdir: elsewhere');
  assert.equal(await mayHaveGitRepository(nested, {}), true, 'linked worktree');
  await fs.unlink(marker);
  assert.equal(await mayHaveGitRepository(nested, {}), false);
  await fs.writeFile(path.join(root, 'HEAD'), 'ref: refs/heads/main');
  assert.equal(await mayHaveGitRepository(nested, {}), true, 'possible bare repository');
});

test('ambiguous paths and explicit Git environment overrides still go through Git', async t => {
  const { root } = await scratch(t);
  assert.equal(await mayHaveGitRepository(path.join(root, 'missing'), {}), true);
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE']) {
    assert.equal(await mayHaveGitRepository(root, { [key]: 'elsewhere' }), true);
  }
});

test('a checkpoint notices git init immediately after a plain-folder skip', async t => {
  const { root } = await scratch(t);
  assert.deepEqual(await snapshotCreateForCheckpoint({ cwd: root }), { ok: false, error: 'Not a git repository' });
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
  git('init', '-q');
  git('config', 'user.name', 'Checkpoint test');
  git('config', 'user.email', 'test@example.invalid');
  await fs.writeFile(path.join(root, 'new.txt'), 'new');
  const snapshot = await snapshotCreateForCheckpoint({ cwd: root });
  assert.equal(snapshot.ok, true, snapshot.error);
  assert.equal(git('show', snapshot.sha + ':new.txt').toString(), 'new');
});
