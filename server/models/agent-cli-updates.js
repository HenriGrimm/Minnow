import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { AGENT_CLI_DEFINITIONS, clearAgentCliModelCatalogCache } from './agent-cli-catalog.js';
import { detectAgentCli, verifyAgentCliAuth } from './agent-cli-detect.js';
import { getAgentCliProviderConfig } from '../providers/store.js';
import {
  applyAgentCliCaptureEnv,
  cursorAgentVersionSortKey,
  resolveAgentCliBin,
  resolveWindowsNpmAgentCliUpdate,
} from '../generations/agent-cli/resolve-bin.js';
import { beginAgentCliMaintenance } from '../generations/agent-cli/admission.js';
import { cliSessionIsIdle, disposeCliSessions } from '../generations/agent-cli/lifecycle.js';
import { runProcess } from '../process-runner.js';
import { installWindowsCursorRelease, windowsCursorVersionsDir } from './cursor-windows-update.js';

const VERSION = /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?=\s|$)/i;
const CURSOR_VERSION = /\b(\d{4}\.\d{1,2}\.\d{1,2}(?:-\d{2}-\d{2}-\d{2})?-[a-f0-9]{6,40})\b/i;
const CURSOR_WINDOWS_UPDATE_URL = 'https://cursor.com/install?win32=true&update=true&channel=prod';
/** The manifest Antigravity's own installers read (`manifests/<os>_<arch>.json`). */
export function antigravityManifestUrl(platform = process.platform, arch = process.arch) {
  const os = { darwin: 'darwin', linux: 'linux', win32: 'windows' }[platform];
  const cpu = { x64: 'amd64', arm64: 'arm64' }[arch];
  return os && cpu ? `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${os}_${cpu}.json` : null;
}

const FEEDS = {
  claude: 'https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest',
  codex: 'https://registry.npmjs.org/@openai%2fcodex/latest',
  cursor: process.platform === 'win32' ? CURSOR_WINDOWS_UPDATE_URL : 'https://cursor.com/install',
  antigravity: antigravityManifestUrl(),
};

export function parseCliVersion(kind, text) {
  return String(text ?? '').match(kind === 'cursor' ? CURSOR_VERSION : VERSION)?.[1] ?? null;
}

export function compareCliVersions(kind, installed, latest) {
  if (installed === latest) return 'current';
  if (kind === 'cursor') {
    const a = cursorAgentVersionSortKey(installed);
    const b = cursorAgentVersionSortKey(latest);
    // Different hashes from the same date have no reliable order.
    return a === b ? 'unavailable' : a < b ? 'available' : 'current';
  }
  const a = installed.split(/[.-]/, 3).map(Number);
  const b = latest.split(/[.-]/, 3).map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? 'available' : 'current';
  }
  return installed.includes('-') && !latest.includes('-') ? 'available' : 'current';
}

async function detect(kind, fresh, verify = false) {
  const { profile, secrets } = await getAgentCliProviderConfig(kind);
  const detection = await (verify ? verifyAgentCliAuth : detectAgentCli)(kind,
    { binPath: profile?.agentCli?.binPath, cliToken: secrets.cliToken, fresh });
  return { ...detection, enabled: profile?.enabled === true };
}

async function readLatestVersion(kind, request) {
  if (!FEEDS[kind]) return null;
  const response = await request(FEEDS[kind], { signal: AbortSignal.timeout(8_000) });
  if (!response.ok || !response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let raw = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
      if (raw.length > 128 * 1024) return null;
    }
    raw += decoder.decode();
  } finally { await reader.cancel().catch(() => {}); }
  if (kind === 'cursor') {
    // Read the artifact version from the platform's official installer as text.
    const artifact = raw.match(/https:\/\/downloads\.cursor\.com\/lab\/([^/]+)\//)?.[1];
    const version = parseCliVersion(kind, artifact);
    return version === artifact ? version : null;
  }
  const version = parseCliVersion(kind, JSON.parse(raw).version);
  return version?.includes('-') ? null : version;
}

export function createAgentCliUpdates(deps = {}) {
  const detectCli = deps.detect ?? detect;
  const request = deps.fetch ?? globalThis.fetch;
  const run = deps.run ?? runProcess;
  const feeds = new Map();
  const running = new Map();
  let checking;
  let lastCheck = 0;
  let lastResult;

  function cacheFeed(kind, version, at = Date.now()) {
    if (feeds.get(kind)?.at > at) return;
    feeds.set(kind, { version, at, expiresAt: at + (version ? 4 * 60 * 60_000 : 5 * 60_000) });
  }

  async function scan(force) {
    if (checking) return checking;
    const now = Date.now();
    if (lastResult && now - lastCheck < (force ? 5_000 : 60_000)) return lastResult;
    checking = Promise.all(Object.values(AGENT_CLI_DEFINITIONS).map(async ({ kind, label }) => {
      if (running.has(kind)) return lastResult?.items.find(item => item.kind === kind) ?? null;
      const detection = await detectCli(kind, force);
      if (!detection.installed) return null;
      // A CLI the user has not turned on in Minnow is listed, but only an explicit
      // check reads its release feed: background polls are for the ones in use.
      const enabled = detection.enabled !== false;
      const installedVersion = parseCliVersion(kind, detection.version);
      let feed = feeds.get(kind);
      if (installedVersion && (enabled || force) && (!feed || now >= feed.expiresAt || (force && now - feed.at >= 60_000))) {
        const version = await readLatestVersion(kind, request).catch(() => null);
        cacheFeed(kind, version, now);
        feed = feeds.get(kind);
      }
      const latestVersion = feed?.version ?? null;
      return { kind, label, installedVersion, latestVersion, enabled,
        state: installedVersion && latestVersion ? compareCliVersions(kind, installedVersion, latestVersion) : 'unavailable' };
    })).then(rows => {
      lastCheck = Date.now();
      return lastResult = { items: rows.filter(Boolean), checkedAt: lastCheck };
    }).finally(() => { checking = undefined; });
    return checking;
  }

  async function updateWindowsCursor(versionsDir, before, label) {
    const latest = await readLatestVersion('cursor', request).catch(() => null);
    if (!latest) throw new Error(`Could not update ${label}. Cursor's release information is unavailable. Check your connection and retry.`);
    cacheFeed('cursor', latest);
    const previous = parseCliVersion('cursor', before.version);
    const state = previous ? compareCliVersions('cursor', previous, latest) : 'available';
    if (state === 'current') return { installedVersion: previous };
    if (state === 'unavailable') throw new Error(`Could not update ${label}. Cursor's release could not be ordered against your installed version.`);

    const signal = AbortSignal.timeout(180_000);
    let failure;
    try {
      await installWindowsCursorRelease(versionsDir, latest, {
        request, run, signal, parseVersion: text => parseCliVersion('cursor', text),
      });
    } catch (error) { failure = error; }
    clearAgentCliModelCatalogCache('cursor');
    const installedVersion = parseCliVersion('cursor', (await detectCli('cursor', true, true)).version);
    if (installedVersion && compareCliVersions('cursor', installedVersion, latest) === 'current') return { installedVersion };
    const reason = signal.aborted ? 'The updater timed out. Check your connection and retry.'
      : failure?.code ? 'The Windows package could not be installed. Check installation permissions and available disk space.'
        : failure?.message || 'Minnow could not start the new version. Retry the update.';
    throw new Error(`Could not update ${label}. ${reason}`);
  }

  function update(kind) {
    if (running.has(kind)) return running.get(kind);
    const { providerId, label } = AGENT_CLI_DEFINITIONS[kind];
    const release = beginAgentCliMaintenance(providerId);
    if (!release) throw new Error(`Finish or stop active ${label} work before updating.`);
    const work = (async () => {
      await disposeCliSessions(session => session.providerId === providerId && (session.closed || cliSessionIsIdle(session)));
      const before = await detectCli(kind, true);
      if (!before.resolvedCommand) throw new Error(`${label} is not installed.`);
      if (process.platform === 'win32' && kind === 'cursor') {
        const versions = windowsCursorVersionsDir(before);
        if (versions) return updateWindowsCursor(versions, before, label);
      }
      let invocation = process.platform === 'win32'
        ? await resolveWindowsNpmAgentCliUpdate(kind, before.resolvedBinPath) : null;
      if (!invocation) {
        const bin = process.platform === 'win32' && kind === 'codex' && before.resolvedBinPath?.toLowerCase().endsWith('.cmd')
          ? await resolveAgentCliBin({ kind, binPath: before.resolvedBinPath, forUpdate: true })
          : { command: before.resolvedCommand, argsPrefix: before.resolvedArgsPrefix };
        invocation = { command: bin.command, args: [...bin.argsPrefix, 'update'] };
      }
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-cli-update-'));
      const signal = AbortSignal.timeout(180_000);
      let result;
      try {
        result = await run(invocation.command, invocation.args, {
          cwd,
          env: applyAgentCliCaptureEnv(process.env, invocation.command),
          ignoreStdin: true,
          timeout: 185_000,
          // Installation belongs to the host even if the renderer navigates away.
          signal,
        }).catch(() => null);
      } finally { await fs.rm(cwd, { recursive: true, force: true }).catch(() => {}); }
      clearAgentCliModelCatalogCache(kind);
      const after = await detectCli(kind, true, true);
      const installedVersion = parseCliVersion(kind, after.version);
      if (result?.code !== 0) {
        const output = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`;
        const reason = signal.aborted ? 'The updater timed out. Check your connection and retry.'
          : /\b(?:ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED)\b/i.test(output)
            ? 'The updater could not reach the download server. Check your network or proxy and retry.'
            : /\b(?:EBUSY|EPERM|EACCES|ERROR_SHARING_VIOLATION)\b/i.test(output)
              ? 'The updater could not replace the installation. Close other CLI sessions and check install permissions.'
              : 'Run the updater in a terminal to see its output.';
        throw new Error(`Could not update ${label}. ${reason}`);
      }
      if (!installedVersion) {
        throw new Error(`${label} could not start after updating. Repair the installation using its original installer.`);
      }
      return { installedVersion };
    })().finally(() => {
      running.delete(kind);
      release();
      // A check that started before the update must not repopulate stale versions.
      const invalidate = () => { lastResult = undefined; };
      invalidate();
      void checking?.then(invalidate, invalidate);
    });
    running.set(kind, work);
    return work;
  }
  async function check(force = false) {
    return { ...await scan(force), installing: [...running.keys()] };
  }
  return { check, update };
}
