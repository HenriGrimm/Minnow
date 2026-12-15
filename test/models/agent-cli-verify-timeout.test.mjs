/**
 * A sign-in check that outlives its timeout is asked to exit, not killed: the
 * Claude CLI may be saving a renewed login, and cutting that write off signs
 * the user out.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { resetAgentCliDetectionCacheForTests, verifyAgentCliAuth } from '../../server/models/agent-cli-detect.js';
import { makeScratchHome } from '../helpers/scratch-home.mjs';

const homeDir = makeScratchHome('agent-cli-verify-');
after(() => {
  resetAgentCliDetectionCacheForTests();
  fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('a status check past its timeout gets to finish saving the login', async () => {
  const marker = path.join(homeDir, 'saved-login');
  const script = path.join(homeDir, 'fixture.mjs');
  // `auth status` takes 5.6 s (the check gives up at 5 s), then saves and
  // exits. It finishes through Ctrl+C, as a CLI mid-write would.
  fs.writeFileSync(script, `import fs from 'node:fs';
if (process.argv[2] !== 'auth') { process.stdout.write('fixture 1.0\\n'); process.exit(0); }
process.on('SIGINT', () => {});
setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'saved'); process.exit(0); }, 5_600);
setInterval(() => {}, 1000);
`);
  const binPath = path.join(homeDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  fs.writeFileSync(binPath, process.platform === 'win32'
    ? '@node "%~dp0\\fixture.mjs" %*\r\n'
    : `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${script.replaceAll("'", "'\\''")}' "$@"\n`);
  fs.chmodSync(binPath, 0o700);
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.claude', '.credentials.json'), '{}');

  const verified = await verifyAgentCliAuth('claude', { homeDir, binPath, env: { CLAUDE_CONFIG_DIR: path.join(homeDir, '.claude') } });
  assert.notEqual(verified.authStatus, 'signed-in');
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fs.existsSync(marker), true, 'the CLI was not killed mid-save');
});
