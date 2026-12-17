/**
 * Agent and background commands must not inherit the values that describe
 * Minnow itself (usability review item 1: a project's dev server picked up
 * Minnow's PORT and crashed with EADDRINUSE).
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureMinnowLayout } from '../../server/config/home.js';
import { initWorkspaceRoot, setWorkspaceRoot } from '../../server/workspace/root.js';
import { rmTestHome, setTestHome } from '../config/test-helpers.js';
import { buildUserChildEnv, isMinnowOwnedEnvKey } from '../../server/terminal/child-env.js';
import { buildPtySpawnEnv } from '../../server/terminal/pty-env.js';
import { createBackgroundRun, createRun, readCommandLogSnapshot } from '../../server/terminal-runner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const PRINT_ENV = `node -e "console.log(JSON.stringify({port: process.env.PORT ?? null, electron: process.env.ELECTRON_RUN_AS_NODE ?? null, token: process.env.MINNOW_DEV_TOKEN_IN_HTML ?? null, home: process.env.MINNOW_HOME ?? null, keep: process.env.KEEP_ME ?? null}))"`;

describe('buildUserChildEnv', () => {
  it('drops Minnow-owned keys and keeps everything else', () => {
    const env = buildUserChildEnv({
      PATH: '/usr/bin',
      PORT: '9473',
      ELECTRON_RUN_AS_NODE: '1',
      MINNOW_DEV_TOKEN_IN_HTML: '1',
      MINNOW_HEADLESS: '1',
      MINNOW_HOME: '/tmp/home',
      VITE_API: 'https://example.test',
    });
    assert.deepEqual(env, { PATH: '/usr/bin', MINNOW_HOME: '/tmp/home', VITE_API: 'https://example.test' });
  });

  it('lets an explicit override set PORT on purpose', () => {
    const env = buildUserChildEnv({ PORT: '9473' }, { PORT: '4317' });
    assert.equal(env.PORT, '4317');
  });

  it('matches keys case-insensitively, as Windows does', () => {
    assert.equal(isMinnowOwnedEnvKey('Port'), true);
    assert.equal(isMinnowOwnedEnvKey('minnow_headless'), true);
    assert.equal(isMinnowOwnedEnvKey('MINNOW_HOME'), false);
  });

  it('applies to interactive terminals', () => {
    const env = buildPtySpawnEnv({ PATH: '/usr/bin', PORT: '9473', MINNOW_HEADLESS: '1' }, { workspaceRoot: '/w' });
    assert.equal(env.PORT, undefined);
    assert.equal(env.MINNOW_HEADLESS, undefined);
    assert.equal(env.MINNOW_WORKSPACE_ROOT, '/w');
  });
});

describe('agent commands', () => {
  let homeDir;
  /** @type {Record<string, string | undefined>} */
  const saved = {};
  const injected = { PORT: '9473', ELECTRON_RUN_AS_NODE: '1', MINNOW_DEV_TOKEN_IN_HTML: '1', KEEP_ME: 'yes' };

  before(async () => {
    homeDir = setTestHome(process.env, 'minnow-test-child-env');
    await ensureMinnowLayout();
    await initWorkspaceRoot();
    await setWorkspaceRoot(repoRoot);
    for (const [key, value] of Object.entries(injected)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
  });

  after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rmTestHome(homeDir);
  });

  async function readOutput(runId) {
    let snapshot = await readCommandLogSnapshot(runId);
    for (let i = 0; i < 200 && !snapshot.finished; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      snapshot = await readCommandLogSnapshot(runId);
    }
    const line = String(snapshot.output ?? '').split(/\r?\n/).find((l) => l.startsWith('{'));
    assert.ok(line, `expected JSON output, got ${JSON.stringify(snapshot)}`);
    return JSON.parse(line);
  }

  it('a foreground command sees no PORT', async () => {
    const started = await createRun({ command: PRINT_ENV, cwd: repoRoot, shell: true, source: 'agent' });
    const seen = await readOutput(started.runId);
    assert.equal(seen.port, null);
    assert.equal(seen.electron, null);
    assert.equal(seen.token, null);
    assert.equal(seen.keep, 'yes');
    assert.equal(seen.home, process.env.MINNOW_HOME ?? null);
  });

  it('a background command sees no PORT', async () => {
    const started = await createBackgroundRun({ command: PRINT_ENV, cwd: repoRoot, shell: true, source: 'agent', logSubdir: 'terminal' });
    const seen = await readOutput(started.runId);
    assert.equal(seen.port, null);
    assert.equal(seen.keep, 'yes');
  });
});
