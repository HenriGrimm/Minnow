/**
 * Parse git numstat output and build codeChange payloads for commits.
 */

import fs from 'node:fs/promises';

import { runProcess } from '../process-runner.js';
import { mayHaveGitRepository } from '../git/repository-probe.js';
import { buildCodeChangePayload } from './line-diff-stats.js';
import { withCodeChangeCheckout } from './code-change-checkout.js';

/**
 * Parse `git show --numstat` / `git diff --numstat` tab-separated rows.
 * @param {string} text
 * @returns {{ additions: number; deletions: number; paths: string[] }}
 */
export function parseGitNumstat(text) {
  let additions = 0;
  let deletions = 0;
  const paths = [];
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\t');
    if (parts.length < 3) continue;
    const addRaw = parts[0];
    const delRaw = parts[1];
    const filePath = parts.slice(2).join('\t').trim();
    if (!filePath || addRaw === '-' || delRaw === '-') continue;
    const add = Number(addRaw);
    const del = Number(delRaw);
    if (!Number.isFinite(add) || !Number.isFinite(del)) continue;
    additions += add;
    deletions += del;
    paths.push(filePath);
  }
  return { additions, deletions, paths };
}

/**
 * Run git in workspace cwd; returns stdout string or empty on failure.
 * @param {string} cwd
 * @param {string[]} args
 */
async function gitStdout(cwd, args) {
  try {
    const result = await runProcess('git', args, { cwd });
    return String(result.stdout ?? '');
  } catch {
    return '';
  }
}

/** True when workspace root is inside a git repository. */
export async function isGitRepository(cwd) {
  if (!await mayHaveGitRepository(cwd)) return false;
  const out = await gitStdout(cwd, ['rev-parse', '--is-inside-work-tree']);
  return out.trim() === 'true';
}

/** Shown instead of "Set up git" when the git executable cannot run. */
export const GIT_MISSING_ERROR =
  "Git isn't installed, or Minnow can't find it. Install Git from https://git-scm.com/downloads, then restart Minnow.";
const GIT_MISSING_MAC_ERROR =
  "Git isn't installed. On macOS, Git comes with the Command Line Tools: run xcode-select --install in Terminal, then try again.";

// macOS ships /usr/bin/git as a shim that fails this way until the Command
// Line Tools are installed.
const XCRUN_MISSING = /xcrun: error|xcode-select: note|no developer tools were found|requires the command line developer tools/i;

let gitInstalledConfirmed = false;

function gitMissing(xcrun) {
  return { state: 'git-missing', error: xcrun ? GIT_MISSING_MAC_ERROR : GIT_MISSING_ERROR };
}

/** Quote a path for a shell the way Git quotes its own safe.directory hint. */
function quoteSafeDirectory(dir) {
  return /^[\w./:@%+-]+$/.test(dir) ? dir : `'${dir.replace(/'/g, `'\\''`)}'`;
}

/**
 * Explain Git's "detected dubious ownership" refusal (the folder belongs to
 * another user account) with the exact command that trusts it.
 * @param {string} stderr
 * @param {string} cwd
 */
export function dubiousOwnershipProbe(stderr, cwd) {
  const text = String(stderr ?? '');
  const suggested = /^\s*(git config --global --add safe\.directory .+?)\s*$/m.exec(text)?.[1];
  const repository = /(?:dubious ownership in repository at |unsafe repository \()'(.+?)'/.exec(text)?.[1];
  const command = suggested
    ?? `git config --global --add safe.directory ${quoteSafeDirectory(repository ?? String(cwd).replace(/\\/g, '/'))}`;
  return {
    state: 'dubious-ownership',
    safeDirectoryCommand: command,
    error: 'Git refuses to open this repository because the folder belongs to a different user account '
      + '(detected dubious ownership). If you trust this folder, run this command, then refresh:\n\n'
      + command,
  };
}

/** Null when `git --version` runs; a git-missing probe when it cannot. */
async function probeGitInstalled(run, signal) {
  if (gitInstalledConfirmed) return null;
  let result;
  try {
    result = await run('git', ['--version'], { timeout: 10_000, env: { LC_ALL: 'C' }, ...(signal ? { signal } : {}) });
  } catch (error) {
    if (signal?.aborted) throw error;
    return error?.code === 'ENOENT' ? gitMissing(false) : null;
  }
  if (result.code === 0) {
    gitInstalledConfirmed = true;
    return null;
  }
  return XCRUN_MISSING.test(result.stderr ?? '') ? gitMissing(true) : null;
}

/**
 * Classify a folder for Git without collapsing failures into "not a repo".
 *
 * - `repo`: inside a work tree.
 * - `git-dir`: inside a `.git` directory or a bare repository.
 * - `not-repo`: Git ran and found no repository; Set up git applies.
 * - `git-missing`: the git executable cannot run (not installed, macOS
 *   Command Line Tools missing).
 * - `dubious-ownership`: a repository Git refuses to open until the folder
 *   is listed in `safe.directory`.
 * - `error`: any other Git failure, with Git's own output.
 *
 * @param {string} cwd
 * @param {{ signal?: AbortSignal; run?: typeof runProcess }} [options]
 * @returns {Promise<{ state: 'repo' | 'git-dir' | 'not-repo' | 'git-missing' | 'dubious-ownership' | 'error'; error?: string; safeDirectoryCommand?: string }>}
 */
export async function probeGitRepository(cwd, { signal, run = runProcess } = {}) {
  if (!await mayHaveGitRepository(cwd)) {
    return (await probeGitInstalled(run, signal)) ?? { state: 'not-repo' };
  }
  let result;
  try {
    result = await run('git', ['rev-parse', '--is-inside-work-tree'], { cwd, env: { LC_ALL: 'C' }, ...(signal ? { signal } : {}) });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error?.code === 'ENOENT') {
      // Node reports a missing cwd exactly like a missing executable.
      const folder = await fs.stat(cwd).catch(() => null);
      return folder?.isDirectory() ? gitMissing(false) : { state: 'not-repo' };
    }
    return { state: 'error', error: error?.message || String(error) };
  }
  if (result.code === 0) {
    gitInstalledConfirmed = true;
    return { state: result.stdout.trim() === 'true' ? 'repo' : 'git-dir' };
  }
  const stderr = result.stderr ?? '';
  // Git 2.35.2-2.35.x said "unsafe repository" for the same refusal.
  if (/dubious ownership|unsafe repository/i.test(stderr)) return dubiousOwnershipProbe(stderr, cwd);
  if (XCRUN_MISSING.test(stderr)) return gitMissing(true);
  if (/not a git repository/i.test(stderr)) return { state: 'not-repo' };
  return { state: 'error', error: `${result.stdout ?? ''}\n${stderr}`.trim() || `git exited with code ${result.code}` };
}

/**
 * Build codeChange for HEAD commit or explicit sha.
 * @param {string} cwd
 * @param {string} [sha] defaults to HEAD
 */
export async function codeChangeForGitCommit(cwd, sha = 'HEAD') {
  const rev = sha && String(sha).trim() ? String(sha).trim() : 'HEAD';
  const numstat = await gitStdout(cwd, ['show', '--numstat', '--format=format:', '-1', rev]);
  const { additions, deletions, paths } = parseGitNumstat(numstat);
  if (additions === 0 && deletions === 0) return undefined;
  const payload = buildCodeChangePayload({
    additions,
    deletions,
    paths,
    source: 'git-commit',
  });
  payload.commitSha = (await gitStdout(cwd, ['rev-parse', '--verify', rev])).trim();
  payload.files = numstat.split('\n').flatMap((line) => {
    const parsed = parseGitNumstat(line);
    return parsed.paths.map((path) => ({ path, additions: parsed.additions, deletions: parsed.deletions }));
  });
  return withCodeChangeCheckout(payload, cwd);
}

/**
 * Numstat for working tree vs HEAD (tracked files).
 * @param {string} cwd
 */
export async function gitWorkingTreeNumstat(cwd) {
  const out = await gitStdout(cwd, ['diff', '--numstat', 'HEAD']);
  return parseGitNumstat(out);
}
