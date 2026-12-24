/**
 * A background command that crashes after the early-exit window is reported
 * on the next turn of the chat that started it, once (usability review item 2).
 */

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureMinnowLayout } from '../../server/config/home.js';
import { initWorkspaceRoot, setWorkspaceRoot } from '../../server/workspace/root.js';
import { rmTestHome, setTestHome } from '../config/test-helpers.js';
import {
  __resetBackgroundExitNoticesForTests,
  formatBackgroundExitNotices,
  recordBackgroundExit,
  takeBackgroundExitNotices,
} from '../../server/terminal/exit-notices.js';
import { createBackgroundRun, getRun, stopActiveRun, watchBackgroundStart } from '../../server/terminal-runner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail('timed out');
}

describe('background exit notices', () => {
  let homeDir;
  const savedWatch = process.env.MINNOW_EARLY_EXIT_WATCH_MS;

  before(async () => {
    homeDir = setTestHome(process.env, 'minnow-test-exit-notices');
    await ensureMinnowLayout();
    await initWorkspaceRoot();
    await setWorkspaceRoot(repoRoot);
    process.env.MINNOW_EARLY_EXIT_WATCH_MS = '100';
  });

  after(async () => {
    if (savedWatch === undefined) delete process.env.MINNOW_EARLY_EXIT_WATCH_MS;
    else process.env.MINNOW_EARLY_EXIT_WATCH_MS = savedWatch;
    await rmTestHome(homeDir);
  });

  beforeEach(() => __resetBackgroundExitNoticesForTests());

  it('formats a notice the agent can act on and hands it out once', () => {
    recordBackgroundExit('chat-a', { runId: 'r1', command: 'npm run dev', exitCode: 1, finishedAt: Date.UTC(2026, 11, 16, 10, 42), tail: 'Error: boom' });
    const text = formatBackgroundExitNotices(takeBackgroundExitNotices('chat-a'));
    assert.match(text, /`npm run dev` \(runId r1\) exited with code 1 at 10:42:00 UTC/);
    assert.match(text, /Error: boom/);
    assert.deepEqual(takeBackgroundExitNotices('chat-a'), []);
    assert.equal(formatBackgroundExitNotices([]), '');
  });

  it('records a crash that happens after the watch window', async () => {
    // The crash waits for a file, not a timer: a slow machine can take longer to start the command.
    const dir = await fs.mkdtemp(path.join(homeDir, 'late-crash-'));
    const script = path.join(dir, 'crash.cjs');
    await fs.writeFile(script, `setInterval(() => {
      if (!require('node:fs').existsSync(__dirname + '/crash-now')) return;
      console.error('late crash'); process.exit(2);
    }, 20);`);
    const started = await createBackgroundRun({
      command: `node "${script}"`,
      cwd: repoRoot, shell: true, source: 'agent', chatId: 'chat-late', logSubdir: 'terminal',
    });
    const watched = await watchBackgroundStart(started.runId);
    assert.equal(watched.failure, null);
    await fs.writeFile(path.join(dir, 'crash-now'), '');
    await until(() => getRun(started.runId)?.finished);
    const notices = takeBackgroundExitNotices('chat-late');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].exitCode, 2);
    assert.match(notices[0].tail, /late crash/);
  });

  it('does not repeat an exit the tool result already reported', async () => {
    const started = await createBackgroundRun({
      command: 'node -e "process.exit(3)"',
      cwd: repoRoot, shell: true, source: 'agent', chatId: 'chat-early', logSubdir: 'terminal',
    });
    const watched = await watchBackgroundStart(started.runId, 2_000);
    assert.match(String(watched.failure), /exited with code 3/);
    assert.deepEqual(takeBackgroundExitNotices('chat-early'), []);
  });

  it('says nothing when the person stopped the command', async () => {
    const started = await createBackgroundRun({
      command: 'node -e "setInterval(() => {}, 1000)"',
      cwd: repoRoot, shell: true, source: 'agent', chatId: 'chat-stop', logSubdir: 'terminal',
    });
    await watchBackgroundStart(started.runId);
    await stopActiveRun(started.runId);
    await until(() => getRun(started.runId)?.finished);
    assert.deepEqual(takeBackgroundExitNotices('chat-stop'), []);
  });
});
