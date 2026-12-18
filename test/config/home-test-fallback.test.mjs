import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ensureMinnowLayout, getMinnowHome, resetMinnowHomeCache } from '../../server/config/home.js';

// A test that deletes MINNOW_HOME in teardown used to send every later write to
// the user's live ~/.minnow; one run recreated the real config.json from
// defaults and wiped the recent workspaces with it.

const saved = { MINNOW_HOME: process.env.MINNOW_HOME, SPEEDCHAT_HOME: process.env.SPEEDCHAT_HOME };
const homeModule = pathToFileURL(path.resolve('server/config/home.js')).href;

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetMinnowHomeCache();
});

/** Run a script in a fresh process whose home directory is a scratch folder. */
function runChild(script, env) {
  const fakeUserHome = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-home-guard-user-'));
  try {
    const childEnv = { ...process.env, HOME: fakeUserHome, USERPROFILE: fakeUserHome, ...env };
    for (const key of ['MINNOW_HOME', 'SPEEDCHAT_HOME', 'NODE_TEST_CONTEXT']) {
      if (!(key in env)) delete childEnv[key];
    }
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: childEnv });
    assert.equal(result.status, 0, result.stderr);
    return { output: result.stdout.trim(), fakeUserHome };
  } finally {
    fs.rmSync(fakeUserHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test('a test process with no MINNOW_HOME resolves a scratch home, never ~/.minnow', async () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, 'node --test sets NODE_TEST_CONTEXT in its children');
  delete process.env.MINNOW_HOME;
  delete process.env.SPEEDCHAT_HOME;
  resetMinnowHomeCache();

  const home = getMinnowHome();
  const real = path.join(os.homedir(), '.minnow');
  // Checked before anything writes, so a broken guard cannot touch the real profile.
  assert.notEqual(path.resolve(home).toLowerCase(), path.resolve(real).toLowerCase());
  assert.ok(path.resolve(home).startsWith(path.resolve(os.tmpdir())), home);

  await ensureMinnowLayout();
  assert.ok(fs.existsSync(path.join(home, 'config.json')));
  resetMinnowHomeCache();
  assert.equal(getMinnowHome(), home, 'one scratch home per process, so a reset finds the same files');
});

test('an explicit MINNOW_HOME still wins inside a test process', () => {
  const dir = path.join(os.tmpdir(), 'minnow-home-guard-explicit');
  process.env.MINNOW_HOME = dir;
  resetMinnowHomeCache();
  assert.equal(getMinnowHome(), path.resolve(dir));
});

test('outside node --test the default home is still ~/.minnow', () => {
  const { output, fakeUserHome } = runChild(
    `const { getMinnowHome } = await import(${JSON.stringify(homeModule)}); console.log(getMinnowHome());`,
    {},
  );
  assert.equal(output, path.join(fakeUserHome, '.minnow'));
});

test('the scratch home is removed when its test process exits', () => {
  const { output, fakeUserHome } = runChild(
    `const m = await import(${JSON.stringify(homeModule)}); await m.ensureMinnowLayout(); console.log(m.getMinnowHome());`,
    { NODE_TEST_CONTEXT: 'child' },
  );
  assert.notEqual(output, path.join(fakeUserHome, '.minnow'));
  assert.equal(fs.existsSync(output), false, `${output} should be gone`);
});
