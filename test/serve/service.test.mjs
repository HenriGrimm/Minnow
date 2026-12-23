/** The systemd service `minnow serve --install` writes, and what it asks systemd to do. */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { installService, serviceUnit, servicePath, uninstallService } from '../../server/serve/service.js';

test('paths and values survive systemd’s own quoting', () => {
  const unit = serviceUnit({ command: ['/opt/my apps/100%/minnow', 'serve', 'a$b"c'], env: { PATH: '/usr/bin:/home/a b/bin', MINNOW_HOME: 'C:\\x', SECRET: 'no' } });
  assert.match(unit, /^ExecStart="\/opt\/my apps\/100%%\/minnow" "serve" "a\$\$b\\"c"$/m);
  assert.match(unit, /^Environment="PATH=\/usr\/bin:\/home\/a b\/bin"$/m);
  assert.match(unit, /^Environment="MINNOW_HOME=C:\\\\x"$/m);
  assert.doesNotMatch(unit, /SECRET/);
  assert.match(unit, /^Restart=always$/m);
});

test('a value cannot add lines to the service', () => {
  assert.doesNotMatch(serviceUnit({ command: ['/m'], env: { PATH: '/bin\nExecStartPre=/evil' } }), /evil/);
});

test('installs, restarts and removes only its own service', async () => {
  const config = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-service-'));
  const env = { XDG_CONFIG_HOME: config, PATH: '/usr/bin' };
  const calls = [];
  const run = (command, args) => { calls.push([command, ...args].join(' ')); return { status: command === 'loginctl' ? 1 : 0, stderr: '' }; };
  try {
    assert.deepEqual(installService({ command: ['/m', 'serve'], run, env, platform: 'linux' }), { startsAtBoot: false });
    assert.deepEqual(calls, ['systemctl --user daemon-reload', 'systemctl --user enable minnow.service',
      'systemctl --user restart minnow.service', 'loginctl enable-linger']);
    if (process.platform !== 'win32') assert.equal((await fs.stat(servicePath(env))).mode & 0o777, 0o600);
    assert.equal(uninstallService({ run, env }), true);
    await assert.rejects(fs.stat(servicePath(env)));
    assert.equal(uninstallService({ run, env }), false);
    assert.throws(() => installService({ command: ['/m'], run, env, platform: 'darwin' }), /Only Linux/);
    assert.throws(() => installService({ command: ['/m'], env, platform: 'linux', run: () => ({ status: 1, stderr: 'No bus' }) }), /No bus/);
  } finally { await fs.rm(config, { recursive: true, force: true }); }
});
