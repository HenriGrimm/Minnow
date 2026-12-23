import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolveAgentCliBin, applyAgentCliCaptureEnv, stripAnsiFromCliText, agentCliBinKind } from '../generations/agent-cli/resolve-bin.js';
import { killProcessTreeAndWait } from '../terminal-runner.js';

const LOGIN_ARGS = {
  claude: ['auth', 'login'],
  codex: ['-c', 'cli_auth_credentials_store=file', 'login'],
  cursor: ['login'],
  // Prints a Google sign-in URL, then reads the authorization code from stdin.
  antigravity: ['login', '--no-browser'],
};
/** Codex otherwise waits for the browser on its own computer's localhost, which another computer cannot reach. */
const CODEX_DEVICE_ARGS = [...LOGIN_ARGS.codex, '--device-auth'];
/** CLIs that finish sign-in from a code (or callback URL) the user pastes back. */
const PASTED_CODE_KINDS = new Set(['claude', 'antigravity']);
const LOGIN_HOSTS = {
  claude: ['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com'],
  codex: ['auth.openai.com', 'auth0.openai.com', 'chatgpt.com'],
  cursor: ['cursor.com', 'www.cursor.com', 'authenticator.cursor.sh', 'accounts.cursor.com', 'accounts.x.ai', 'accounts.spacex.ai'],
  antigravity: ['accounts.google.com'],
};

/**
 * Plans offered by `agy login` once the browser step is done:
 *   Select a plan for <email>:
 *     1. Antigravity Starter Quota
 *   Enter plan number (1-1, or q to cancel):
 * Returns null until the whole prompt has arrived. The email never leaves here.
 * @param {string} output
 */
export function parseAntigravityPlanPrompt(output) {
  const start = output.lastIndexOf('Select a plan for ');
  if (start < 0) return null;
  const prompt = output.slice(start);
  const end = prompt.search(/Enter plan number \(/i);
  if (end < 0) return null;
  const choices = [...prompt.slice(0, end).matchAll(/^[ \t]*(\d{1,2})\.[ \t]+(\S[^\r\n]*)$/gm)]
    .map(match => ({ id: match[1], label: match[2].trim().slice(0, 120) }));
  return choices.length ? choices : null;
}

export function agentCliLoginUrl(kind, value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port
      && LOGIN_HOSTS[kind]?.includes(url.hostname)
      && (kind !== 'claude' || url.pathname.endsWith('/oauth/authorize'))
      && (kind !== 'antigravity' || url.pathname.startsWith('/o/oauth2/'))) return url.href;
  } catch { /* Ignore partial URLs and terminal diagnostics. */ }
  return null;
}

/** The CLI owns OAuth and its native credential store; only normalized state leaves this service. */
export function createAgentCliLoginService({ resolveBin = resolveAgentCliBin, spawnProcess = spawn,
  stop = killProcessTreeAndWait, verify, onSignedIn = async () => {}, env = process.env,
  timeoutMs = 10 * 60_000 } = {}) {
  const sessions = new Map();
  const starting = new Map();
  let shuttingDown = false;
  const snapshot = (session) => session ? {
    id: session.id, state: session.state, verificationUrl: session.verificationUrl,
    code: session.code, choices: session.choices,
    acceptsCode: PASTED_CODE_KINDS.has(session.kind) && session.state === 'waiting' && !session.choices && !session.planSent,
    error: session.error,
  } : null;
  const current = (kind, id) => {
    const session = sessions.get(kind);
    if (!session || session.id !== id) throw new Error('This sign-in attempt is no longer available. Start again.');
    return session;
  };
  const sendPlan = (session, choice) => {
    session.choices = null;
    session.planSent = true;
    session.child.stdin.write(`${choice}\n`);
  };
  const pending = (session) => ['starting', 'waiting', 'verifying'].includes(session?.state);

  async function begin(kind, options) {
    if (shuttingDown) throw new Error('Minnow is shutting down.');
    if (!Object.hasOwn(LOGIN_ARGS, kind)) throw new Error('Invalid agent CLI kind');
    const previous = sessions.get(kind);
    if (pending(previous)) return snapshot(previous);
    await previous?.stopped;
    const bin = await resolveBin({ kind: agentCliBinKind(kind), binPath: options.binPath });
    if (shuttingDown) throw new Error('Minnow is shutting down.');
    const session = { id: randomUUID(), kind, state: 'starting', verificationUrl: null, code: null, choices: null, planSent: false, error: null };
    sessions.set(kind, session);
    const runEnv = applyAgentCliCaptureEnv(env, bin.command);
    if (kind === 'claude') runEnv.DISABLE_AUTOUPDATER = '1';
    if (kind === 'cursor') runEnv.NO_OPEN_BROWSER = '1';
    let child;
    try {
      child = spawnProcess(bin.command, [...bin.argsPrefix, ...(kind === 'codex' && options.elsewhere ? CODEX_DEVICE_ARGS : LOGIN_ARGS[kind])], {
        cwd: options.cwd, env: runEnv, shell: false, windowsHide: true,
        detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      session.state = 'failed';
      session.error = 'Could not start sign-in. Check that the CLI is installed and try again.';
      return snapshot(session);
    }
    session.child = child;
    let output = '';
    const partial = { stdout: '', stderr: '' };
    const clear = () => {
      output = partial.stdout = partial.stderr = '';
      session.verificationUrl = null;
      session.code = null;
      session.choices = null;
      clearTimeout(session.timer);
    };
    session.clear = clear;
    const fail = (message) => {
      if (!pending(session)) return;
      session.state = 'failed';
      session.error = message;
      clear();
      session.stopped = Promise.resolve(stop(child, { graceMs: 1500 })).catch(() => {});
    };
    const capture = (stream, chunk) => {
      if (!pending(session)) return;
      const text = stripAnsiFromCliText(chunk.toString());
      output = (output + text).slice(-32_768);
      const buffer = (partial[stream] + text).slice(-32_768);
      // OAuth query parameters can arrive in another chunk. Wait for a delimiter.
      for (const match of buffer.matchAll(/https:\/\/[^\s<>"\u001b]+(?=[\s<>"\u001b])/g)) {
        const url = agentCliLoginUrl(kind, match[0]);
        if (url) { session.verificationUrl = url; session.state = 'waiting'; }
      }
      partial[stream] = buffer.match(/\S+$/)?.[0] ?? '';
      const plans = kind === 'antigravity' ? parseAntigravityPlanPrompt(output) : null;
      if (plans) {
        // Each prompt is answered once; a repeated prompt arrives as new output.
        output = '';
        session.state = 'waiting';
        session.verificationUrl = null;
        session.choices = plans;
        // A single plan is no choice. Ask only if the CLI did not accept it.
        if (plans.length === 1 && !session.planSent) sendPlan(session, plans[0].id);
      }
      const code = output.match(/(?:code[:\s]+)[`'"\s]*([A-Z0-9]{4}-[A-Z0-9]{4})(?![A-Z0-9])/i)?.[1];
      const deviceCode = kind === 'codex' && output.match(/one-time code[^\n]*\n\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\s/i)?.[1];
      if (deviceCode) session.code = deviceCode;
      else if (code && !PASTED_CODE_KINDS.has(kind)) session.code = code;
    };
    child.stdout.on('data', chunk => capture('stdout', chunk));
    child.stderr.on('data', chunk => capture('stderr', chunk));
    child.stdin.on('error', () => fail('Sign-in input closed. Start again.'));
    child.once('error', () => fail('Could not start sign-in. Check that the CLI is installed and try again.'));
    child.once('close', async (code) => {
      if (!pending(session)) return;
      if (code !== 0) {
        const label = { claude: 'Claude Code', codex: 'Codex CLI', cursor: 'Cursor Agent', antigravity: 'Antigravity' }[kind];
        if (kind === 'codex' && /Missing optional dependency @openai\/codex-win32-/i.test(output)) {
          fail('The Codex Windows executable is missing. Run Update for Codex CLI in Settings → Updates, then try signing in again.');
        } else if (/\b(?:ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED)\b/i.test(output)) {
          fail(`${label} could not reach its sign-in service. Check your network or proxy and retry.`);
        } else if (session.state === 'waiting') {
          fail('Sign-in did not finish. Try again and complete approval in your browser.');
        } else {
          fail(`${label} exited before sign-in could start. Run its sign-in command in a terminal to see the error.`);
        }
        return;
      }
      session.state = 'verifying';
      clear();
      try {
        const status = await verify(kind);
        if (session.state !== 'verifying') return;
        if (status.authStatus !== 'signed-in' && status.authStatus !== 'token') {
          fail('The CLI could not confirm your login. Try again.'); return;
        }
        await onSignedIn(kind);
        if (session.state === 'verifying') session.state = 'signed-in';
      } catch { fail('Could not verify sign-in. Check your connection and try again.'); }
    });
    session.timer = setTimeout(() => fail('Sign-in timed out. Start again when you are ready.'), timeoutMs);
    session.timer.unref?.();
    return snapshot(session);
  }

  const service = {
    start(kind, options = {}) {
      if (starting.has(kind)) return starting.get(kind);
      const work = begin(kind, options).finally(() => starting.delete(kind));
      starting.set(kind, work);
      return work;
    },
    poll(kind, id) { return snapshot(current(kind, id)); },
    submit(kind, id, code) {
      const session = current(kind, id);
      if (!snapshot(session).acceptsCode) throw new Error('This sign-in is not waiting for a code.');
      // Antigravity also accepts the whole callback URL, which can run long.
      if (typeof code !== 'string' || !code.trim() || code.length > 4096 || /[\r\n\0]/.test(code)) {
        throw new Error('Paste the sign-in code from your browser.');
      }
      session.child.stdin.write(`${code.trim()}\n`);
      return snapshot(session);
    },
    choose(kind, id, choice) {
      const session = current(kind, id);
      if (session.state !== 'waiting' || !session.choices?.some(row => row.id === choice)) {
        throw new Error('This sign-in is not waiting for that plan.');
      }
      sendPlan(session, choice);
      return snapshot(session);
    },
    async cancel(kind, id) {
      const session = current(kind, id);
      if (pending(session)) {
        session.state = 'cancelled';
        session.clear?.();
        session.stopped = Promise.resolve(stop(session.child, { graceMs: 1500 })).catch(() => {});
        await session.stopped;
      }
      return snapshot(session);
    },
    async shutdown() {
      shuttingDown = true;
      const stops = [...sessions.values()].map(session => service.cancel(session.kind, session.id));
      await Promise.allSettled([...stops, ...starting.values()]);
    },
  };
  return service;
}
