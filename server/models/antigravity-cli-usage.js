import os from 'node:os';
import { runProcess } from '../process-runner.js';
import { applyAgentCliCaptureEnv, findAgentCliOnPath, resolveAgentCliBin, agentCliBinKind } from '../generations/agent-cli/resolve-bin.js';
import { CliUsageError } from './claude-cli-usage.js';
import { normalizeAntigravityUsage } from './cli-usage-normalize.js';

const TIMEOUT_MS = 20_000;

/**
 * Ask `agy usage --json` for the account's quota. The CLI owns the login and the
 * request; no model runs and no token reaches Minnow.
 * @param {{ binPath?: string, env?: NodeJS.ProcessEnv, homeDir?: string, run?: typeof runProcess }} [options]
 */
export async function readAntigravityAccountUsage(options = {}) {
  const env = options.env ?? process.env;
  const kind = agentCliBinKind('antigravity');
  const binPath = options.binPath?.trim() || await findAgentCliOnPath(kind, { env, homeDir: options.homeDir ?? os.homedir() });
  if (!binPath) throw new CliUsageError('unavailable', 'Install the Antigravity CLI to see account usage.');
  const bin = await resolveAgentCliBin({ kind, binPath });
  const result = await (options.run ?? runProcess)(bin.command, [...bin.argsPrefix, 'usage', '--json'],
    { timeout: TIMEOUT_MS, env: applyAgentCliCaptureEnv(env, bin.command), signal: null });
  let data;
  try { data = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))); }
  catch {
    if (/\b(?:sign in|not signed in|authentication required)\b/i.test(`${result.stdout}\n${result.stderr}`)) {
      throw new CliUsageError('signed-out', 'Sign in to Antigravity to see account usage.');
    }
    throw new CliUsageError('error', 'Antigravity returned unreadable account usage.');
  }
  const usage = normalizeAntigravityUsage(data);
  if (!usage.windows.length) throw new CliUsageError('unavailable', 'Antigravity did not report a quota for this account.');
  return usage;
}
