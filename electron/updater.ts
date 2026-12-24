import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { app } from 'electron';
import electronUpdater from 'electron-updater';
import * as channels from './ipc-channels.js';
import { trustedIpc } from './trusted-ipc.js';
import { PlatformGitHubProvider } from './platform-github-provider.js';
import {
  createInitialUpdaterStatus,
  defaultUpdaterChannel,
  isDeveloperIdSignedCodesignOutput,
  normalizeUpdaterChannel,
  reduceUpdaterStatus,
  releaseNotesToText,
  UPDATER_CHECK_INTERVAL_MS,
  UPDATER_CHECK_HTTP_TIMEOUT_MS,
  UPDATER_CHECK_WATCHDOG_MS,
  createCheckWatchdog,
  type UpdaterChannel,
  type UpdaterEvent,
  type UpdaterStatus,
  type UpdaterUnsupportedReason,
} from './updater-core.js';

const { autoUpdater } = electronUpdater;

const CHANNEL_FILE = 'updater.json';
const FIRST_CHECK_DELAY_MS = 15_000;

let status: UpdaterStatus | null = null;
type Broadcast = (channel: string, status: UpdaterStatus) => void;
let broadcastToShellWindows: Broadcast;
let prepareQuit: (() => Promise<boolean>) | null = null;
let manualCheckInFlight = false;
let checkInFlight = false;
let restartInFlight = false;
let firstCheckTimer: NodeJS.Timeout | null = null;
let intervalTimer: NodeJS.Timeout | null = null;

// Safety net for MIN-1135: the check-phase HTTP has its own per-request timeout,
// but if a check still produces no result this long after it started (any hang
// outside that request), report a timeout instead of staying in "checking" forever.
const checkWatchdog = createCheckWatchdog(UPDATER_CHECK_WATCHDOG_MS, () => {
  const manual = manualCheckInFlight;
  checkInFlight = false;
  manualCheckInFlight = false;
  // Only an open check can time out; a settled status needs no error report.
  if (status?.state !== 'checking') return;
  console.error('[updater] update check timed out');
  dispatch({ kind: 'check-error', message: 'The update check timed out. Try again when you are online.', manual, at: Date.now() });
});

// ── Channel persist ──────────────────────────────────────────────────────────

function minnowHomeDir(): string {
  const override = process.env.MINNOW_HOME;
  if (typeof override === 'string' && override.trim()) return override.trim();
  const homedir = os.homedir();
  if (homedir) return path.join(homedir, '.minnow');
  return path.join(os.tmpdir(), '.minnow');
}

function channelFilePath(): string {
  return path.join(minnowHomeDir(), CHANNEL_FILE);
}

function loadPersistedChannel(): UpdaterChannel {
  try {
    const raw = fs.readFileSync(channelFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as { channel?: unknown };
    return parsed?.channel === 'stable' || parsed?.channel === 'beta'
      ? parsed.channel : defaultUpdaterChannel(app.getVersion());
  } catch {
    return defaultUpdaterChannel(app.getVersion());
  }
}

function persistChannel(channel: UpdaterChannel): void {
  try {
    fs.mkdirSync(minnowHomeDir(), { recursive: true });
    fs.writeFileSync(channelFilePath(), `${JSON.stringify({ channel }, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.error('[updater] could not persist channel:', err);
  }
}

// ── Support detect ───────────────────────────────────────────────────────────

function isMacAppSignedForUpdate(): boolean {
  if (process.platform !== 'darwin' || !app.isPackaged) return false;
  try {
    const result = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=2', process.execPath], {
      encoding: 'utf8',
    });
    return isDeveloperIdSignedCodesignOutput(`${result.stdout ?? ''}${result.stderr ?? ''}`);
  } catch {
    return false;
  }
}

function detectSupport(): { supported: boolean; reason: UpdaterUnsupportedReason | null } {
  if (!app.isPackaged) return { supported: false, reason: 'dev' };
  if (process.platform === 'darwin' && !isMacAppSignedForUpdate()) {
    return { supported: false, reason: 'macos-signing' };
  }
  return { supported: true, reason: null };
}

// ── Updater events ───────────────────────────────────────────────────────────

function dispatch(event: UpdaterEvent): void {
  if (!status) return;
  const next = reduceUpdaterStatus(status, event);
  if (next === status) return;
  status = next;
  // Code lives in workspace views, not the host window's webContents.
  broadcastToShellWindows(channels.UPDATER_STATUS_CHANGED, status);
}

function wireAutoUpdaterEvents(): void {
  autoUpdater.on('checking-for-update', () => {
    dispatch({ kind: 'check-started', manual: manualCheckInFlight, at: Date.now() });
  });

  autoUpdater.on('update-available', (info) => {
    checkWatchdog.clear();
    dispatch({
      kind: 'update-available',
      version: info.version,
      notes: releaseNotesToText(info.releaseNotes),
      at: Date.now(),
    });
  });

  autoUpdater.on('update-not-available', () => {
    checkInFlight = false;
    manualCheckInFlight = false;
    checkWatchdog.clear();
    dispatch({ kind: 'update-not-available', at: Date.now() });
  });

  autoUpdater.on('download-progress', (progress) => {
    dispatch({ kind: 'download-progress', percent: progress.percent });
  });

  autoUpdater.on('update-downloaded', (info) => {
    checkInFlight = false;
    manualCheckInFlight = false;
    checkWatchdog.clear();
    dispatch({
      kind: 'update-downloaded',
      version: info.version,
      notes: releaseNotesToText(info.releaseNotes),
      at: Date.now(),
    });
  });

  autoUpdater.on('error', (err) => {
    const manual = manualCheckInFlight;
    checkInFlight = false;
    manualCheckInFlight = false;
    checkWatchdog.clear();
    console.error('[updater] update check failed:', err?.message ?? err);
    dispatch({
      kind: 'check-error',
      message: err?.message ?? 'Update check failed',
      manual,
      at: Date.now(),
    });
  });
}

// ── Checks ───────────────────────────────────────────────────────────────────

function startCheck(manual: boolean): void {
  if (!status?.supported || checkInFlight) return;
  if (status.state === 'downloading' || status.state === 'ready') return;
  checkInFlight = true;
  manualCheckInFlight = manual;
  checkWatchdog.arm();
  autoUpdater.checkForUpdates()
    // A null result means the updater declined to check and no event will fire;
    // release the in-flight guard instead of waiting for the watchdog.
    .then(result => {
      if (result == null) {
        checkInFlight = false;
        manualCheckInFlight = false;
        checkWatchdog.clear();
      }
    })
    .catch(() => {});
}

function scheduleBackgroundChecks(): void {
  firstCheckTimer = setTimeout(() => {
    startCheck(false);
  }, FIRST_CHECK_DELAY_MS);
  intervalTimer = setInterval(() => {
    startCheck(false);
    dispatch({ kind: 'next-check-scheduled', at: Date.now() + UPDATER_CHECK_INTERVAL_MS });
  }, UPDATER_CHECK_INTERVAL_MS);
  dispatch({ kind: 'next-check-scheduled', at: Date.now() + UPDATER_CHECK_INTERVAL_MS });
}

function registerUpdaterIpc(): void {
  trustedIpc.handle(channels.UPDATER_GET_STATUS, () => status);

  trustedIpc.handle(channels.UPDATER_CHECK_NOW, () => {
    startCheck(true);
    return status;
  });

  trustedIpc.handle(channels.UPDATER_SET_CHANNEL, (_event, rawChannel: unknown) => {
    const channel = normalizeUpdaterChannel(rawChannel);
    if (status && channel !== status.channel) {
      persistChannel(channel);
      dispatch({ kind: 'channel-changed', channel });
      if (status.supported) {
        autoUpdater.allowPrerelease = channel === 'beta';
        startCheck(true);
      }
    }
    return status;
  });

  trustedIpc.handle(channels.UPDATER_RESTART, async () => {
    if (!status?.supported || status.state !== 'ready' || restartInFlight) return false;
    restartInFlight = true;
    try {
      if (!await prepareQuit?.()) {
        restartInFlight = false;
        return false;
      }
      // Apply the downloaded update without an NSIS wizard, then relaunch Minnow.
      autoUpdater.quitAndInstall(true, true);
      return true;
    } catch (err) {
      restartInFlight = false;
      console.error('[updater] could not start installer:', err);
      return false;
    }
  });
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

// Safe to call again; IPC must register once (macOS activate re-runs bootstrap).
export function initUpdater(options: {
  prepareQuitForUpdate: () => Promise<boolean>;
  broadcastToShellWindows: Broadcast;
}): void {
  if (status) return;
  broadcastToShellWindows = options.broadcastToShellWindows;
  prepareQuit = options.prepareQuitForUpdate;
  const { supported, reason } = detectSupport();
  const channel = loadPersistedChannel();

  status = createInitialUpdaterStatus({
    supported,
    unsupportedReason: reason,
    installedVersion: app.getVersion(),
    channel,
  });

  registerUpdaterIpc();
  if (!supported) return;

  autoUpdater.autoDownload = true;
  autoUpdater.setFeedURL({ provider: 'custom', updateProvider: PlatformGitHubProvider, owner: 'henrigrimm', repo: 'minnow', checkTimeoutMs: UPDATER_CHECK_HTTP_TIMEOUT_MS });
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = channel === 'beta';
  autoUpdater.logger = {
    info: (message) => console.log('[updater]', message),
    warn: (message) => console.warn('[updater]', message),
    error: (message) => console.error('[updater]', message),
    debug: () => {},
  };

  wireAutoUpdaterEvents();
  scheduleBackgroundChecks();
}

export function disposeUpdater(): void {
  if (firstCheckTimer) clearTimeout(firstCheckTimer);
  if (intervalTimer) clearInterval(intervalTimer);
  firstCheckTimer = null;
  intervalTimer = null;
  checkWatchdog.clear();
}
