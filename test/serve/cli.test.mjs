/** `minnow serve`, `link` and `status`, run as commands against scratch data folders. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../../bin/minnow.mjs', import.meta.url));

describe('minnow serve commands', () => {
  let home, env;
  before(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-serve-'));
    env = { ...process.env, MINNOW_HOME: home, NODE_TEST_CONTEXT: '' };
  });
  after(() => fs.rm(home, { recursive: true, force: true }));
  const minnow = (...args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });

  test('says what is missing instead of guessing', () => {
    assert.match(minnow('serve', '--help').stdout, /--anywhere/);
    const unknown = minnow('serve', '--public');
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Unknown option --public/);
    const link = minnow('link');
    assert.equal(link.status, 1);
    assert.match(link.stderr, /not running/);
  });

  test('link waits for Tailscale, then prints a link that works once', async () => {
    let asked = 0;
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers['x-minnow-token']);
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/remote/status') {
        const anywhere = asked++ ? { state: 'ready', url: 'https://box.example.ts.net/' } : { state: 'needs-login', authUrl: 'https://login.tailscale.com/a/x' };
        res.end(JSON.stringify({ lan: { state: 'off', urls: [] }, anywhere }));
      } else res.end(JSON.stringify({ targets: [{ kind: 'anywhere', url: 'https://box.example.ts.net/connect#t=abc' }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await fs.mkdir(path.join(home, 'run'), { recursive: true });
    await fs.writeFile(path.join(home, 'session-token'), 'secret-token\n');
    await fs.writeFile(path.join(home, 'run', 'host.json'), JSON.stringify({ pid: process.pid, bootId: 'x', heartbeat: true }));
    await fs.writeFile(path.join(home, 'run', 'serve.json'), JSON.stringify({ pid: process.pid, url: `http://127.0.0.1:${server.address().port}/` }));
    try {
      const child = spawn(process.execPath, [CLI, 'link'], { env });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      const code = await new Promise(resolve => child.once('close', resolve));
      assert.equal(code, 0, output);
      assert.ok(output.indexOf('login.tailscale.com') < output.indexOf('box.example.ts.net/connect#t=abc'), output);
      assert.doesNotMatch(output, /secret-token|not encrypted/);
      assert.ok(seen.every(token => token === 'secret-token'));
      // The same folder is in use, so a second server must not start.
      const second = minnow('serve', '--lan');
      assert.equal(second.status, 1);
      assert.match(second.stderr, /already running|not built/);
    } finally { server.close(); }
  });
});
