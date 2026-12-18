import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { commit, push } from '../../server/git/git-ops.js';

const exec = promisify(execFile);
process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

async function git(cwd, ...args) {
  const result = await exec('git', args, { cwd, windowsHide: true });
  return result.stdout.trim();
}

async function remoteRef(remote, ref) {
  try { return await git(remote, 'rev-parse', '--verify', '-q', ref); } catch { return ''; }
}

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-pinned-push-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const remote = path.join(root, 'remote');
  const cwd = path.join(root, 'checkout');
  await git(root, 'init', '--bare', '--initial-branch=main', remote);
  await git(root, 'clone', remote, cwd);
  await git(cwd, 'config', 'user.name', 'Test');
  await git(cwd, 'config', 'user.email', 'test@example.com');
  await fs.writeFile(path.join(cwd, 'a.txt'), 'base');
  await git(cwd, 'add', 'a.txt');
  await git(cwd, 'commit', '-m', 'base');
  await git(cwd, 'push', '-u', 'origin', 'main');
  return { remote, cwd };
}

async function commitFile(cwd, file, content) {
  await fs.writeFile(path.join(cwd, file), content);
  await git(cwd, 'add', file);
  const made = await commit({ cwd, message: content });
  assert.equal(made.ok, true, made.error);
  return made;
}

test('commit reports the branch it landed on', async (t) => {
  const { cwd } = await setup(t);
  const made = await commitFile(cwd, 'b.txt', 'second');
  assert.equal(made.branch, 'main');
  assert.equal(made.sha, await git(cwd, 'rev-parse', 'HEAD'));
});

test('a checkout switch between commit and push still pushes only the acknowledged commit (#1481)', async (t) => {
  const { remote, cwd } = await setup(t);
  const made = await commitFile(cwd, 'b.txt', 'on main');
  await git(cwd, 'checkout', '-b', 'other');
  await commitFile(cwd, 'c.txt', 'on other');

  const pushed = await push({ cwd, branch: made.branch, expectedSha: made.sha });
  assert.equal(pushed.ok, true, pushed.error);
  assert.equal(await remoteRef(remote, 'refs/heads/main'), made.sha);
  assert.equal(await remoteRef(remote, 'refs/heads/other'), '');
  assert.equal(await git(cwd, 'symbolic-ref', '--short', 'HEAD'), 'other');
});

test('a pinned push refuses when the branch no longer holds the commit', async (t) => {
  const { remote, cwd } = await setup(t);
  const before = await remoteRef(remote, 'refs/heads/main');
  const made = await commitFile(cwd, 'b.txt', 'amended away');
  await git(cwd, 'reset', '--hard', 'HEAD~1');

  const pushed = await push({ cwd, branch: 'main', expectedSha: made.sha });
  assert.equal(pushed.ok, false);
  assert.equal(pushed.code, 'checkout_changed');
  assert.match(pushed.error, /Committed, not pushed/);
  assert.equal(await remoteRef(remote, 'refs/heads/main'), before);
});

test('publishing a new branch pushes the acknowledged commit and tracks it', async (t) => {
  const { remote, cwd } = await setup(t);
  await git(cwd, 'checkout', '-b', 'feature');
  const made = await commitFile(cwd, 'f.txt', 'feature work');
  await git(cwd, 'checkout', 'main');

  const pushed = await push({ cwd, setUpstream: true, branch: 'feature', expectedSha: made.sha });
  assert.equal(pushed.ok, true, pushed.error);
  assert.equal(await remoteRef(remote, 'refs/heads/feature'), made.sha);
  assert.equal(await git(cwd, 'config', '--get', 'branch.feature.merge'), 'refs/heads/feature');
});

test('a pinned push without an upstream says so instead of guessing a remote', async (t) => {
  const { cwd } = await setup(t);
  await git(cwd, 'checkout', '-b', 'local-only');
  const made = await commitFile(cwd, 'l.txt', 'local');
  const pushed = await push({ cwd, branch: 'local-only', expectedSha: made.sha });
  assert.equal(pushed.ok, false);
  assert.equal(pushed.code, 'no_upstream');
});

test('a pinned push rejects malformed input', async (t) => {
  const { cwd } = await setup(t);
  assert.equal((await push({ cwd, branch: 'main', expectedSha: 'not a sha' })).ok, false);
  assert.equal((await push({ cwd, branch: '--force', expectedSha: 'abc1234' })).ok, false);
  assert.equal((await push({ cwd, branch: '', expectedSha: 'abc1234' })).ok, false);
});
