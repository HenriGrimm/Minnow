import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../process-runner.js';
import { claudeCredentialsFile, stopAgentCliAfterTimeout } from '../generations/agent-cli/graceful-stop.js';
import {
  applyAgentCliCaptureEnv,
  findAgentCliOnPath,
  resolveAgentCliBin,
  stripAnsiFromCliText,
  agentCliBinKind,
} from '../generations/agent-cli/resolve-bin.js';
import { getAgentCliDefinition, getAgentCliInstallCommand } from './agent-cli-catalog.js';
import { codexSourceHome } from '../generations/agent-cli/codex-auth.js';
import { cursorAuthPath } from './cursor-cli-usage.js';

export const AGENT_CLI_DETECTION_TTL_MS = 60_000;
const DETECTION_TIMEOUT_MS = 5_000;
const STATUS_CACHE = new Map();
const STATUS_INFLIGHT = new Map();
/**
 * A chat the CLI refused for a missing or expired login, keyed by the credential
 * file metadata at that moment. A vendor status command can still read "logged in"
 * from the local file, so only a new login (changed file), Minnow's own sign-in,
 * a successful turn or the user's "Check sign-in" lifts it.
 * @type {Map<'claude'|'codex'|'cursor'|'antigravity', { stamp: string, at: number }>}
 */
const AUTH_REJECTIONS = new Map();

const TOKEN_ENV_KEYS = Object.freeze({
  claude: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  cursor: ['CURSOR_API_KEY'],
  // Antigravity reads a Gemini API key only when settings.json selects it; Minnow uses the Google login.
  antigravity: [],
});

/** @param {string} filePath */
async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** @param {string} text */
function firstSafeLine(text) {
  return stripAnsiFromCliText(text).split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.slice(0, 200);
}

/** @param {'claude'|'codex'|'cursor'|'antigravity'} kind */
function adapterKind(kind) {
  return agentCliBinKind(kind);
}

/** @param {'claude'|'codex'|'cursor'|'antigravity'} kind @param {string} homeDir @param {NodeJS.ProcessEnv} env */
function credentialFiles(kind, homeDir, env) {
  if (kind === 'claude') {
    const root = env.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDir, '.claude');
    return [path.join(root, '.credentials.json'), path.join(root, 'credentials.json')];
  }
  if (kind === 'codex') {
    const root = env.CODEX_HOME?.trim() || path.join(homeDir, '.codex');
    return [path.join(root, 'auth.json')];
  }
  // Antigravity stores its Google login in the OS keyring, never in a file.
  if (kind === 'antigravity') return [];
  return [cursorAuthPath({ env, homeDir })];
}

/** @param {string[]} files */
async function credentialStampOf(files) {
  const stamps = await Promise.all(files.map(file => fs.stat(file).then(stat => [stat.ino, stat.mtimeMs, stat.size]).catch(() => null)));
  return { stamp: JSON.stringify(stamps), present: stamps.some(Boolean) };
}

/** @param {'claude'|'codex'|'cursor'|'antigravity'} kind @param {{ cliToken?: string, env?: NodeJS.ProcessEnv }} options */
function usesToken(kind, options) {
  const env = options.env ?? process.env;
  return Boolean((typeof options.cliToken === 'string' && options.cliToken.trim())
    || TOKEN_ENV_KEYS[kind].some((key) => typeof env[key] === 'string' && env[key]?.trim()));
}

function dropCachedStatus(kind) {
  for (const key of [...STATUS_CACHE.keys()]) if (key.startsWith(`${kind}:`)) STATUS_CACHE.delete(key);
}

/**
 * Remember that the CLI refused a chat because its login is gone. Token users are
 * left alone: signing in again cannot fix a rejected API key.
 * @param {'claude'|'codex'|'cursor'|'antigravity'} kind
 * @param {{ cliToken?: string, homeDir?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export async function noteAgentCliAuthRejected(kind, options = {}) {
  if (!Object.hasOwn(TOKEN_ENV_KEYS, kind) || usesToken(kind, options)) return;
  const files = credentialFiles(kind, options.homeDir ?? os.homedir(), options.env ?? process.env);
  AUTH_REJECTIONS.set(kind, { stamp: (await credentialStampOf(files)).stamp, at: Date.now() });
  dropCachedStatus(kind);
}

/** @param {'claude'|'codex'|'cursor'|'antigravity'} kind */
export function clearAgentCliAuthRejection(kind) {
  if (AUTH_REJECTIONS.delete(kind)) dropCachedStatus(kind);
}

/**
 * Pre-flight: true while the recorded rejection still describes the current login.
 * Costs one stat per credential file, and nothing when no rejection is recorded.
 * @param {'claude'|'codex'|'cursor'|'antigravity'} kind
 * @param {{ cliToken?: string, homeDir?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export async function agentCliAuthRejected(kind, options = {}) {
  const record = AUTH_REJECTIONS.get(kind);
  if (!record || usesToken(kind, options)) return false;
  const files = credentialFiles(kind, options.homeDir ?? os.homedir(), options.env ?? process.env);
  if ((await credentialStampOf(files)).stamp === record.stamp) return true;
  // The login changed since the refusal, so the next attempt decides again.
  if (AUTH_REJECTIONS.get(kind) === record) clearAgentCliAuthRejection(kind);
  return false;
}

/** @param {string} text */
function jsonObjectsFromMixedOutput(text) {
  const candidates = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const broad = String(text || '').match(/\{[\s\S]*\}/)?.[0];
  if (broad) candidates.push(broad);
  const out = [];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {
      // Mixed stderr/stdout often has non-JSON diagnostic lines.
    }
  }
  return out;
}

/** @param {string} text */
export function parseAgentCliAuthStatus(text) {
  const normalized = stripAnsiFromCliText(text).trim();
  if (!normalized) return 'unknown';
  for (const parsed of jsonObjectsFromMixedOutput(normalized)) {
    if (parsed.loggedIn === false || parsed.authenticated === false) {
      return 'signed-out';
    }
    if (parsed.loggedIn === true || parsed.authenticated === true) {
      if (/^(?:api[_ -]?key(?:_helper)?|token|oauth_token|third_party)$/i.test(parsed.authMethod ?? '')) return 'token';
      return 'signed-in';
    }
    if (typeof parsed.status === 'string') {
      if (/^(logged[_ -]?in|signed[_ -]?in|authenticated)$/i.test(parsed.status.trim())) return 'signed-in';
      if (/^(logged[_ -]?out|signed[_ -]?out|unauthenticated)$/i.test(parsed.status.trim())) return 'signed-out';
    }
  }
  if (/^[ \t✗✘×]*(?:not (?:logged|signed) in|not authenticated|signed out|login required|unauthenticated)(?:\b|$)/im.test(normalized)) {
    return 'signed-out';
  }
  if (/(?:logged|signed) in (?:using|with) (?:an? )?(?:api key|token)/i.test(normalized)) return 'token';
  if (/^[ \t✓✔]*(?:logged in|authenticated|signed in)\b/im.test(normalized)) return 'signed-in';
  return 'unknown';
}

/** Return only a displayable email from the vendor's signed-in status. */
export function parseAgentCliAccountEmail(text) {
  const normalized = stripAnsiFromCliText(text).trim();
  if (parseAgentCliAuthStatus(normalized) !== 'signed-in') return undefined;
  for (const row of jsonObjectsFromMixedOutput(normalized)) {
    const email = safeAccountEmail(row.email ?? row.account?.email);
    if (email) return email;
  }
  return safeAccountEmail(normalized.match(/(?:logged|signed) in as[ \t]+([^\s]+)/i)?.[1]);
}

function safeAccountEmail(value) {
  return typeof value === 'string' && value.length <= 254 && /^[\w.!#$%&'*+/=?^\x60{|}~-]+@[\w.-]+\.[a-z]{2,}$/i.test(value)
    ? value : undefined;
}

async function codexAccountEmail(options) {
  try {
    const filename = path.join(codexSourceHome(options), 'auth.json');
    if ((await fs.stat(filename)).size > 128 * 1024) return undefined;
    const record = JSON.parse(await fs.readFile(filename, 'utf8'));
    if (record.auth_mode === 'apikey' || !record.tokens?.id_token) return undefined;
    const claims = JSON.parse(Buffer.from(record.tokens.id_token.split('.')[1], 'base64url').toString('utf8'));
    return safeAccountEmail(claims.email ?? claims['https://api.openai.com/profile']?.email);
  } catch { return undefined; }
}

/**
 * Passive detection checks PATH, environment names, and credential-file existence only.
 * It never reads credential contents and never sends an inference request.
 * @param {'claude'|'codex'|'cursor'|'antigravity'} kind
 * @param {{ binPath?: string, cliToken?: string, fresh?: boolean, homeDir?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export async function detectAgentCli(kind, options = {}) {
  const definition = getAgentCliDefinition(kind);
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const hasToken = Boolean(
    (typeof options.cliToken === 'string' && options.cliToken.trim()) ||
    TOKEN_ENV_KEYS[kind].some((key) => typeof env[key] === 'string' && env[key]?.trim()),
  );
  const files = credentialFiles(kind, homeDir, env);
  const cacheKey = `${kind}:${options.binPath || ''}:${homeDir}:${files.join('|')}:${hasToken}`;
  const now = Date.now();
  const cached = STATUS_CACHE.get(cacheKey);
  if (!options.fresh && cached && now - cached.at < AGENT_CLI_DETECTION_TTL_MS) return cached.value;
  if (!options.fresh && STATUS_INFLIGHT.has(cacheKey)) return STATUS_INFLIGHT.get(cacheKey);

  const work = readAgentCliStatus(kind, options, { definition, env, homeDir, hasToken, files, now, previous: cached?.value }).then(value => {
    // A forced refresh or cache reset supersedes older in-flight observations.
    if (STATUS_INFLIGHT.get(cacheKey) === work) STATUS_CACHE.set(cacheKey, { at: Date.now(), value });
    return value;
  });
  STATUS_INFLIGHT.set(cacheKey, work);
  try { return await work; }
  finally { if (STATUS_INFLIGHT.get(cacheKey) === work) STATUS_INFLIGHT.delete(cacheKey); }
}

async function readAgentCliStatus(kind, options, { definition, env, homeDir, hasToken, files, now, previous }) {
  const configuredPath = typeof options.binPath === 'string' && options.binPath.trim()
    ? options.binPath.trim()
    : '';
  let requestedBin = configuredPath;
  // PATH often omits vendor install dirs for Electron; well-known locations still count.
  if (!requestedBin) requestedBin = await findAgentCliOnPath(adapterKind(kind), { env, homeDir }) || '';
  if (requestedBin && configuredPath && (path.isAbsolute(requestedBin) || /[\\/]/.test(requestedBin))) {
    if (!(await fileExists(requestedBin))) requestedBin = '';
  }
  let resolved = null;
  if (requestedBin) {
    try {
      resolved = await resolveAgentCliBin({ kind: adapterKind(kind), binPath: requestedBin });
    } catch {
      resolved = null;
    }
  }
  const installed = Boolean(resolved);
  const { stamp: credentialStamp, present: hasCredentialFile } = await credentialStampOf(files);
  const rejection = hasToken ? undefined : AUTH_REJECTIONS.get(kind);
  const rejected = rejection?.stamp === credentialStamp;
  // A new login replaced the refused one; let the next check decide.
  if (rejection && !rejected && AUTH_REJECTIONS.get(kind) === rejection) AUTH_REJECTIONS.delete(kind);

  let version;
  if (installed) {
    try {
      const result = await runProcess(resolved.command, [...resolved.argsPrefix, ...definition.versionArgs], {
        timeout: DETECTION_TIMEOUT_MS,
        env: applyAgentCliCaptureEnv(env, resolved.command),
        // This bounded probe is shared across requests, so no one viewer owns it.
        signal: null,
      });
      if (result.code === 0) version = firstSafeLine(result.stdout);
    } catch {
      // Installation stays true even when a wrapper cannot report its version.
    }
  }

  const verified = !rejected && installed && previous?.authStatus === 'signed-in' && previous.credentialStamp === credentialStamp
    && now - Date.parse(previous.verifiedAt) < AGENT_CLI_DETECTION_TTL_MS;
  const value = {
    kind,
    providerId: definition.providerId,
    label: definition.label,
    installed,
    authStatus: hasToken ? 'token' : rejected ? 'signed-out' : verified ? 'signed-in' : hasCredentialFile || installed ? 'unknown' : 'signed-out',
    ...(rejected ? { authReason: 'rejected' } : {}),
    credentialStamp,
    ...(hasCredentialFile ? { hasCredentialFile: true } : {}),
    ...(version ? { version } : {}),
    ...(verified ? { verifiedAt: previous.verifiedAt, accountEmail: previous.accountEmail } : {}),
    ...(resolved ? {
      resolvedBinPath: resolved.display,
      resolvedCommand: resolved.command,
      resolvedArgsPrefix: resolved.argsPrefix,
    } : {}),
    installCommand: getAgentCliInstallCommand(kind),
    loginCommand: definition.loginCommand,
    updateCommand: definition.updateCommand,
    checkedAt: new Date(now).toISOString(),
  };
  return value;
}

/**
 * Run the CLI's documented account-status command. These commands do not invoke a model.
 * @param {'claude'|'codex'|'cursor'|'antigravity'} kind
 * @param {{ binPath?: string, cliToken?: string, homeDir?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export async function verifyAgentCliAuth(kind, options = {}) {
  const passive = await detectAgentCli(kind, { ...options, fresh: true });
  const verifiedAt = new Date().toISOString();
  // A refused chat outranks a status command that only reads the local login file.
  if (!passive.installed || !passive.resolvedCommand || passive.authStatus === 'token' || passive.authReason === 'rejected') {
    const value = { ...passive, verifiedAt };
    for (const [cacheKey, cached] of STATUS_CACHE) {
      if (cached.value === passive) STATUS_CACHE.set(cacheKey, { at: Date.now(), value });
    }
    return value;
  }
  const definition = getAgentCliDefinition(kind);
  let authStatus = 'unknown';
  let accountEmail;
  const env = applyAgentCliCaptureEnv(options.env ?? process.env, passive.resolvedCommand);
  if (kind === 'claude') env.DISABLE_AUTOUPDATER = '1';
  try {
    const result = await runProcess(
      passive.resolvedCommand,
      [...passive.resolvedArgsPrefix, ...definition.authArgs],
      {
        timeout: DETECTION_TIMEOUT_MS,
        env,
        // Verification belongs to the installed CLI, including after an update.
        signal: null,
        // A status check can be saving a renewed login: never force it mid-write.
        killTree: stopAgentCliAfterTimeout(kind === 'claude' ? { credentialsFile: claudeCredentialsFile(env) } : {}),
      },
    );
    authStatus = kind === 'antigravity'
      // `agy login --status` documents its answer as the exit code: 0 signed in, 1 not.
      // A crash also reports 1, so "signed out" also needs the CLI to say so.
      ? result.code === 0 ? 'signed-in'
        : result.code === 1 && /\b(?:not signed in|sign in|signed out|login)\b/i.test(`${result.stdout}\n${result.stderr}`) ? 'signed-out' : 'unknown'
      : parseAgentCliAuthStatus(`${result.stdout}\n${result.stderr}`);
    if (authStatus === 'signed-in') {
      accountEmail = kind === 'codex'
        ? await codexAccountEmail(options)
        : parseAgentCliAccountEmail(`${result.stdout}\n${result.stderr}`);
    }
  } catch { /* A probe failure leaves authentication unverified. */ }
  // A launcher can fail during replacement. Keep a recent verification when
  // the status command returns no answer and the credential metadata matches.
  if (authStatus === 'unknown' && passive.authStatus === 'signed-in') return passive;
  const value = { ...passive, authStatus, verifiedAt, accountEmail };
  for (const [cacheKey, cached] of STATUS_CACHE) {
    if (cached.value === passive) STATUS_CACHE.set(cacheKey, { at: Date.now(), value });
  }
  return value;
}

export function resetAgentCliDetectionCacheForTests() {
  STATUS_CACHE.clear();
  STATUS_INFLIGHT.clear();
  AUTH_REJECTIONS.clear();
}
