import { killProcessTreeAndWait } from '../../terminal-runner.js';

const exited = child => child.exitCode != null || child.signalCode != null;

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
 * @param {import('node:child_process').ChildProcess} child
 * @param {{ graceMs?: number, request?: () => void }} [options] `request` replaces the default stdin EOF.
 */
export async function stopAgentCliGracefully(child, { graceMs = 5000, request } = {}) {
  if (!child?.pid || exited(child)) return;
  let done;
  let timer;
  const finished = new Promise(resolve => {
    done = resolve;
    child.once('exit', done);
    child.once('close', done);
    timer = setTimeout(done, graceMs);
  });
  try {
    if (request) request();
    else child.stdin?.end();
  } catch { /* A closed pipe still leaves the force fallback below. */ }
  await finished;
  clearTimeout(timer);
  child.removeListener('exit', done);
  child.removeListener('close', done);
  if (!exited(child)) await killProcessTreeAndWait(child, { graceMs: 1500 });
}
