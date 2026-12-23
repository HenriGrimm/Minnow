/**
 * The Splash runtime on this Mac: detect, install, verify, update, roll back,
 * repair and uninstall.
 *
 * Releases are kept side by side under `models-runtime/splash/versions/<v>` and
 * `active.json` names the one in use, so an update is a pointer swap and going
 * back is another. A release is activated only after its archive matches a
 * SHA-256 digest and the unpacked release answers the contract check
 * (inspect.py). The one it replaces stays until the next update.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMinnowHome } from '../../config/home.js';
import { runProcess } from '../../process-runner.js';
import { writeFileAtomic } from '../../runtime/atomic-file.js';
import { assertFreeSpace } from '../../runtime/disk-space.js';
import { withModelArtifactAccess } from '../artifact-access.js';
import { extractArchive } from '../llama-runtime.js';
import {
  compareSplashVersions, isSplashVersion, resolveSplashRelease, SPLASH_PIN, SPLASH_REQUIREMENTS,
} from './release.js';

const FREE_MARGIN_BYTES = 500 * 1024 * 1024;
const STALL_MS = 60_000;
/** Flags Minnow passes. A release without one of them cannot be driven by this Minnow. */
const REQUIRED_OPTIONS = [
  '--host', '--no-webui', '--max-context', '--max-memory', '--kv-format', '--weights', '--activations',
  '--verify-rows', '--max-concurrent-requests', '--max-cache-disk', '--disable-ane', '--idle-release',
  '--served-model-name', '--announce-served-name', '--shutdown-timeout', '--expert-memory',
  '--sampling-default', '--default-reasoning-effort',
];
/** Trees whose files are recorded at install and checked before a load. */
const CHECKED_TREES = ['engine', 'install', 'server', 'python/bin'];

export const SPLASH_UNSUPPORTED_MESSAGE =
  'Splash needs an Apple M3 or newer Mac with macOS 26.4 or later.';

/** @typedef {{ version: string, previous: string | null }} ActivePointer */

/** Test seams: the host description, the network and the helper process. */
let overrides = {};
export function setSplashRuntimeOverridesForTests(next = {}) {
  overrides = next;
  hostSupport = null;
  installJob = null;
  installing = null;
  listeners.clear();
}

// ── Paths ────────────────────────────────────────────────────────────────────

export function getSplashRoot() {
  return path.join(getMinnowHome(), 'models-runtime', 'splash');
}
const versionsDir = () => path.join(getSplashRoot(), 'versions');
const versionDir = (version) => path.join(versionsDir(), version);
const activePath = () => path.join(getSplashRoot(), 'active.json');
const metaPath = (version) => path.join(versionsDir(), `${version}.json`);

/** Splash's own data directory: prepared-model links and its thinking key. Never holds weights. */
export function getSplashDataDir() {
  return path.join(getSplashRoot(), 'data');
}

export function splashPython(root) {
  return path.join(root, 'python', 'bin', 'python3');
}
export function splashLauncher(root) {
  return path.join(root, 'install', 'launcher.py');
}

// ── Host support ─────────────────────────────────────────────────────────────

/** @type {Promise<{ supported: boolean, reason: string | null }> | null} */
let hostSupport = null;

/** Apple silicon generation from the CPU brand string: "Apple M5 Max" is 5. */
export function appleSiliconGeneration(brand) {
  const match = /\bApple M(\d+)\b/i.exec(String(brand ?? ''));
  return match ? Number(match[1]) : null;
}

/** @param {{ platform: string, arch: string, macos: string, brand: string }} host */
export function evaluateSplashHost(host) {
  const no = (reason) => ({ supported: false, reason });
  if (host.platform !== 'darwin' || host.arch !== 'arm64') return no(SPLASH_UNSUPPORTED_MESSAGE);
  const generation = appleSiliconGeneration(host.brand);
  if (!generation || generation < SPLASH_REQUIREMENTS.appleSilicon) {
    return no(`Splash needs an Apple M${SPLASH_REQUIREMENTS.appleSilicon} or newer. This Mac has ${host.brand || 'an unknown chip'}.`);
  }
  const [major = 0, minor = 0] = String(host.macos).split('.').map((part) => Number.parseInt(part, 10) || 0);
  const [needMajor, needMinor] = SPLASH_REQUIREMENTS.macos;
  if (major < needMajor || (major === needMajor && minor < needMinor)) {
    return no(`Splash needs macOS ${needMajor}.${needMinor} or later. This Mac runs ${host.macos || 'an older version'}.`);
  }
  return { supported: true, reason: null };
}

async function readHost() {
  if (overrides.host) return overrides.host;
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    return { platform: process.platform, arch: process.arch, macos: '', brand: '' };
  }
  const read = (command, args) => runProcess(command, args, { timeout: 5_000, signal: null })
    .then((result) => result.stdout.trim(), () => '');
  const [brand, macos] = await Promise.all([
    read('/usr/sbin/sysctl', ['-n', 'machdep.cpu.brand_string']),
    read('/usr/bin/sw_vers', ['-productVersion']),
  ]);
  return { platform: process.platform, arch: process.arch, macos, brand: brand || os.cpus()[0]?.model || '' };
}

/** Whether this machine could run Splash at all. False everywhere but Apple silicon. */
export function detectSplashHost() {
  hostSupport ??= readHost().then(evaluateSplashHost);
  return hostSupport;
}

// ── Helper process ───────────────────────────────────────────────────────────

let helperSource = null;
function readHelperSource() {
  // Read through fs: in a packaged app this file lives inside app.asar, which Python cannot open.
  helperSource ??= fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'inspect.py'), 'utf8');
  return helperSource;
}

export class SplashHelperError extends Error {
  /** @param {string} message @param {string | null} kind */
  constructor(message, kind = null) {
    super(message);
    this.name = 'SplashHelperError';
    this.kind = kind;
  }
}

/** The environment every Splash process gets: its own data directory, no telemetry, no user site. */
export function splashEnvironment(extra = {}) {
  return {
    SPLASH_DATA_DIR: getSplashDataDir(),
    // Splash would otherwise take settings a user exported for their own install.
    SPLASH_API_KEY: undefined,
    SPLASH_PORT: undefined,
    SPLASH_REASONING_EFFORT: undefined,
    SPLASH_DEFAULT_REASONING_EFFORT: undefined,
    SPLASH_THINKING_TOKEN_BUDGET: undefined,
    SPLASH_STRICT_THINKING: undefined,
    SPLASH_THINKING_END_TEXT: undefined,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONHOME: undefined,
    PYTHONPATH: undefined,
    HF_HUB_DISABLE_TELEMETRY: '1',
    HF_HUB_CACHE: path.join(getSplashRoot(), 'headers'),
    ...extra,
  };
}

/**
 * Put one question to a Splash release. `root` defaults to the active one.
 * @param {Record<string, unknown>} request
 * @param {{ root?: string, token?: string, timeoutMs?: number, signal?: AbortSignal }} [opts]
 */
export async function askSplash(request, opts = {}) {
  if (overrides.ask) return overrides.ask(request, opts);
  const root = opts.root ?? (await requireActiveSplash()).root;
  await fsp.mkdir(getSplashDataDir(), { recursive: true });
  const result = await runProcess(splashPython(root), ['-I', '-B', '-c', readHelperSource(), root, JSON.stringify(request)], {
    timeout: opts.timeoutMs ?? 60_000,
    env: splashEnvironment(opts.token ? { HF_TOKEN: opts.token } : {}),
    ignoreStdin: true,
    signal: opts.signal ?? null,
  });
  const line = result.stdout.trim().split('\n').at(-1) ?? '';
  let answer;
  try {
    answer = JSON.parse(line);
  } catch {
    const detail = result.stderr.trim().split('\n').at(-1) || `exit ${result.code}`;
    throw new SplashHelperError(result.timedOut ? 'Splash took too long to check this model.' : `Splash could not run its check: ${detail}`, 'runtime');
  }
  if (answer?.error) throw new SplashHelperError(answer.error, answer.kind ?? null);
  return answer;
}

// ── Installed state ──────────────────────────────────────────────────────────

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** @returns {Promise<ActivePointer | null>} */
async function readActive() {
  const active = await readJson(activePath());
  return isSplashVersion(active?.version)
    ? { version: active.version, previous: isSplashVersion(active.previous) ? active.previous : null }
    : null;
}

async function writeActive(active) {
  await fsp.mkdir(getSplashRoot(), { recursive: true });
  await writeFileAtomic(activePath(), `${JSON.stringify(active, null, 2)}\n`);
}

/** Record the verified install's file stamps. A rewrite is damage even at identical size. */
async function recordFiles(root) {
  const files = {};
  for (const tree of CHECKED_TREES) {
    const walk = async (dir) => {
      for (const entry of await fsp.readdir(path.join(root, dir), { withFileTypes: true })) {
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) await walk(relative);
        else if (entry.isFile()) {
          const { size, mtimeMs, mode } = await fsp.stat(path.join(root, relative));
          files[relative] = { size, mtimeMs, mode };
        }
      }
    };
    await walk(tree);
  }
  return files;
}

/** The first problem with an installed version's files, or null. */
async function findDamage(version) {
  const meta = await readJson(metaPath(version));
  if (!meta?.files) return 'Its install record is missing.';
  const root = versionDir(version);
  const checks = await Promise.all(Object.entries(meta.files).map(async ([name, expected]) => {
    const stat = await fsp.stat(path.join(root, name)).catch(() => null);
    if (typeof expected === 'number') return stat?.size === expected ? null : name;
    return stat && expected && stat.size === expected.size && stat.mtimeMs === expected.mtimeMs && stat.mode === expected.mode ? null : name;
  }));
  const bad = checks.find(Boolean);
  return bad ? `${bad} is missing or changed.` : null;
}

/**
 * @typedef {object} SplashStatus
 * @property {boolean} supported This Mac can run Splash.
 * @property {string | null} reason Why not.
 * @property {boolean} installed Installed and intact.
 * @property {boolean} damaged Installed, but its files changed. Repair reinstalls the same version.
 * @property {string | null} damage
 * @property {string | null} version
 * @property {string | null} previousVersion Kept for going back.
 * @property {string} pinnedVersion
 * @property {number} sizeBytes On disk, both versions.
 * @property {number} downloadBytes What an install would download.
 * @property {object | null} contract What the release said it supports.
 */

/** @returns {Promise<SplashStatus>} */
export async function getSplashStatus() {
  if (overrides.status) return overrides.status();
  const host = await detectSplashHost();
  const active = await readActive();
  const base = {
    supported: host.supported,
    reason: host.reason,
    installed: false,
    damaged: false,
    damage: null,
    version: null,
    previousVersion: null,
    pinnedVersion: SPLASH_PIN.version,
    sizeBytes: 0,
    downloadBytes: SPLASH_PIN.sizeBytes,
    contract: null,
  };
  if (!active) return base;
  const [damage, meta, previousMeta] = await Promise.all([
    findDamage(active.version),
    readJson(metaPath(active.version)),
    active.previous ? readJson(metaPath(active.previous)) : null,
  ]);
  return {
    ...base,
    installed: host.supported && !damage,
    damaged: Boolean(damage),
    damage,
    version: active.version,
    previousVersion: previousMeta ? active.previous : null,
    sizeBytes: (Number(meta?.sizeBytes) || 0) + (Number(previousMeta?.sizeBytes) || 0),
    contract: meta?.contract ?? null,
  };
}

/** @returns {Promise<{ version: string, root: string, contract: any }>} */
export async function requireActiveSplash() {
  const status = await getSplashStatus();
  if (!status.supported) throw new Error(status.reason ?? SPLASH_UNSUPPORTED_MESSAGE);
  if (status.damaged) throw new Error(`The Splash runtime is damaged. ${status.damage} Repair it in Models → Engine.`);
  if (!status.installed) throw new Error('Splash is not installed. Install it from Models → Engine.');
  return { version: status.version, root: versionDir(status.version), contract: status.contract };
}

// ── Install job ──────────────────────────────────────────────────────────────

/** @typedef {{ phase: 'installing' | 'completed' | 'failed', version: string, percent: number, message: string, receivedBytes: number, totalBytes: number, error: string | null }} SplashInstallJob */

/** @type {SplashInstallJob | null} */
let installJob = null;
/** @type {Promise<SplashStatus> | null} */
let installing = null;
/** @type {Set<(job: SplashInstallJob) => void>} */
const listeners = new Set();

export function getSplashInstallJob() {
  return installJob;
}

export function subscribeSplashInstall(listener) {
  if (installJob) listener(installJob);
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setJob(patch) {
  installJob = { phase: 'installing', version: '', percent: 0, message: '', receivedBytes: 0, totalBytes: 0, error: null, ...installJob, ...patch };
  for (const listener of [...listeners]) {
    try { listener(installJob); } catch { /* A closed stream must not stop an install. */ }
  }
}

/** Download to `dest`, resuming a partial file, and check its SHA-256 before it gets its name. */
export async function downloadVerified({ url, dest, sha256, sizeBytes, signal, onProgress, request = fetch }) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const partial = `${dest}.partial`;
  const hashFile = async (file) => {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash;
  };
  if (await fsp.stat(dest).then((stat) => stat.isFile(), () => false)) {
    if ((await hashFile(dest)).digest('hex') === sha256) { onProgress?.(sizeBytes, sizeBytes); return dest; }
    await fsp.rm(dest, { force: true });
  }
  let offset = await fsp.stat(partial).then((stat) => stat.size, () => 0);
  if (sizeBytes > 0 && offset > sizeBytes) { await fsp.rm(partial, { force: true }); offset = 0; }
  const controller = new AbortController();
  let stall = setTimeout(() => controller.abort(new Error('The download stalled. Try again to resume it.')), STALL_MS);
  try {
    const res = await request(url, {
      headers: { 'User-Agent': 'minnow-splash-runtime', ...(offset ? { Range: `bytes=${offset}-` } : {}) },
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    });
    if (res.status === 416) {
      await res.body?.cancel();
    } else {
      if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}).`);
      if (res.status !== 206) offset = 0;
      const total = sizeBytes || offset + (Number(res.headers.get('content-length')) || 0);
      const file = await fsp.open(partial, offset ? 'a' : 'w');
      try {
        let received = offset;
        for await (const chunk of res.body) {
          clearTimeout(stall);
          stall = setTimeout(() => controller.abort(new Error('The download stalled. Try again to resume it.')), STALL_MS);
          await file.write(chunk);
          received += chunk.length;
          onProgress?.(received, total);
        }
      } finally {
        await file.close();
      }
    }
  } finally {
    clearTimeout(stall);
  }
  const digest = (await hashFile(partial)).digest('hex');
  if (digest !== sha256) {
    await fsp.rm(partial, { force: true });
    throw new Error('The download did not match its published checksum and was deleted. Try again.');
  }
  await fsp.rename(partial, dest);
  return dest;
}

/** What a release must answer before Minnow uses it. */
export function contractProblem(contract, release) {
  if (contract?.version !== release.version) return `it reports version ${contract?.version ?? 'unknown'}`;
  if (release.commit && contract.commit !== release.commit) return 'it was built from a different commit';
  const missing = REQUIRED_OPTIONS.filter((flag) => !contract.options?.includes(flag));
  if (missing.length) return `it no longer has ${missing.join(', ')}`;
  if (!contract.families || !Object.keys(contract.families).length) return 'it lists no models';
  return null;
}

async function installVersion(version, { signal, onProgress }) {
  const release = await (overrides.resolveRelease ?? resolveSplashRelease)(version);
  setJob({ phase: 'installing', version, percent: 1, message: `Downloading Splash ${version}`, receivedBytes: 0, totalBytes: release.sizeBytes, error: null });
  const root = getSplashRoot();
  await fsp.mkdir(versionsDir(), { recursive: true });
  await assertFreeSpace({
    dir: root, needBytes: release.sizeBytes + SPLASH_PIN.installedBytes + FREE_MARGIN_BYTES,
    subject: 'The Splash runtime', place: 'the drive with your models',
  });

  const archive = path.join(root, 'downloads', release.asset);
  let emittedAt = 0;
  await downloadVerified({
    url: release.url, dest: archive, sha256: release.sha256, sizeBytes: release.sizeBytes, signal, request: overrides.fetch ?? fetch,
    onProgress: (received, total) => {
      onProgress?.(received, total);
      if (Date.now() - emittedAt < 200) return;
      emittedAt = Date.now();
      setJob({ percent: total ? Math.min(85, Math.round((received / total) * 85)) : 0, receivedBytes: received, totalBytes: total });
    },
  });

  setJob({ percent: 88, message: 'Unpacking Splash', receivedBytes: release.sizeBytes });
  // Unpack beside the live version, so a failure leaves it untouched.
  const staging = await fsp.mkdtemp(path.join(root, '.install-'));
  try {
    await (overrides.extract ?? extractArchive)(archive, staging);
    const [top] = (await fsp.readdir(staging, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    if (!top) throw new Error('The Splash archive was empty.');
    const unpacked = path.join(staging, top.name);

    setJob({ percent: 95, message: 'Checking Splash on this Mac' });
    const device = await askSplash({ op: 'device' }, { root: unpacked });
    if (!device.supported) throw new Error(device.reason || SPLASH_UNSUPPORTED_MESSAGE);
    const contract = await askSplash({ op: 'contract' }, { root: unpacked });
    const problem = contractProblem(contract, release);
    if (problem) throw new Error(`Splash ${version} cannot be used by this version of Minnow: ${problem}. The installed runtime was kept.`);

    const files = await recordFiles(unpacked);
    signal?.throwIfAborted();
    // Swapping directories must not race a load that is reading them.
    await withModelArtifactAccess([versionDir(version)], true, async () => {
      const destination = versionDir(version);
      const previous = path.join(staging, '.previous');
      const replacing = await fsp.rename(destination, previous).then(() => true, err => {
        if (err.code === 'ENOENT') return false;
        throw err;
      });
      try {
        await fsp.rename(unpacked, destination);
        await writeFileAtomic(metaPath(version), `${JSON.stringify({
          version, sha256: release.sha256, sizeBytes: SPLASH_PIN.installedBytes, installedAt: new Date().toISOString(), contract, files,
        }, null, 2)}\n`);
      } catch (err) {
        await fsp.rename(destination, unpacked).catch(() => {});
        if (replacing) await fsp.rename(previous, destination);
        throw err;
      }
    });
  } finally {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
  // The archive is only kept while it can still resume.
  await fsp.rm(path.join(root, 'downloads'), { recursive: true, force: true }).catch(() => {});
}

/** Delete every version but the active one and the one it replaced. */
async function pruneVersions(active) {
  const keep = new Set([active.version, active.previous].filter(Boolean));
  for (const name of await fsp.readdir(versionsDir()).catch(() => [])) {
    const version = name.replace(/\.json$/, '');
    if (isSplashVersion(version) && !keep.has(version)) {
      await fsp.rm(path.join(versionsDir(), name), { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Install Splash, or update to `version`. Concurrent callers share one install.
 * @param {{ version?: string, reinstall?: boolean, signal?: AbortSignal, onProgress?: (received: number, total: number) => void }} [opts]
 * @returns {Promise<SplashStatus>}
 */
export function installSplash(opts = {}) {
  if (installing) return installing;
  const run = async () => {
    const status = await getSplashStatus();
    if (!status.supported) throw new Error(status.reason ?? SPLASH_UNSUPPORTED_MESSAGE);
    // Repair keeps the version in use. A first install takes the pinned one.
    const version = opts.version ?? status.version ?? SPLASH_PIN.version;
    if (status.installed && status.version === version && !opts.reinstall) return status;
    try {
      const alreadyThere = !opts.reinstall && version !== status.version && !(await findDamage(version));
      if (!alreadyThere) await installVersion(version, opts);
      const previous = status.version && status.version !== version ? status.version : status.previousVersion;
      const active = { version, previous };
      await writeActive(active);
      await pruneVersions(active);
      setJob({ phase: 'completed', version, percent: 100, message: `Splash ${version} is ready`, error: null });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setJob({ phase: 'failed', version, percent: 0, message, error: message });
      throw err;
    }
    return getSplashStatus();
  };
  installing = run().finally(() => { installing = null; });
  return installing;
}

/** Go back to the version the last update replaced. */
export async function rollbackSplash() {
  if (installing) throw new Error('Wait for the Splash install to finish.');
  const active = await readActive();
  if (!active?.previous) throw new Error('There is no earlier Splash version to go back to.');
  const damage = await findDamage(active.previous);
  if (damage) throw new Error(`Splash ${active.previous} cannot be restored. ${damage}`);
  await writeActive({ version: active.previous, previous: active.version });
  return getSplashStatus();
}

/** Remove every installed version. Models, assistants and saved settings stay. */
export async function uninstallSplash() {
  if (installing) throw new Error('Wait for the Splash install to finish.');
  await withModelArtifactAccess([getSplashRoot()], true, () => fsp.rm(getSplashRoot(), { recursive: true, force: true }));
  installJob = null;
  return getSplashStatus();
}

/** License and notices as the installed release ships them. */
export async function readSplashNotices() {
  const { root, version } = await requireActiveSplash();
  const [license, notices] = await Promise.all(['LICENSE', 'THIRD_PARTY_NOTICES'].map((name) => fsp.readFile(path.join(root, name), 'utf8')));
  return { version, license, notices };
}

export { compareSplashVersions };
