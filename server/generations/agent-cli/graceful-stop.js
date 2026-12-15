import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { killProcessTreeAndWait } from '../../terminal-runner.js';

const exited = child => child.exitCode != null || child.signalCode != null;

/** How long a cancelled or timed-out CLI gets to exit on its own. */
export const AGENT_CLI_CANCEL_GRACE_MS = 3000;

/**
 * Where Claude Code keeps its login on Windows and Linux. macOS keeps it in
 * the Keychain, so there the file is absent and nothing is watched.
 * @param {NodeJS.ProcessEnv} [env] the CLI's environment
 */
export function claudeCredentialsFile(env = process.env) {
  const root = env?.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude');
  return path.join(root, '.credentials.json');
}

/** Modification time only: the file holds a login and is never read. */
async function modifiedAt(file) {
  try { return (await fs.stat(file)).mtimeMs; } catch { return null; }
}

/** Resolve after the child exits or `ms` passes, whichever is first. */
function waitForExit(child, ms) {
  if (exited(child)) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      child.removeListener('exit', done);
      child.removeListener('close', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    child.once('exit', done);
    child.once('close', done);
  });
}

/**
 * Ask a CLI in the middle of work to stop: end its input (stream-json input
 * exits at EOF) and, where signals are delivered rather than emulated, send
 * the Ctrl+C a terminal would. Windows has no such signal: Node's kill() there
 * is TerminateProcess, the very thing this avoids.
 * @param {import('node:child_process').ChildProcess} child
 */
export function requestAgentCliExit(child) {
  try { if (child.stdin?.writable) child.stdin.end(); } catch { /* Closed pipe. */ }
  if (process.platform !== 'win32') {
    try { child.kill('SIGINT'); } catch { /* Already gone. */ }
  }
}

/**
 * Ask an agent CLI to exit on its own before force-killing it.
 *
 * Claude Code rotates its OAuth refresh token on every refresh. A process
 * force-killed after the server rotated the token but before the CLI saved it
 * leaves a dead refresh token on disk; the next refresh gets `invalid_grant`
 * and the CLI wipes the login. On Windows `killProcessTree` is `taskkill /F`,
 * which gives the CLI no chance to finish that write, so idle shutdowns end
 * stdin (stream-json input exits at EOF) and force only after the grace.
 *
 * With `credentialsFile`, a login file that changes during the grace means a
 * renewal is being saved right now, so the CLI gets one more grace.
 *
 * @param {import('node:child_process').ChildProcess} child
 * @param {{ graceMs?: number, request?: () => void, credentialsFile?: string }} [options] `request` replaces the default stdin EOF.
 */
export async function stopAgentCliGracefully(child, { graceMs = 5000, request, credentialsFile } = {}) {
  if (!child?.pid || exited(child)) return;
  const loginBefore = credentialsFile ? await modifiedAt(credentialsFile) : null;
  if (exited(child)) return;
  try {
    if (request) request();
    else child.stdin?.end();
  } catch { /* A closed pipe still leaves the force fallback below. */ }
  await waitForExit(child, graceMs);
  if (!exited(child) && credentialsFile && await modifiedAt(credentialsFile) !== loginBefore) {
    await waitForExit(child, graceMs);
  }
  if (!exited(child)) await killProcessTreeAndWait(child, { graceMs: 1500 });
}

/**
 * A `killTree` for runProcess: a CLI past its timeout is asked to exit and
 * forced only after the grace. runProcess still settles on its own schedule.
 * @param {{ graceMs?: number, credentialsFile?: string }} [options]
 * @returns {(child: import('node:child_process').ChildProcess) => void}
 */
export function stopAgentCliAfterTimeout({ graceMs = AGENT_CLI_CANCEL_GRACE_MS, credentialsFile } = {}) {
  return (child) => {
    void stopAgentCliGracefully(child, { graceMs, request: () => requestAgentCliExit(child), credentialsFile }).catch(() => {});
  };
}
