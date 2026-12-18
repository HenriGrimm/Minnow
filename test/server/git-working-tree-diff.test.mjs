/**
 * The working-tree patch feeds AI commit messages and AI review; untracked
 * folders and quoted names used to drop out of it. Also covers status
 * headers for unborn branches and a detached HEAD.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { diff, parsePorcelainStatus, status } from '../../server/git/git-ops.js';

const exec = promisify(execFile);

async function fixture(run, { commit = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-wt-diff-'));
  const repo = path.join(dir, 'repo');
  await fs.mkdir(repo);
  const git = async (...args) => exec('git', args, { cwd: repo, windowsHide: true });
  try {
    await git('init', '-b', 'main');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test');
    if (commit) {
      await fs.writeFile(path.join(repo, 'tracked.txt'), 'v1\n');
      await git('add', '-A');
      await git('commit', '-m', 'base');
    }
    await run({ repo, git });
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test('working-tree patch includes files in new folders and names Git would quote', async () => fixture(async ({ repo, git }) => {
  await fs.writeFile(path.join(repo, 'tracked.txt'), 'v2\n');
  await fs.mkdir(path.join(repo, 'newdir', 'deeper'), { recursive: true });
  await fs.writeFile(path.join(repo, 'newdir', 'a.txt'), 'in a folder\n');
  await fs.writeFile(path.join(repo, 'newdir', 'deeper', 'b.txt'), 'deeper still\n');
  await fs.writeFile(path.join(repo, 'my file.txt'), 'has spaces\n');
  await fs.writeFile(path.join(repo, 'café.txt'), 'non-ascii\n');
  // A staged rename's original path is a separate -z field, not an entry.
  await git('mv', 'tracked.txt', 'renamed.txt');
  await fs.writeFile(path.join(repo, 'renamed.txt'), 'v3\n');

  const result = await diff({ cwd: repo, workingTree: true });
  assert.equal(result.ok, true);
  for (const [name, line] of [
    ['newdir/a.txt', '+in a folder'],
    ['newdir/deeper/b.txt', '+deeper still'],
    ['my file.txt', '+has spaces'],
    ['café.txt', '+non-ascii'],
  ]) {
    assert.ok(result.patch.includes(`b/${name}`), `patch names ${name}`);
    assert.ok(result.patch.includes(line), `patch has the content of ${name}`);
  }
  assert.ok(result.patch.includes('+v3'));
  assert.doesNotMatch(result.patch, /Could not access/);
}));

test('working-tree patch reads untracked files relative to the repository root', async () => fixture(async ({ repo }) => {
  await fs.mkdir(path.join(repo, 'sub'));
  await fs.writeFile(path.join(repo, 'sub', 'inner.txt'), 'inner\n');
  await fs.writeFile(path.join(repo, 'top.txt'), 'top\n');
  const result = await diff({ cwd: path.join(repo, 'sub'), workingTree: true });
  assert.equal(result.ok, true);
  assert.ok(result.patch.includes('+inner'));
  assert.ok(result.patch.includes('+top'));
}));

test('working-tree patch caps the untracked files it includes', async () => fixture(async ({ repo }) => {
  await fs.mkdir(path.join(repo, 'bulk'));
  await fs.writeFile(path.join(repo, 'bulk', '00-huge.txt'), 'x'.repeat(600_000));
  for (let index = 1; index <= 20; index += 1) {
    await fs.writeFile(path.join(repo, 'bulk', `${String(index).padStart(2, '0')}.txt`), `file ${index}\n`);
  }
  const result = await diff({ cwd: repo, workingTree: true });
  assert.equal(result.ok, true);
  assert.equal(result.patch.match(/^diff --git /gm)?.length, 12);
  assert.doesNotMatch(result.patch, /00-huge/);
  assert.ok(result.patch.length < 100_000);
}));

test('status headers name the branch for unborn and detached checkouts', () => {
  assert.equal(parsePorcelainStatus('## No commits yet on main\n').branch, 'main');
  assert.equal(parsePorcelainStatus('## Initial commit on master\n').branch, 'master');
  const cloned = parsePorcelainStatus('## No commits yet on main...origin/main [gone]\0', true);
  assert.equal(cloned.branch, 'main');
  assert.equal(cloned.ahead, 0);
  assert.equal(cloned.behind, 0);
  assert.equal(parsePorcelainStatus('## HEAD (no branch)\0?? a.txt\0', true).branch, 'HEAD');
  assert.equal(parsePorcelainStatus('## feature/x...origin/feature/x [ahead 2, behind 1]\n').ahead, 2);
});

test('a repository without commits reports its branch name', async () => fixture(async ({ repo }) => {
  await fs.writeFile(path.join(repo, 'first.txt'), 'first\n');
  const result = await status({ cwd: repo });
  assert.equal(result.ok, true);
  assert.equal(result.branch, 'main');
  assert.deepEqual(result.untracked, [{ path: 'first.txt', status: '?' }]);
}, { commit: false }));
