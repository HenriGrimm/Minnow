/**
 * Locate and spawn the GitHub CLI.
 *
 * Apps launched from Finder/Dock on macOS inherit launchd's PATH
 * (/usr/bin:/bin:/usr/sbin:/sbin), which never includes Homebrew. A bare
 * spawn('gh') then fails with ENOENT even though `gh` works in Terminal — git
 * keeps working only because /usr/bin/git ships with the OS. So on Unix we
 * also probe the well-known package-manager bin dirs and put them on the
 * child's PATH, so gh's own subprocesses (git, credential helpers) resolve too.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../process-runner.js';

/** @returns {string[]} */
export function extraUnixBinDirs(home = os.homedir()) {
  return [
    '/opt/homebrew/bin', // Homebrew, Apple silicon
    '/usr/local/bin', // Homebrew, Intel; official .pkg installer
    '/opt/local/bin', // MacPorts
    '/home/linuxbrew/.linuxbrew/bin',
    path.join(home, '.linuxbrew', 'bin'),
    path.join(home, '.nix-profile', 'bin'),
    '/run/current-system/sw/bin', // nix-darwin / NixOS
    '/nix/var/nix/profiles/default/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, 'bin'),
    '/snap/bin',
  ];
}

function isExecutable(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * PATH with the extra bin dirs appended (existing entries keep precedence).
 * @param {string} [current]
 * @param {string[]} [extra]
 */
export function augmentUnixPath(current = process.env.PATH ?? '', extra = extraUnixBinDirs()) {
  const parts = current.split(path.delimiter).filter(Boolean);
  for (const dir of extra) {
    if (!parts.includes(dir)) parts.push(dir);
  }
  return parts.join(path.delimiter);
}

/**
 * Absolute path to `gh`, or bare 'gh' when it can't be located (spawn then
 * fails the usual way). Not cached, so installing gh while Minnow runs works.
 * @param {{ platform?: string, pathEnv?: string, extraDirs?: string[] }} [opts]
 */
export function resolveGhCommand({
  platform = process.platform,
  pathEnv = process.env.PATH ?? '',
  extraDirs = extraUnixBinDirs(),
} = {}) {
  if (platform === 'win32') return 'gh';
  for (const dir of augmentUnixPath(pathEnv, extraDirs).split(path.delimiter)) {
    const candidate = path.join(dir, 'gh');
    if (isExecutable(candidate)) return candidate;
  }
  return 'gh';
}

// ── Windows ─────────────────────────────────────────────────────────────────
//
// A process keeps the PATH it started with. `winget install GitHub.cli` (or the
// MSI, scoop, choco) updates PATH in the registry, so Minnow would not find gh
// until it restarts. On a miss, read PATH again from the registry, then try the
// installers' usual folders. The refreshed PATH goes to gh and its children
// only; Minnow's own process.env is left alone.

const REGISTRY_PATH_TTL_MS = 30_000;
const REGISTRY_KEYS = [
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  'HKCU\\Environment',
];

/** @type {{ at: number, value: string } | null} */
let registryPathCache = null;

export function resetGhResolutionForTests() {
  registryPathCache = null;
}

/** Look up an environment variable the way Windows does: case-insensitively. */
function windowsEnvValue(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return key ? env[key] : undefined;
}

/** The key PATH is stored under in this environment (`Path` in a normal Windows process). */
function windowsPathKey(env) {
  return Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
}

/**
 * The PATH value in `reg query … /v Path` output, with %VARS% expanded.
 * @param {string} output
 * @param {Record<string, string | undefined>} env
 */
export function parseRegistryPathValue(output, env) {
  const match = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/im.exec(String(output ?? ''));
  if (!match) return '';
  return match[1].replace(/%([^%;]+)%/g, (whole, name) => windowsEnvValue(env, name) ?? whole);
}

/** Machine then user PATH from the registry, as a new process would get it. */
async function readWindowsRegistryPath(env) {
  const { execFile } = await import('node:child_process');
  const reads = REGISTRY_KEYS.map((key) => new Promise((resolve) => {
    execFile('reg', ['query', key, '/v', 'Path'], { windowsHide: true, timeout: 5_000 }, (error, stdout) => {
      resolve(error ? '' : parseRegistryPathValue(stdout, env));
    });
  }));
  return (await Promise.all(reads)).filter(Boolean).join(';');
}

/** Folders the GitHub CLI installers write gh.exe to. */
export function windowsGhInstallDirs(env = process.env) {
  const dirs = [];
  const at = (name, ...parts) => {
    const base = windowsEnvValue(env, name);
    if (base) dirs.push(path.win32.join(base, ...parts));
  };
  at('ProgramFiles', 'GitHub CLI');
  at('ProgramFiles(x86)', 'GitHub CLI');
  at('LOCALAPPDATA', 'Programs', 'GitHub CLI');
  at('LOCALAPPDATA', 'Microsoft', 'WinGet', 'Links');
  at('USERPROFILE', 'scoop', 'shims');
  at('ProgramData', 'chocolatey', 'bin');
  return dirs;
}

function splitWindowsPath(value) {
  return String(value ?? '').split(';').map((entry) => entry.trim()).filter(Boolean);
}

function sameWindowsDir(a, b) {
  return a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
}

function fileExists(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/**
 * How to start gh: an absolute command, plus a PATH for its environment when
 * gh was found somewhere the process PATH does not reach.
 * @param {{ platform?: string, env?: Record<string, string | undefined>, readRegistryPath?: (env: Record<string, string | undefined>) => Promise<string>, exists?: (file: string) => boolean, now?: () => number }} [deps]
 * @returns {Promise<{ command: string, env?: Record<string, string> }>}
 */
export async function resolveGhInvocation({
  platform = process.platform,
  env = process.env,
  readRegistryPath = readWindowsRegistryPath,
  exists = fileExists,
  now = Date.now,
} = {}) {
  if (platform !== 'win32') {
    return { command: resolveGhCommand({ platform, pathEnv: env.PATH ?? '' }), env: { PATH: augmentUnixPath(env.PATH ?? '') } };
  }
  const pathKey = windowsPathKey(env);
  const current = splitWindowsPath(env[pathKey]);
  const inDir = (dir) => path.win32.join(dir, 'gh.exe');
  const onPath = current.find((dir) => exists(inDir(dir)));
  if (onPath) return { command: inDir(onPath) };

  if (!registryPathCache || now() - registryPathCache.at > REGISTRY_PATH_TTL_MS) {
    registryPathCache = { at: now(), value: await readRegistryPath(env).catch(() => '') };
  }
  const merged = [...current];
  for (const dir of splitWindowsPath(registryPathCache.value)) {
    if (!merged.some((known) => sameWindowsDir(known, dir))) merged.push(dir);
  }
  const fromRegistry = merged.slice(current.length).find((dir) => exists(inDir(dir)));
  const found = fromRegistry ?? windowsGhInstallDirs(env).find((dir) => exists(inDir(dir)));
  if (!found) return { command: 'gh' };
  if (!merged.some((known) => sameWindowsDir(known, found))) merged.push(found);
  return { command: inDir(found), env: { [pathKey]: merged.join(';') } };
}

/**
 * runProcess for the GitHub CLI, resolved against the augmented PATH.
 * @param {string[]} args
 * @param {Parameters<typeof runProcess>[2]} [options]
 */
export async function runGh(args, options = {}) {
  const { command, env } = await resolveGhInvocation();
  return runProcess(command, args, { ...options, env: { ...env, ...options.env } });
}
