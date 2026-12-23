/**
 * `minnow serve`: this computer's Minnow without a window, for a machine that
 * stays on. Other computers open it from their own Minnow. `minnow link` and
 * `minnow status` talk to whichever Minnow is using the data folder.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readRemoteConfig, writeRemoteConfig } from '../remote/config.js';
import { getHostDisplayName } from '../remote/host-name.js';
import { askRunningMinnow, clearServeState, findRunningMinnow, writeServeState } from './run-state.js';
import { installService, uninstallService } from './service.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { version } = createRequire(import.meta.url)('../../package.json');
const LAN_CHECK_MS = 30_000;
const START_TIMEOUT_MS = 90_000;
const SIGN_IN_TIMEOUT_MS = 15 * 60_000;

const HELP = `Usage: minnow serve [options]

Run Minnow on this computer without a window. Open it from the Minnow app on
another computer: Settings → Devices → Add a computer.

Options:
  --anywhere    Reach it from any network, through your Tailscale account (encrypted)
  --lan         Reach it from this private network only (not encrypted)
  --install     Start with this computer and after a crash (Linux with systemd)
  --uninstall   Stop, and no longer start with this computer
  -h, --help    Show this help

--anywhere and --lan are remembered. Minnow never answers on a public address
itself. A computer that connects can use this one's files and terminal.
`;

const out = text => process.stdout.write(`${text}\n`);
const fail = text => { process.stderr.write(`${text}\n`); return 1; };

/** @returns {Promise<number | null>} An exit code, or null while the server runs. */
export async function runServeCli(argv) {
  try {
    const [command, ...flags] = argv;
    if (command === 'serve') return await serve(flags);
    if (flags.length && !flags.every(flag => flag === '-h' || flag === '--help')) return fail(`minnow ${command} takes no options.`);
    if (flags.length) { out(HELP); return 0; }
    const running = findRunningMinnow();
    if (!running) return fail('Minnow is not running. Start it with: minnow serve');
    return command === 'link' ? await printLink(running.url) : await printStatus(running);
  } catch (error) {
    return fail(`minnow ${argv[0]}: ${error instanceof Error ? error.message : error}`);
  }
}

async function serve(flags) {
  const known = ['--anywhere', '--lan', '--install', '--uninstall', '-h', '--help'];
  const unknown = flags.find(flag => !known.includes(flag));
  if (unknown) return fail(`Unknown option ${unknown}. See: minnow serve --help`);
  const has = flag => flags.includes(flag);
  if (has('-h') || has('--help')) { out(HELP); return 0; }
  if (has('--uninstall')) {
    out(uninstallService() ? 'Minnow no longer starts with this computer. Your chats and settings are kept.' : 'Minnow was not set to start with this computer.');
    return 0;
  }
  const entry = path.join(APP_ROOT, 'electron', 'dist', 'backend-host.js');
  if (![entry, path.join(APP_ROOT, 'dist', 'index.html')].every(file => fs.existsSync(file))) {
    return fail('This copy of Minnow is not built yet. Run: npm run build && npm run electron:build && node scripts/build-headless-runner.mjs');
  }

  const running = findRunningMinnow();
  if (running && !(has('--install') && running.served)) return fail(`Minnow is already running here (process ${running.pid}). For a link: minnow link`);
  if (has('--anywhere') || has('--lan')) {
    await writeRemoteConfig({ ...(has('--anywhere') ? { anywhere: { enabled: true } } : {}), ...(has('--lan') ? { lan: { enabled: true } } : {}) });
  }
  const config = await readRemoteConfig();
  if (!config.anywhere.enabled && !config.lan.enabled) {
    return fail(`Choose how other computers reach this one:
  minnow serve --anywhere   from any network, through your Tailscale account (encrypted)
  minnow serve --lan        from this private network only (not encrypted)`);
  }

  if (has('--install')) {
    const { startsAtBoot } = installService({ command: [process.env.MINNOW_LAUNCHER || process.execPath, ...(process.env.MINNOW_LAUNCHER ? [] : [path.join(APP_ROOT, 'bin', 'minnow.mjs')]), 'serve'] });
    out('Minnow now starts with this computer and restarts after a crash.');
    if (!startsAtBoot) out('It stops when you sign out. To keep it running, run once: sudo loginctl enable-linger "$USER"');
    return printLink(await waitUntilRunning(running?.pid));
  }
  await runServer(entry);
  return null;
}

/** @param {number} [replaced] The process a restart is replacing. */
async function waitUntilRunning(replaced) {
  for (const until = Date.now() + START_TIMEOUT_MS; Date.now() < until; await delay(500)) {
    const host = findRunningMinnow();
    if (host?.served && host.pid !== replaced) return host.url;
  }
  throw new Error('Minnow did not start in time. See what happened with: journalctl --user -u minnow');
}

async function runServer(entry) {
  if (process.env.MINNOW_RESOURCES) {
    // The same place the desktop app keeps its helpers.
    Object.defineProperty(process, 'resourcesPath', { value: process.env.MINNOW_RESOURCES, configurable: true });
  }
  // The desktop app's guard against a native crash in V8's fast JSON path, which arrived with Node 24.
  if (Number.parseInt(process.versions.node, 10) >= 24) await import(new URL('./json-runtime.js', pathToFileURL(entry)).href);
  const { recordFailure, startBackendHost, stopBackendHost } = await import(pathToFileURL(entry).href);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearServeState();
    // systemd gives up after 30 seconds; a second Ctrl+C should not be needed before that.
    setTimeout(() => process.exit(1), 25_000).unref();
    await stopBackendHost().catch(error => recordFailure('serve-shutdown-failed', error));
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  // Nobody is watching a window here: leave, so the service starts a clean one.
  for (const kind of ['uncaughtException', 'unhandledRejection']) {
    process.on(kind, error => { if (!stopping) { recordFailure(`serve-${kind}`, error); process.exit(1); } });
  }

  const host = await startBackendHost(APP_ROOT, { packaged: true, privateAddressOnly: true, cancelled: () => stopping });
  if (!host || stopping) return;
  writeServeState(host.url);
  out(`Minnow ${version} is running on ${getHostDisplayName()}.`);
  const { keepLanIngress } = await import('../remote/ingress-manager.js');
  setInterval(() => void keepLanIngress().catch(error => console.warn('[remote]', error)), LAN_CHECK_MS).unref();
  // A link is a key to this computer, so it goes to the person's screen and never to a log.
  if (process.stdout.isTTY) {
    await printLink(host.url).catch(error => fail(error.message));
    out('\nPress Ctrl+C to stop. To start Minnow with this computer: minnow serve --install');
  } else out('To connect another computer, run: minnow link');
}

/** Waits for the person to finish Tailscale's steps, then prints a link that works once. */
async function printLink(url) {
  let shown = '';
  for (const until = Date.now() + SIGN_IN_TIMEOUT_MS; Date.now() < until; await delay(1500)) {
    const { lan, anywhere } = await askRunningMinnow(url, '/api/remote/status');
    const step = anywhere.state === 'needs-login' ? `Sign in to Tailscale to reach this computer from anywhere:\n  ${anywhere.authUrl}`
      : anywhere.state === 'needs-approval' ? `Approve this in Tailscale, then wait here:\n  ${anywhere.url}` : '';
    if (step && step !== shown) out(`\n${step}`);
    shown = step || shown;
    if (anywhere.state === 'ready' || (lan.state === 'on' && anywhere.state === 'off')) break;
    const problem = anywhere.state === 'unavailable' ? 'This copy of Minnow does not include Anywhere access.'
      : anywhere.state === 'off' && lan.state !== 'starting' ? lan.error?.message ?? 'Other computers cannot reach this one yet. Run: minnow serve --help' : '';
    if (problem) {
      if (lan.state !== 'on') return fail(problem);
      out(problem);
      break;
    }
  }
  const session = await askRunningMinnow(url, '/api/auth/connect-sessions', { method: 'POST' });
  const [target] = session.targets;
  out(`\nConnect link (works once, for 10 minutes):\n  ${target.url}\n`);
  out('In the Minnow app on your computer, open Settings → Devices → Add a computer and paste it.');
  out('That computer will be able to use this one’s files and terminal.');
  if (target.kind === 'lan') out('The home network connection is not encrypted. Use it only on a network you trust.');
  return 0;
}

async function printStatus({ url, pid, served }) {
  const { lan, anywhere } = await askRunningMinnow(url, '/api/remote/status');
  out(`Minnow ${version} on ${getHostDisplayName()} (process ${pid}${served ? '' : ', the app'})`);
  out(`Anywhere: ${{ off: 'off', ready: anywhere.url, starting: 'connecting', unavailable: 'not in this copy of Minnow',
    'needs-login': `waiting for sign-in at ${anywhere.authUrl}`, 'needs-approval': `waiting for approval at ${anywhere.url}` }[anywhere.state] ?? anywhere.message}`);
  out(`Private network: ${lan.state === 'on' ? lan.urls.join(' ') : lan.error?.message ?? 'off'}`);
  return 0;
}
