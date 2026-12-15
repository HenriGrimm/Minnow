/** Spawn an agent CLI with bounded stdio and deterministic cleanup. */

import { spawn } from 'node:child_process';
import { killProcessTreeAndWait } from '../../terminal-runner.js';
import {
  AGENT_CLI_CANCEL_GRACE_MS,
  claudeCredentialsFile,
  requestAgentCliExit,
  stopAgentCliGracefully,
} from './graceful-stop.js';

const MAX_STDERR_BYTES = 64 * 1024;

/**
 * @param {{ command: string, args: string[], env?: NodeJS.ProcessEnv, cwd: string, stdin?: string, signal?: AbortSignal }} invocation
 */
export function spawnAgentCli(invocation) {
  if (invocation.signal?.aborted) {
    throw new Error('Agent CLI invocation was cancelled before start');
  }
  const child = spawn(invocation.command, invocation.args, {
    cwd: invocation.cwd,
    env: invocation.env,
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  let aborting = false;
  // A Claude CLI force-killed mid login renewal signs the user out
  // (graceful-stop.js), so idle closes and cancels let it exit on its own first.
  const credentialsFile = invocation.kind === 'claude' ? claudeCredentialsFile(invocation.env ?? process.env) : undefined;
  let stopPromise = null;
  /**
   * `{ graceful: true }`: an idle close — stdin EOF and the full grace.
   * `{ cancel: true }`: the turn was cancelled — ask the CLI to stop, force it after a short grace.
   * Neither: force at once, for a CLI blocked on a tool answer it will never get.
   */
  const stop = ({ graceful = false, cancel = false } = {}) => {
    stopPromise ??= graceful && child.stdin?.writable
      ? stopAgentCliGracefully(child, { credentialsFile })
      : cancel
        ? stopAgentCliGracefully(child, { graceMs: AGENT_CLI_CANCEL_GRACE_MS, request: () => requestAgentCliExit(child), credentialsFile })
        : killProcessTreeAndWait(child, { graceMs: 1500 });
    return stopPromise;
  };
  const onAbort = () => {
    aborting = true;
    void stop({ cancel: true }).catch(() => {});
  };
  invocation.signal?.addEventListener('abort', onAbort, { once: true });
  child.stderr?.on('data', (chunk) => {
    const text = chunk.toString();
    stderr = `${stderr}${text}`.slice(-MAX_STDERR_BYTES);
  });
  if (invocation.keepStdinOpen) { if (invocation.stdin) child.stdin?.write(invocation.stdin); }
  else if (typeof invocation.stdin === 'string' && invocation.stdin) child.stdin?.end(invocation.stdin);
  else child.stdin?.end();
  child.stdin?.on('error', () => {});

  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code: code ?? 1, signal, stderr, aborted: aborting }));
  }).finally(() => {
    invocation.signal?.removeEventListener('abort', onAbort);
  });
  return {
    child,
    done,
    getStderr: () => stderr,
    stop,
  };
}

export { MAX_STDERR_BYTES };
