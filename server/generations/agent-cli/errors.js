import { allowanceFailure } from '../quota-error.js';

/** Keep credentials out of provider errors even when a CLI echoes configuration. */
export function safeAgentCliDiagnostic(value, secrets = []) {
  let text = String(value ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  for (const secret of secrets) if (typeof secret === 'string' && secret.length > 3) text = text.split(secret).join('[redacted]');
  return text.replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+)/gi, '[redacted]')
    .replace(/((?:token|api[_-]?key|authorization|password)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]').slice(-2000).trim();
}

/**
 * Phrases a CLI uses only when its login is gone or rejected. Narrower than the
 * display rule above: a bare 401/403 or "authentication" can be a plan or policy
 * refusal, and recording one of those would block sends until the user re-signs in.
 */
const SIGNED_OUT_RE = /not (?:logged|signed) in|log ?in required|authentication required|unauthenticated|please (?:run [`'"]?[\w-]*\s*\/?login|log ?in|sign ?in)|run \/login|(?:sign|log) ?in again|(?:token|session|credentials?|login) (?:has )?expired|invalid_grant|refresh token (?:was |has been |is )?(?:already used|expired|revoked|invalid)|\bauthentication_failed\b|invalid api key/i;

/** Execution facts for a signed-out CLI: the chat card offers Sign in from the 401 alone. */
export const AGENT_CLI_SIGNED_OUT_FAILURE = Object.freeze({ status: 401, code: 'cli_signed_out' });

/** True when a CLI failure says its sign-in is gone, not merely that a request was refused. */
export function isAgentCliSignedOutMessage(message) {
  return typeof message === 'string' && SIGNED_OUT_RE.test(message);
}

/** Protocol errors, including exit-zero auth failures, take priority over a process exit code. */
export function classifyAgentCliFailure({ error, terminal, exitCode, stderr = '' }) {
  const message = terminal?.error || error?.message || stderr || `Agent CLI exited with code ${exitCode ?? 'unknown'} without a completion event.`;
  if (error?.code === 'ENOENT') return { kind: 'fatal', message: 'Agent CLI executable was not found. Check its path in Models → Subscriptions.' };
  if (terminal?.ok === true && !error) return null;
  if (/model.*not supported.*ChatGPT account/i.test(message)) {
    return { kind: 'fatal', message: `${message} Refresh the model list and select a model offered by your installed Codex CLI. To use newer models, update Codex from Models → Subscriptions.` };
  }
  if (/unauthori[sz]ed|unauthenticated|not (?:logged|signed) in|authentication|invalid.*(?:key|token)|login required|401|403/i.test(message)) {
    return { kind: 'fatal', message: `Agent CLI authentication failed. Sign in from Models → Subscriptions. ${message}`, auth: true,
      ...(isAgentCliSignedOutMessage(message) ? { signedOut: true, failure: { ...AGENT_CLI_SIGNED_OUT_FAILURE } } : {}) };
  }
  const failure = allowanceFailure(message, { quotaExceeded: error?.quotaExceeded });
  if (failure?.kind === 'quota') return { kind: 'fatal', message, quotaExceeded: true, failure: { ...failure, scope: 'provider' } };
  if (/429|rate.?limit|overloaded|503|502|temporar|ECONNRESET|ETIMEDOUT/i.test(message)) return { kind: 'retryable', message };
  return { kind: 'fatal', message };
}
