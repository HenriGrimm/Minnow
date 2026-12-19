/**
 * A cancelled agent CLI, or one whose login is being renewed, is not
 * force-killed mid-write: Claude Code signs the user out when a refresh is
 * cut off between the token rotating and the new one being saved.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { stopAgentCliGracefully } from '../../server/generations/agent-cli/graceful-stop.js';
import { spawnAgentCli } from '../../server/generations/agent-cli/spawn.js';
import { makeScratchHome } from '../helpers/scratch-home.mjs';

let dir;
before(() => { dir = makeScratchHome('agent-cli-grace-'); });
after(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

test('cancelling a turn gives the CLI time to finish what it is writing', async () => {
  const marker = path.join(dir, 'cancel-marker');
  // Stands in for a CLI that is saving a renewed login when the user presses Stop.
  const script = `process.on('SIGINT', () => {});
process.stdout.write('ready');
setTimeout(() => { require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'saved'); process.exit(0); }, 800);
setInterval(() => {}, 1000);`;
  const controller = new AbortController();
  const run = spawnAgentCli({ kind: 'codex', command: process.execPath, args: ['-e', script], cwd: dir, env: process.env, signal: controller.signal });
  // 'spawn' fires before Node has run the script; a SIGINT then would kill it
  // before its handler exists.
  await new Promise((resolve) => run.child.stdout.once('data', resolve));
  controller.abort();
  const exit = await run.done;
  assert.equal(read(marker), 'saved');
  assert.equal(exit.code, 0, 'the CLI exited on its own');
  assert.equal(exit.aborted, true);
});

test('a login file that changes during the grace earns the CLI one more grace', async () => {
  const credentials = path.join(dir, '.credentials.json');
  const marker = path.join(dir, 'renew-marker');
  fs.writeFileSync(credentials, '{}');
  // Ignores stdin EOF; renews its login part-way through the grace, then saves and exits.
  const child = spawn(process.execPath, ['-e', `const fs = require('node:fs');
process.stdin.resume();
setTimeout(() => fs.utimesSync(${JSON.stringify(credentials)}, new Date(), new Date(Date.now() + 60_000)), 150);
setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'saved'); process.exit(0); }, 900);
setInterval(() => {}, 1000);`], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  await new Promise((resolve) => child.once('spawn', resolve));
  await stopAgentCliGracefully(child, { graceMs: 600, credentialsFile: credentials });
  assert.equal(child.exitCode, 0, 'the CLI finished on its own');
  assert.equal(read(marker), 'saved');
});
