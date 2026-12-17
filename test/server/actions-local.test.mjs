import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-actions-test-'));
process.env.MINNOW_HOME = path.join(scratch, 'home');
const { openWorkspace } = await import('../../server/workspace/open-workspaces.js');
const { commandSave, commandList, actionSecrets } = await import(
  '../../server/git/action-config.js'
);
const {
  localRunStart,
  localRunList,
  localRunView,
  localRunCancel,
  cleanActionEnv,
  createRedactor,
} = await import('../../server/git/local-action-ops.js');
const { inside } = await import('../../server/git/action-common.js');
const { assertActionWorktreeIdle } = await import('../../server/git/action-run-lock.js');
const root = path.join(scratch, 'repo');
await fs.mkdir(root);
execFileSync('git', ['init', root], { stdio: 'ignore' });
openWorkspace(root);
after(async () => {
  for (const run of (await localRunList({ cwd: root })).runs)
    if (run.status === 'running') await localRunCancel({ cwd: root, id: run.id });
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

test('command config is versioned, package manager aware, and rejects escaping paths', async () => {
  await fs.writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ packageManager: 'pnpm@9.0.0', scripts: { test: 'node test.js' } }),
  );
  await commandSave({
    cwd: root,
    command: { id: 'hello', label: 'Hello', command: 'node --version', cwd: '.' },
  });
  const result = await commandList({ cwd: root });
  assert.equal(result.commands[0].manager, 'pnpm');
  assert.equal(result.commands[1].id, 'hello');
  assert.equal(
    JSON.parse(await fs.readFile(path.join(root, '.minnow/actions.json'), 'utf8')).version,
    1,
  );
  await assert.rejects(
    commandSave({
      cwd: root,
      command: { id: 'bad', label: 'Bad', command: 'echo bad', cwd: '..' },
    }),
    /outside/,
  );
  await assert.rejects(inside(root, '../outside', false), /outside/);
});
test('stream redaction handles secrets crossing chunk boundaries', () => {
  let output = '';
  const redact = createRedactor(['secret-value'], (text) => {
    output += text;
  });
  redact('before sec');
  redact('ret-value after');
  redact('', true);
  assert.equal(output, 'before [REDACTED] after');
  process.env.GH_TOKEN = 'do-not-forward';
  process.env.ACTION_TEST_SECRET = 'do-not-forward';
  assert.equal(cleanActionEnv().GH_TOKEN, undefined);
  assert.equal(cleanActionEnv().ACTION_TEST_SECRET, undefined);
  delete process.env.GH_TOKEN;
  delete process.env.ACTION_TEST_SECRET;
});
test('local run captures logs, masks selected secrets, holds checkout lock and releases it', async (t) => {
  await fs.writeFile(
    path.join(root, 'run.cjs'),
    'process.stdout.write(process.env.TEST_VALUE); setTimeout(() => process.stdout.write(" done"), 200);',
  );
  await actionSecrets({ cwd: root, name: 'TEST_SECRET', value: 'hidden-value' });
  await commandSave({
    cwd: root,
    command: {
      id: 'run',
      label: 'Run',
      command: 'node run.cjs',
      secrets: { TEST_VALUE: 'TEST_SECRET' },
    },
  });
  const rename = fs.rename;
  let runPath;
  let statusDuringFinalSave;
  t.mock.method(fs, 'rename', async (source, destination) => {
    await rename(source, destination);
    if (destination !== runPath) return;
    const saved = JSON.parse(await fs.readFile(destination, 'utf8'));
    if (saved.status !== 'success') return;
    const { run } = await localRunView({ cwd: root, id: saved.id });
    const { runs } = await localRunList({ cwd: root });
    statusDuringFinalSave = [run.status, runs.find((item) => item.id === saved.id)?.status];
  });
  const { run } = await localRunStart({ cwd: root, kind: 'command', commandId: 'run' });
  runPath = path.join(process.env.MINNOW_HOME, 'runs', 'actions', `${run.id}.json`);
  assert.throws(() => assertActionWorktreeIdle(root), /local action/);
  let result;
  for (let i = 0; i < 100; i++) {
    result = await localRunView({ cwd: root, id: run.id });
    if (result.run.status !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(result.run.status, 'success', result.run.error);
  assert.equal(result.log, '[REDACTED] done');
  assert.deepEqual(statusDuringFinalSave, ['running', 'running']);
  assert.doesNotThrow(() => assertActionWorktreeIdle(root));
  const other = path.join(scratch, 'other');
  await fs.mkdir(other);
  execFileSync('git', ['init', other], { stdio: 'ignore' });
  openWorkspace(other);
  await assert.rejects(localRunView({ cwd: other, id: run.id }), /another worktree/);
});
test('a failed final status write still reports the real exit, then saves it', async (t) => {
  await fs.writeFile(path.join(root, 'quick.cjs'), 'process.exit(3);');
  await commandSave({ cwd: root, command: { id: 'quick', label: 'Quick', command: 'node quick.cjs' } });
  const rename = fs.rename;
  let runPath;
  let failFinal = true;
  t.mock.method(fs, 'rename', async (source, destination) => {
    if (failFinal && destination === runPath) {
      const pending = JSON.parse(await fs.readFile(source, 'utf8'));
      if (pending.status !== 'running') throw Object.assign(new Error('I/O error'), { code: 'EIO' });
    }
    return rename(source, destination);
  });
  const { run } = await localRunStart({ cwd: root, kind: 'command', commandId: 'quick' });
  runPath = path.join(process.env.MINNOW_HOME, 'runs', 'actions', `${run.id}.json`);
  let view;
  for (let i = 0; i < 100; i++) {
    view = await localRunView({ cwd: root, id: run.id });
    if (view.run.status !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(view.run.status, 'failure', 'view reports the real exit, not interrupted');
  // PowerShell -Command, the Windows default, exits 1 for any failing last command.
  assert.equal(view.run.exitCode, process.platform === 'win32' ? 1 : 3);
  assert.equal(JSON.parse(await fs.readFile(runPath, 'utf8')).status, 'running', 'the final write failed');
  const listed = (await localRunList({ cwd: root })).runs.find((item) => item.id === run.id);
  assert.equal(listed?.status, 'failure', 'list reports the real exit, not interrupted');
  failFinal = false;
  await localRunList({ cwd: root });
  const saved = JSON.parse(await fs.readFile(runPath, 'utf8'));
  assert.equal(saved.status, 'failure', 'a later list saves the real result');
  assert.equal(saved.saveError, undefined);
});

test('cancel terminates the run and permits a later run', async () => {
  const marker = path.join(root, 'wait.pid');
  await fs.writeFile(path.join(root, 'wait.cjs'), 'require("node:fs").writeFileSync("wait.pid", String(process.pid)); setInterval(() => {}, 1000);');
  await commandSave({
    cwd: root,
    command: { id: 'wait', label: 'Wait', command: 'node wait.cjs' },
  });
  const { run } = await localRunStart({ cwd: root, kind: 'command', commandId: 'wait' });
  await localRunCancel({ cwd: root, id: run.id });
  assert.equal((await localRunView({ cwd: root, id: run.id })).run.status, 'cancelled');
  assert.doesNotThrow(() => assertActionWorktreeIdle(root));
  const pid = await fs.readFile(marker, 'utf8').then(Number).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (pid) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('cancelling a started action waits for its command before releasing the checkout', async () => {
  const marker = path.join(root, 'started.pid');
  await fs.writeFile(path.join(root, 'started.cjs'), 'require("node:fs").writeFileSync("started.pid", String(process.pid)); setInterval(() => {}, 1000);');
  await commandSave({ cwd: root, command: { id: 'started', label: 'Started', command: 'node started.cjs' } });
  const { run } = await localRunStart({ cwd: root, kind: 'command', commandId: 'started' });
  let pid;
  for (let i = 0; i < 200 && !pid; i++) {
    pid = await fs.readFile(marker, 'utf8').then(Number).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!pid) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(pid > 0, 'the command must actually start before this cancellation test');
  assert.doesNotThrow(() => process.kill(pid, 0));
  assert.throws(() => assertActionWorktreeIdle(root), /local action/);
  await localRunCancel({ cwd: root, id: run.id });
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.doesNotThrow(() => assertActionWorktreeIdle(root));
  const next = await localRunStart({ cwd: root, kind: 'command', commandId: 'hello' });
  let result;
  for (let i = 0; i < 200; i++) {
    result = await localRunView({ cwd: root, id: next.run.id });
    if (result.run.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(result.run.status, 'success', result.run.error);
});

test('concurrent secret updates retain both values and require a name', async () => {
  await Promise.all([
    actionSecrets({ cwd: root, name: 'FIRST', value: 'one' }),
    actionSecrets({ cwd: root, name: 'SECOND', value: 'two' }),
  ]);
  const result = await actionSecrets({ cwd: root });
  assert.ok(result.names.includes('FIRST'));
  assert.ok(result.names.includes('SECOND'));
  await assert.rejects(actionSecrets({ cwd: root, value: 'unnamed' }), /name is required/);
});

test(
  'worker terminates its command when the server IPC connection disappears',
  { timeout: 15000 },
  async () => {
    const worker = fork(new URL('../../server/git/action-worker.js', import.meta.url), [], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      execArgv: [],
    });
    let pid;
    try {
      const output = once(worker.stdout, 'data');
      const closed = once(worker, 'exit');
      worker.send({
        kind: 'command',
        cwd: root,
        env: process.env,
        target: {
          command: process.execPath,
          args: ['-e', 'console.log(process.pid); setInterval(() => {}, 1000)'],
        },
      });
      pid = Number(String((await output)[0]).trim());
      assert.ok(pid > 0);
      worker.disconnect();
      await closed;
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) {
        const closed = once(worker, 'close');
        if (worker.connected) worker.disconnect(); else worker.kill();
        await closed;
      }
      if (pid) {
        try {
          process.kill(pid);
        } catch {}
      }
    }
  },
);
