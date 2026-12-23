/** Start `minnow serve` with a Linux computer: a systemd service of the current user, no root needed. */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SERVICE_NAME = 'minnow.service';

export function servicePath(env = process.env) {
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user', SERVICE_NAME);
}

/** systemd expands `%` and `$`, and reads quotes and backslashes. */
const quote = value => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;

export function serviceUnit({ command, env = process.env }) {
  // Agents need the tools the person has on their PATH, such as claude, codex and git.
  const kept = ['PATH', 'MINNOW_HOME', 'PORT', 'MINNOW_PORT', 'MINNOW_LAN_PORT', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']
    .filter(name => env[name] && !/[\r\n]/.test(env[name]));
  return `[Unit]
Description=Minnow
StartLimitIntervalSec=0

[Service]
ExecStart=${command.map((part, index) => index ? quote(part).replace(/\$/g, '$$$$') : quote(part)).join(' ')}
${kept.map(name => `Environment=${quote(`${name}=${env[name]}`)}`).join('\n')}
Restart=always
RestartSec=5
KillMode=mixed
TimeoutStopSec=30

[Install]
WantedBy=default.target
`;
}

function systemctl(args, run) {
  const result = run('systemctl', ['--user', ...args], { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Error(`systemd did not accept "${args[0]}": ${(result.stderr || result.error?.message || 'unknown error').trim()}`);
  }
}

/** @returns {{ startsAtBoot: boolean }} False when the service only runs while the person is signed in. */
export function installService({ command, run = spawnSync, env = process.env, platform = process.platform }) {
  if (platform !== 'linux') throw new Error('Only Linux needs this. On macOS and Windows, turn on "Open at login" in the Minnow app.');
  const file = servicePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // PATH and a proxy address can hold private details.
  fs.writeFileSync(file, serviceUnit({ command, env }), { mode: 0o600 });
  systemctl(['daemon-reload'], run);
  systemctl(['enable', SERVICE_NAME], run);
  systemctl(['restart', SERVICE_NAME], run);
  return { startsAtBoot: run('loginctl', ['enable-linger'], { encoding: 'utf8' }).status === 0 };
}

export function uninstallService({ run = spawnSync, env = process.env } = {}) {
  const file = servicePath(env);
  if (!fs.existsSync(file)) return false;
  systemctl(['disable', '--now', SERVICE_NAME], run);
  fs.unlinkSync(file);
  systemctl(['daemon-reload'], run);
  return true;
}
