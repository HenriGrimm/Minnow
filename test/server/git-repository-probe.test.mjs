/**
 * Git that is missing or refuses a folder must not read as "no repository":
 * that state offers Set up git, which writes into an existing repository.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { status } from '../../server/git/git-ops.js';
import { GIT_MISSING_ERROR, dubiousOwnershipProbe, probeGitRepository } from '../../server/tools/git-change-stats.js';
import { initializeWorkspaceGit } from '../../server/workspace/initialize-git.js';

const exec = promisify(execFile);
let root;
let repo;
let plain;

async function git(cwd, ...args) {
  return exec('git', args, { cwd, windowsHide: true });
}

/** Run with process env overrides; every spawned git inherits process.env. */
async function withEnv(overrides, run) {
  const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Git's test knob for "owned by someone else", without a user safe.directory = * override. */
async function withDubiousOwnership(run) {
  const globalConfig = path.join(root, 'empty-gitconfig');
  await fs.writeFile(globalConfig, '');
  return withEnv({ GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' }, run);
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-git-probe-'));
  repo = path.join(root, 'repo');
  plain = path.join(root, 'plain');
  await fs.mkdir(repo);
  await fs.mkdir(plain);
  await git(repo, 'init', '-b', 'main');
  await git(repo, 'config', 'user.email', 'test@example.com');
  await git(repo, 'config', 'user.name', 'Test');
  await fs.writeFile(path.join(repo, 'seed.txt'), 'seed\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-m', 'seed');
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// Runs first: a successful probe caches that Git is installed.
test('a missing git executable is reported as such, for repositories and plain folders', async () => {
  const empty = path.join(root, 'no-git-bin');
  await fs.mkdir(empty, { recursive: true });
  await withEnv({ PATH: empty }, async () => {
    assert.deepEqual(await probeGitRepository(plain), { state: 'git-missing', error: GIT_MISSING_ERROR });
    assert.deepEqual(await probeGitRepository(repo), { state: 'git-missing', error: GIT_MISSING_ERROR });
    const result = await status({ cwd: repo });
    assert.equal(result.ok, false);
    assert.equal(result.error, GIT_MISSING_ERROR);
    assert.doesNotMatch(result.error, /not a git repository/i);

    const init = await initializeWorkspaceGit(plain);
    assert.equal(init.ok, false);
    assert.equal(init.error, GIT_MISSING_ERROR);
  });
  await assert.rejects(fs.access(path.join(plain, '.gitignore')));
});

test('a folder that no longer exists is not mistaken for missing Git', async () => {
  assert.equal((await probeGitRepository(path.join(root, 'gone'))).state, 'not-repo');
});

test('plain folders and repositories keep their existing answers', async () => {
  assert.deepEqual(await probeGitRepository(plain), { state: 'not-repo' });
  assert.deepEqual(await probeGitRepository(repo), { state: 'repo' });
  assert.deepEqual(await probeGitRepository(path.join(repo, '.git')), { state: 'git-dir' });
  assert.deepEqual(await status({ cwd: plain }), { ok: false, error: 'Not a git repository' });
});

test('dubious ownership explains the refusal with the safe.directory command', async () => {
  await withDubiousOwnership(async () => {
    const probe = await probeGitRepository(repo);
    assert.equal(probe.state, 'dubious-ownership');
    assert.match(probe.safeDirectoryCommand, /^git config --global --add safe\.directory .+repo$/);
    assert.ok(probe.error.endsWith(probe.safeDirectoryCommand));

    const result = await status({ cwd: repo });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'dubious-ownership');
    assert.match(result.error, /dubious ownership/);
    assert.doesNotMatch(result.error, /not a git repository/i);
  });
});

test('the safe.directory command falls back to the reported repository path', () => {
  const probe = dubiousOwnershipProbe("fatal: detected dubious ownership in repository at 'C:/Users/a b/repo'\n", 'C:\\ignored');
  assert.equal(probe.safeDirectoryCommand, "git config --global --add safe.directory 'C:/Users/a b/repo'");
  const bare = dubiousOwnershipProbe('fatal: detected dubious ownership\n', 'C:\\work\\repo');
  assert.equal(bare.safeDirectoryCommand, 'git config --global --add safe.directory C:/work/repo');
});

test('initialize git writes nothing into a repository Git refuses to open', async () => {
  await fs.rm(path.join(repo, '.gitignore'), { force: true });
  await withDubiousOwnership(async () => {
    const result = await initializeWorkspaceGit(repo);
    assert.equal(result.ok, false);
    assert.match(result.error, /safe\.directory/);
  });
  await assert.rejects(fs.access(path.join(repo, '.gitignore')));
  assert.equal((await git(repo, 'log', '--format=%s')).stdout.trim(), 'seed');
});

test('initialize git refuses a folder nested inside another repository', async () => {
  const nested = path.join(repo, 'packages', 'app');
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(nested, 'index.js'), 'export {};\n');
  const result = await initializeWorkspaceGit(nested);
  assert.equal(result.ok, false);
  assert.match(result.error, /already inside the git repository at /);
  await assert.rejects(fs.access(path.join(nested, '.git')));
  await assert.rejects(fs.access(path.join(nested, '.gitignore')));
});

test('initialize git leaves a repository with commits untouched', async () => {
  const result = await initializeWorkspaceGit(repo);
  assert.equal(result.ok, true);
  assert.equal(result.alreadyRepo, true);
  assert.equal(result.committed, false);
  assert.equal(result.gitignoreCreated, false);
  await assert.rejects(fs.access(path.join(repo, '.gitignore')));
});
