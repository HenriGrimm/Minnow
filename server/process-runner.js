import { spawn } from 'node:child_process';
import { getRequestAbortSignal } from './runtime/request-work.js';
import {
  PROCESS_MAX_ACCUMULATE_BYTES,
  appendWithByteCap,
  capTextOutput,
  sliceStreamLines,
} from './tools/output-cap.js';

export const COMMAND_TIMEOUT_MS = 30_000;

/** Process launches by command name since boot. Diagnostics and benchmarks only. */
const spawnCounts = new Map();

/** @returns {Record<string, number>} */
export function getProcessSpawnCounts() {
  return Object.fromEntries(spawnCounts);
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {number} [options.timeout]
 * @param {Record<string, string>} [options.env]
 * @param {boolean} [options.shell]
 * @param {boolean} [options.ignoreStdin]
 * @param {AbortSignal} [options.signal]
 * @param {(text: string) => void} [options.onStdout]
 * @param {(text: string) => void} [options.onStderr]
 * @param {(child: import('node:child_process').ChildProcess) => void} [options.onSpawn]
 * @param {(child: import('node:child_process').ChildProcess) => void} [options.killTree]
 * @param {boolean} [options.inheritEnv] false: `env` is the whole environment, not a patch over process.env
 * @returns {Promise<{ code: number, stdout: string, stderr: string, timedOut: boolean, accumulationTruncated?: boolean }>}
 */
export function runProcess(command, args, options = {}) {
  const {
    cwd,
    timeout = COMMAND_TIMEOUT_MS,
    env,
    shell = false,
    ignoreStdin = false,
    onStdout,
    onStderr,
    onSpawn,
    killTree,
    inheritEnv = true,
    signal = getRequestAbortSignal(),
  } = options;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    spawnCounts.set(command, (spawnCounts.get(command) ?? 0) + 1);
    if (process.env.MINNOW_TRACE_SPAWNS === '1') {
      // Benchmark diagnostics: which caller launched which subcommand. Never
      // logs arguments past the subcommand (they can carry paths or content).
      const caller = new Error().stack?.split('\n').slice(2, 6).map(line => line.trim().replace(/^at /, '')).join(' < ');
      process.stderr.write(`[spawn] ${command} ${args[0] ?? ''} ← ${caller}\n`);
    }
    const child = spawn(command, args, {
      cwd,
      env: inheritEnv ? { ...process.env, ...env } : { ...env },
      shell,
      ...(ignoreStdin ? { stdio: ['ignore', 'pipe', 'pipe'] } : {}),
      windowsHide: true,
      detached: Boolean(signal) && process.platform !== 'win32',
    });

    onSpawn?.(child);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let accumulationTruncated = false;
    let settled = false;

    let graceTimer = null;

    const settle = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      signal?.removeEventListener('abort', abort);
      fn();
    };

    const abort = () => {
      if (killTree) killTree(child);
      else if (process.platform === 'win32' && child.pid) {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => child.kill());
        killer.on('exit', code => { if (code !== 0) child.kill(); });
      } else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
      settle(() => reject(signal.reason ?? new Error('Request disconnected')));
    };

    const rejectTimeout = () => reject(Object.assign(new Error(`Command timed out after ${timeout / 1000}s`), { timedOut: true }));
    const timer = setTimeout(() => {
      timedOut = true;
      if (killTree) {
        killTree(child);
      } else {
        child.kill('SIGTERM');
      }
      graceTimer = setTimeout(() => settle(rejectTimeout), 3000);
    }, timeout);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString();
      const capped = appendWithByteCap(stdout, text, PROCESS_MAX_ACCUMULATE_BYTES);
      stdout = capped.text;
      if (capped.truncated) accumulationTruncated = true;
      onStdout?.(text);
    });

    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString();
      const capped = appendWithByteCap(stderr, text, PROCESS_MAX_ACCUMULATE_BYTES);
      stderr = capped.text;
      if (capped.truncated) accumulationTruncated = true;
      onStderr?.(text);
    });

    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});

    child.on('error', (err) => {
      settle(() => reject(err));
    });

    child.on('close', (code) => {
      if (timedOut) {
        settle(rejectTimeout);
        return;
      }
      settle(() => resolve({ code: code ?? 1, stdout, stderr, timedOut: false, accumulationTruncated }));
    });
  });
}

/**
 * @param {string} label
 * @param {{ code: number, stdout: string, stderr: string, timedOut?: boolean, stopped?: boolean, timeoutSecs?: number, outputSlice?: { headLines?: number, tailLines?: number } }} result
 */
export function formatProcessOutput(label, {
  code,
  stdout,
  stderr,
  timedOut = false,
  stopped = false,
  timeoutSecs,
  accumulationTruncated = false,
  outputSlice,
}) {
  const parts = [
    stopped
      ? `${label} (stopped by user — process terminated, not a failure)`
      : timedOut
        ? `${label} (timed out after ${timeoutSecs ?? COMMAND_TIMEOUT_MS / 1000}s)`
        : `${label} (exit ${code})`,
  ];

  if (accumulationTruncated) {
    parts.push(
      `(subprocess output exceeded ${PROCESS_MAX_ACCUMULATE_BYTES} bytes and was cut during capture)`,
    );
  }

  const capOptions = {
    middleElide: true,
    footerHint:
      'narrow the command scope, or re-run with tail_lines / max_output_chars, or background it and page read_command_log',
  };
  if (stdout.trim()) {
    const { text } = capTextOutput(sliceStreamLines(stdout.trimEnd(), outputSlice), capOptions);
    parts.push(`stdout:\n${text}`);
  }
  if (stderr.trim()) {
    const { text } = capTextOutput(sliceStreamLines(stderr.trimEnd(), outputSlice), capOptions);
    parts.push(`stderr:\n${text}`);
  }
  if (!stdout.trim() && !stderr.trim()) {
    parts.push('(no output)');
  }
  return parts.join('\n\n');
}
