import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runProcess } from '../process-runner.js';
import {
  fetchCodexModelCatalog, clearCodexModelCatalogCache, readCatalogSnapshot, resetCodexModelCatalogForTests, writeCatalogSnapshot,
} from './codex-cli-catalog.js';
import { getMinnowHome } from '../config/home.js';
import { fetchClaudeModelCatalog, clearClaudeModelCatalogCache } from './claude-cli-catalog.js';
import { applyAgentCliContextWindow } from './agent-cli-context.js';
import {
  agentCliBinKind,
  applyAgentCliCaptureEnv,
  findAgentCliOnPath,
  resolveAgentCliBin,
  stripAnsiFromCliText,
} from '../generations/agent-cli/resolve-bin.js';
import {
  CLAUDE_CODE_CLI_ID,
  CODEX_CLI_ID,
  CURSOR_AGENT_CLI_ID,
  ANTIGRAVITY_CLI_ID,
} from '../../src/models/runtime-ids.mjs';
import { cursorReasoningForModels } from '../../src/models/cursor-variants.mjs';

const CURSOR_INSTALL_POSIX = 'curl https://cursor.com/install -fsS | bash';
const CURSOR_INSTALL_POWERSHELL = "irm 'https://cursor.com/install?win32=true' | iex";
const ANTIGRAVITY_INSTALL_POSIX = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
const ANTIGRAVITY_INSTALL_POWERSHELL = 'irm https://antigravity.google/cli/install.ps1 | iex';
const ANTIGRAVITY_INSTALL_CMD =
  'powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://antigravity.google/cli/install.ps1 | iex"';
const CURSOR_INSTALL_CMD =
  'powershell -NoProfile -ExecutionPolicy Bypass -Command "irm \'https://cursor.com/install?win32=true\' | iex"';

export const AGENT_CLI_DEFINITIONS = Object.freeze({
  claude: Object.freeze({
    kind: 'claude',
    providerId: CLAUDE_CODE_CLI_ID,
    label: 'Claude Code',
    command: 'claude',
    installCommand: 'npm install -g @anthropic-ai/claude-code',
    loginCommand: 'claude auth login',
    updateCommand: 'claude update',
    versionArgs: ['--version'],
    authArgs: ['auth', 'status'],
  }),
  codex: Object.freeze({
    kind: 'codex',
    providerId: CODEX_CLI_ID,
    label: 'Codex CLI',
    command: 'codex',
    installCommand: 'npm install -g @openai/codex',
    loginCommand: 'codex -c cli_auth_credentials_store=file login',
    updateCommand: 'codex update',
    versionArgs: ['--version'],
    authArgs: ['-c', 'cli_auth_credentials_store=file', 'login', 'status'],
  }),
  cursor: Object.freeze({
    kind: 'cursor',
    providerId: CURSOR_AGENT_CLI_ID,
    label: 'Cursor Agent',
    command: 'cursor-agent',
    installCommand: CURSOR_INSTALL_POSIX,
    loginCommand: 'cursor-agent login',
    updateCommand: 'cursor-agent update',
    versionArgs: ['--version'],
    authArgs: ['status'],
  }),
  antigravity: Object.freeze({
    kind: 'antigravity',
    providerId: ANTIGRAVITY_CLI_ID,
    label: 'Antigravity',
    command: 'agy',
    installCommand: ANTIGRAVITY_INSTALL_POSIX,
    loginCommand: 'agy login',
    updateCommand: 'agy update',
    versionArgs: ['--version'],
    // Exits 0 when signed in and 1 otherwise; the login lives in the OS keyring.
    authArgs: ['login', '--status'],
  }),
});

function isPowerShellShell(shell) {
  return /\b(?:pwsh|powershell)(?:\.exe)?$/i.test(shell ?? '');
}

function isCmdShell(shell) {
  return /\bcmd(?:\.exe)?$/i.test(shell ?? '');
}

/**
 * Official vendor install one-liner for the given CLI and shell.
 * Cursor's curl installer is POSIX-only; native Windows needs PowerShell.
 * @param {string} kind
 * @param {{ platform?: NodeJS.Platform, shell?: string }} [options]
 */
export function getAgentCliInstallCommand(kind, options = {}) {
  const definition = getAgentCliDefinition(kind);
  const commands = definition.kind === 'cursor'
    ? { posix: CURSOR_INSTALL_POSIX, powershell: CURSOR_INSTALL_POWERSHELL, cmd: CURSOR_INSTALL_CMD }
    : definition.kind === 'antigravity'
      ? { posix: ANTIGRAVITY_INSTALL_POSIX, powershell: ANTIGRAVITY_INSTALL_POWERSHELL, cmd: ANTIGRAVITY_INSTALL_CMD }
      : null;
  if (!commands) return definition.installCommand;
  const shell = options.shell;
  if (isPowerShellShell(shell)) return commands.powershell;
  if (isCmdShell(shell)) return commands.cmd;
  const platform = options.platform ?? process.platform;
  if (!shell && platform === 'win32') return commands.powershell;
  return commands.posix;
}

const PROVIDER_TO_KIND = new Map(
  Object.values(AGENT_CLI_DEFINITIONS).map((definition) => [definition.providerId, definition.kind]),
);

/** @param {unknown} kind */
export function getAgentCliDefinition(kind) {
  if (typeof kind !== 'string' || !Object.hasOwn(AGENT_CLI_DEFINITIONS, kind)) {
    throw new Error('Invalid agent CLI kind');
  }
  return AGENT_CLI_DEFINITIONS[kind];
}

/** @param {unknown} providerId */
export function agentCliKindForProviderId(providerId) {
  return typeof providerId === 'string' ? PROVIDER_TO_KIND.get(providerId) ?? null : null;
}

const CATALOGS = Object.freeze({
  claude: Object.freeze([
    Object.freeze({ id: 'sonnet', max_context_length: 200_000, reasoning: 'adaptive' }),
    Object.freeze({ id: 'opus', max_context_length: 200_000, reasoning: 'adaptive' }),
    Object.freeze({ id: 'haiku', max_context_length: 200_000, reasoning: 'none' }),
  ]),
  codex: Object.freeze([
    Object.freeze({ id: 'gpt-5.3-codex', max_context_length: 400_000, reasoning: 'adaptive' }),
  ]),
  cursor: Object.freeze([
    Object.freeze({ id: 'auto', max_context_length: 200_000, reasoning: 'none' }),
    Object.freeze({ id: 'composer-2.5', max_context_length: 200_000, reasoning: 'none' }),
    Object.freeze({ id: 'composer-2.5-fast', max_context_length: 200_000, reasoning: 'none' }),
    Object.freeze({ id: 'cursor-grok-4.6-high', max_context_length: 200_000, reasoning: 'none' }),
    Object.freeze({ id: 'cursor-grok-4.6-high-fast', max_context_length: 200_000, reasoning: 'none' }),
    Object.freeze({ id: 'gpt-5.3-codex', max_context_length: 200_000, reasoning: 'none' }),
    Object.freeze({ id: 'gpt-5.3-codex-high', max_context_length: 200_000, reasoning: 'none' }),
    Object.freeze({ id: 'gpt-5.2', max_context_length: 200_000, reasoning: 'none' }),
    Object.freeze({ id: 'claude-opus-5-thinking-high', max_context_length: 1_000_000, reasoning: 'none' }),
    Object.freeze({ id: 'claude-sonnet-5-thinking-high', max_context_length: 1_000_000, reasoning: 'none' }),
    Object.freeze({ id: 'gpt-5.6-sol-high', max_context_length: 1_000_000, reasoning: 'none' }),
    Object.freeze({ id: 'gemini-3.7-flash-high', max_context_length: 200_000, reasoning: 'none' }),
  ]),
  // `agy models` lists the account's models once signed in. Until then, `auto`
  // keeps whatever model Antigravity itself selects for the account.
  antigravity: Object.freeze([
    Object.freeze({ id: 'auto', max_context_length: 200_000, reasoning: 'none' }),
  ]),
});

function claudeVersionAtLeast(version, major, minor, patch) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\D|$)/.exec(version ?? '');
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  const minimum = [major, minor, patch];
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index] !== minimum[index]) return parts[index] > minimum[index];
  }
  return true;
}

/** Pinned choices only use versions supported by the installed Claude Code CLI. */
function claudeCatalogForVersion(version) {
  // Unknown CLI versions cannot safely be matched to Anthropic release gates.
  if (!/^2\.1\.\d+(?:\D|$)/.test(version ?? '') && !/^\d+\.\d+\.\d+\s+\(Claude Code\)/.test(version ?? '')) {
    return CATALOGS.claude;
  }
  const opus = claudeVersionAtLeast(version, 2, 1, 280)
    ? { id: 'claude-opus-5-5', max_context_length: 1_000_000, reasoning: 'adaptive', reasoningDefault: 'medium' }
    : claudeVersionAtLeast(version, 2, 1, 219)
      ? { id: 'claude-opus-5', max_context_length: 1_000_000, reasoning: 'adaptive' }
      : claudeVersionAtLeast(version, 2, 1, 154)
        ? { id: 'claude-opus-4-8', max_context_length: 1_000_000, reasoning: 'adaptive' }
        : { id: 'claude-opus-4-6', max_context_length: 200_000, reasoning: 'adaptive' };
  const sonnet = claudeVersionAtLeast(version, 2, 1, 284)
    ? { id: 'claude-sonnet-5-5', max_context_length: 1_000_000, reasoning: 'adaptive', reasoningDefault: 'medium' }
    : claudeVersionAtLeast(version, 2, 1, 197)
      ? { id: 'claude-sonnet-5', max_context_length: 1_000_000, reasoning: 'adaptive' }
      : { id: 'claude-sonnet-4-6', max_context_length: 200_000, reasoning: 'adaptive' };
  const haiku = claudeVersionAtLeast(version, 2, 1, 293)
    ? { id: 'claude-haiku-5-5', max_context_length: 1_000_000, reasoning: 'adaptive', reasoningDefault: 'medium' }
    : { id: 'claude-haiku-4-5', max_context_length: 200_000, reasoning: 'none' };
  return [
    ...CATALOGS.claude.map((entry) => {
      const resolved = entry.id === 'sonnet' ? sonnet : entry.id === 'opus' ? opus : haiku;
      const version = resolved.id.replace(/^claude-(?:sonnet|opus|haiku)-/, '').replace(/-(\d+)$/, '.$1');
      const family = entry.id.charAt(0).toUpperCase() + entry.id.slice(1);
      return {
        ...entry,
        reasoning: resolved.reasoning,
        max_context_length: resolved.max_context_length,
        display_name: `Claude ${family} ${version}`,
        ...(resolved.reasoningDefault ? { reasoningDefault: resolved.reasoningDefault } : {}),
      };
    }),
    // Listed through their aliases; kept for chats bound to the pinned id.
    { ...sonnet, alias_of: 'sonnet', display_name: claudeDisplayName('', sonnet.id) },
    { ...opus, alias_of: 'opus', display_name: claudeDisplayName('', opus.id) },
    { ...haiku, alias_of: 'haiku', display_name: claudeDisplayName('', haiku.id) },
  ];
}

/** `cursor-agent --list-models` is catalog discovery, not a billed inference call. */
const CURSOR_LIST_MODELS_TIMEOUT_MS = 15_000;
const CURSOR_LIST_MODELS_TTL_MS = 5 * 60 * 1000;
const CURSOR_LIST_LINE = /^([a-z0-9][a-z0-9._-]*)\s+-\s+(\S.*)$/i;
const cursorListCache = new Map();
const cursorListInflight = new Map();

/**
 * Parse `cursor-agent --list-models` text into catalog entries.
 * Lines look like `auto - Auto (default)` or `claude-opus-5-thinking-high - Claude Opus 5 1M Thinking`.
 * @param {unknown} text
 * @returns {Array<{ id: string, max_context_length: number, reasoning: 'none' }>}
 */
export function parseCursorListModels(text) {
  const rows = [];
  const seen = new Set();
  for (const raw of stripAnsiFromCliText(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^available models$/i.test(line)) continue;
    const match = CURSOR_LIST_LINE.exec(line);
    if (!match) continue;
    const id = match[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const label = match[2].replace(/\s+\(default\)\s*$/i, '').trim();
    rows.push({
      id,
      max_context_length: /1m\b/i.test(`${id} ${label}`) ? 1_000_000
        : CATALOGS.cursor.find((entry) => entry.id === id)?.max_context_length ?? 200_000,
      reasoning: 'none',
    });
  }
  return rows;
}

/** `agy models` prints `slug - Display Name` rows under "Available models:". */
const ANTIGRAVITY_MODEL_LINE = /^([a-z0-9][a-z0-9._-]*)(?:\s+-\s+|\t\s*|\s{2,})(\S.*)$/i;
const ANTIGRAVITY_EFFORT = /-(low|medium|high|xhigh|max)$/i;

/**
 * Parse `agy models` text into catalog entries. agy lists one tab-separated row
 * per effort (`gemini-helium-high<TAB>Gemini Helium (High)`) while its sessions take
 * the model and the effort apart, so those rows fold into one model with a
 * reasoning control. The level agy lists first is the account's default.
 * @param {unknown} text
 */
export function parseAntigravityModels(text) {
  const found = [];
  const seen = new Set();
  for (const raw of stripAnsiFromCliText(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^(?:available models|fetching available models)/i.test(line) || /^error\b/i.test(line)) continue;
    const match = ANTIGRAVITY_MODEL_LINE.exec(line);
    if (!match || !/[a-z]/i.test(match[1]) || seen.has(match[1])) continue;
    seen.add(match[1]);
    const label = match[2].replace(/\s+\((?:default|current)\)\s*$/i, '').trim();
    const effort = ANTIGRAVITY_EFFORT.exec(match[1])?.[1].toLowerCase();
    found.push({ slug: match[1], label, effort, base: effort ? match[1].slice(0, -effort.length - 1) : match[1] });
  }
  const order = ['low', 'medium', 'high', 'xhigh', 'max'];
  const rows = [];
  const folded = new Set();
  for (const entry of found) {
    const levels = found.filter(row => row.base === entry.base && row.effort).map(row => row.effort);
    const fold = levels.length > 1;
    if (fold && (!entry.effort || folded.has(entry.base))) continue;
    if (fold) folded.add(entry.base);
    const id = fold ? entry.base : entry.slug;
    const label = fold ? entry.label.replace(/\s*\([^()]*\)\s*$/, '') : entry.label;
    rows.push({
      id,
      ...(label ? { display_name: label } : {}),
      // agy's sessions report a 1,048,576-token window for Gemini Helium and Hydrogen.
      // Its docs give Neon 512K; anything else keeps the default until it is known.
      max_context_length: /\b(?:helium|hydrogen)\b/i.test(`${id} ${label}`) ? 1_048_576 : /\bneon\b/i.test(`${id} ${label}`) ? 512_000 : 200_000,
      reasoning: fold ? { allowed_options: order.filter(level => levels.includes(level)), default: levels[0] } : 'none',
    });
  }
  return rows;
}

export function resetAgentCliCatalogCacheForTests() {
  clearAgentCliModelCatalogCache();
  resetCodexModelCatalogForTests();
  cursorListInflight.clear();
}

/** Verification/update scans must not keep a catalog from before the scan. */
export function clearAgentCliModelCatalogCache(kind) {
  if (!kind || kind === 'claude') clearClaudeModelCatalogCache();
  if (!kind || kind === 'codex') clearCodexModelCatalogCache();
  // One cache holds both list-models texts; entries are keyed by binary and kind.
  if (!kind || kind === 'cursor' || kind === 'antigravity') cursorListCache.clear();
}

/**
 * Ask the installed Cursor or Antigravity CLI for the account catalog. Never starts a chat.
 * @param {{ binPath?: string, cliToken?: string, env?: NodeJS.ProcessEnv, homeDir?: string }} [options]
 * @param {'cursor'|'antigravity'} [kind]
 */
async function fetchCursorListModelsText(options = {}, kind = 'cursor') {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const requested = typeof options.binPath === 'string' ? options.binPath.trim() : '';
  const binKind = agentCliBinKind(kind);
  const binPath = requested || await findAgentCliOnPath(binKind, { env, homeDir });
  if (!binPath) return '';
  const cacheKey = createHash('sha256').update(JSON.stringify([
    kind, binPath, homeDir, options.cliVersion, options.cliToken, env.CURSOR_CONFIG_DIR, env.CURSOR_API_KEY,
  ])).digest('hex');
  const cached = cursorListCache.get(cacheKey);
  if (!options.refresh && cached && Date.now() - cached.at < CURSOR_LIST_MODELS_TTL_MS) return cached.text;
  const pending = cursorListInflight.get(cacheKey);
  if (pending) return pending;

  const work = (async () => {
    let resolved;
    try {
      resolved = await resolveAgentCliBin({ kind: binKind, binPath, env, homeDir });
    } catch {
      return '';
    }
    const runEnv = applyAgentCliCaptureEnv(env, resolved.command);
    const cliToken = typeof options.cliToken === 'string' ? options.cliToken.trim() : '';
    if (cliToken && kind === 'cursor') runEnv.CURSOR_API_KEY = cliToken;
    const parse = kind === 'cursor' ? parseCursorListModels : parseAntigravityModels;
    try {
      const result = await runProcess(
        resolved.command,
        [...resolved.argsPrefix, ...(kind === 'cursor' ? ['--list-models'] : ['models'])],
        { timeout: CURSOR_LIST_MODELS_TIMEOUT_MS, env: runEnv },
      );
      const stdout = stripAnsiFromCliText(result.stdout);
      const stderr = stripAnsiFromCliText(result.stderr);
      // A signed-out `agy models` still exits 0, with only an error line.
      const text = result.code === 0 && kind === 'cursor'
        ? (stdout || stderr)
        : (parse(stdout).length > 0 ? stdout : '');
      if (text) cursorListCache.set(cacheKey, { at: Date.now(), text });
      return text;
    } catch {
      return '';
    }
  })();

  cursorListInflight.set(cacheKey, work);
  try {
    return await work;
  } finally {
    cursorListInflight.delete(cacheKey);
  }
}

const REASONING = Object.freeze({
  claude: Object.freeze({ allowed_options: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'high' }),
  codex: Object.freeze({ allowed_options: ['low', 'medium', 'high', 'xhigh'], default: 'medium' }),
  cursor: Object.freeze({ allowed_options: [], default: 'off' }),
  antigravity: Object.freeze({ allowed_options: [], default: 'off' }),
});

/**
 * Static, subscription-free model rows. This function never starts a CLI process.
 * @param {string} providerId
 * @param {{ cliVersion?: string }} [options]
 */
export function listAgentCliModels(providerId, options = {}) {
  const kind = agentCliKindForProviderId(providerId);
  if (!kind) throw new Error('Not an agent CLI provider');
  const catalog = kind === 'claude' ? claudeCatalogForVersion(options.cliVersion) : CATALOGS[kind];
  const rows = catalog.map(({ reasoningDefault, ...entry }) => ({
    ...entry,
    type: 'llm',
    state: 'loaded',
    owned_by: kind === 'claude' ? 'anthropic' : kind === 'codex' ? 'openai' : kind === 'antigravity' ? 'google' : 'cursor',
    api: 'agent-cli-v1',
    catalogVision: kind !== 'cursor',
    reasoning: entry.reasoning === 'adaptive'
      ? { ...REASONING[kind], ...(reasoningDefault ? { default: reasoningDefault,
        allowed_options: REASONING[kind].allowed_options.filter(value => value !== 'off') } : {}) }
      : REASONING.cursor,
  }));
  return kind === 'cursor' ? cursorReasoningForModels(rows) : rows;
}

const MINNOW_REASONING_OPTIONS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** @param {unknown} raw */
function normalizeCodexReasoning(raw, advertisedDefault) {
  if (!Array.isArray(raw)) return REASONING.codex;
  const options = raw
    .map((entry) => typeof entry === 'string' ? entry : entry?.effort)
    .map((value) => value === 'none' ? 'off' : value)
    .filter((value) => typeof value === 'string' && MINNOW_REASONING_OPTIONS.has(value));
  const allowed_options = [...new Set(options)];
  return {
    allowed_options: allowed_options.length > 0 ? allowed_options : REASONING.codex.allowed_options,
    default: allowed_options.includes(advertisedDefault === 'none' ? 'off' : advertisedDefault)
      ? (advertisedDefault === 'none' ? 'off' : advertisedDefault)
      : allowed_options.includes('medium') ? 'medium' : allowed_options[0] ?? REASONING.codex.default,
  };
}

/**
 * Discover installed CLI catalogs without submitting a prompt or spending inference.
 * Claude and Cursor retain version-aware/static fallbacks for older CLIs.
 * @param {string} providerId
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string, binPath?: string, cliToken?: string, cliVersion?: string, codexAuthPath?: string, listModelsText?: string, refresh?: boolean }} [options]
 */
export async function listAgentCliModelsWithConfig(providerId, options = {}) {
  const kind = agentCliKindForProviderId(providerId);
  const applyContext = (rows) => applyAgentCliContextWindow(rows, kind, options.contextWindowTokens);
  const staticRows = listAgentCliModels(providerId, options);
  if (providerId === CLAUDE_CODE_CLI_ID && options.binPath) {
    try {
      const rows = claudeCatalogRows(await fetchClaudeModelCatalog(options), staticRows);
      if (rows.length) return applyContext(rows);
    } catch {
      // Older CLIs may not expose SDK model metadata.
    }
    return applyContext(staticRows);
  }
  if (providerId === CURSOR_AGENT_CLI_ID) {
    const text = typeof options.listModelsText === 'string'
      ? options.listModelsText
      : await fetchCursorListModelsText(options);
    const parsed = parseCursorListModels(text);
    if (parsed.length === 0) return applyContext(staticRows);
    return applyContext(cursorReasoningForModels(parsed.map((entry) => ({
      ...entry,
      type: 'llm',
      state: 'loaded',
      owned_by: 'cursor',
      api: 'agent-cli-v1',
      catalogVision: false,
      reasoning: REASONING.cursor,
    }))));
  }
  if (providerId === ANTIGRAVITY_CLI_ID) {
    const text = typeof options.listModelsText === 'string'
      ? options.listModelsText
      : await fetchCursorListModelsText(options, 'antigravity');
    let parsed = parseAntigravityModels(text);
    if (typeof options.listModelsText !== 'string') {
      // Signed out, `agy models` lists nothing. Keep the last list so a chat on
      // one of those models still reaches agy and gets its sign-in error.
      const snapshot = path.join(getMinnowHome(), 'models-runtime', 'antigravity-catalog-v1.json');
      if (parsed.length) await writeCatalogSnapshot(snapshot, 'antigravity', parsed).catch(() => {});
      else parsed = await readCatalogSnapshot(snapshot, 'antigravity') ?? [];
    }
    if (parsed.length === 0) return applyContext(staticRows);
    // `auto` stays first: agy picks its default model for the account, so it
    // gets the smallest window that pick could have.
    const autoContext = Math.min(...parsed.map(entry => entry.max_context_length));
    return applyContext([...staticRows.map(row => ({ ...row, max_context_length: autoContext })), ...parsed.filter(entry => entry.id !== 'auto').map((entry) => ({
      ...entry,
      type: 'llm',
      state: 'loaded',
      owned_by: 'google',
      api: 'agent-cli-v1',
      catalogVision: true,
      reasoning: typeof entry.reasoning === 'object' ? entry.reasoning : REASONING.antigravity,
    }))]);
  }
  if (providerId !== CODEX_CLI_ID) return applyContext(staticRows);
  return applyContext(codexCatalogRows(await fetchCodexModelCatalog(options)));
}

/**
 * "5.5" from claude-opus-5-5, "4.5" from claude-sonnet-4-5-20250929, or null.
 * @param {string} modelId
 */
export function claudeModelVersion(modelId) {
  const match = /^claude-(?:opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/i.exec(modelId);
  return match ? (match[2] ? `${match[1]}.${match[2]}` : match[1]) : null;
}

/**
 * A Claude model's name always carries its version (#1500): the CLI names some
 * aliases "Opus" or "Sonnet (1M context)" with no number.
 * @param {string} label
 * @param {string} resolved
 */
export function claudeDisplayName(label, resolved) {
  const version = claudeModelVersion(resolved);
  const family = /^claude-(opus|sonnet|haiku|fable)/i.exec(resolved)?.[1];
  let name = label.trim();
  if (!name && family && version) name = `${family[0].toUpperCase()}${family.slice(1).toLowerCase()} ${version}`;
  if (!name) return undefined;
  if (!/^Claude\b/i.test(name)) name = `Claude ${name}`;
  if (version && !/\d/.test(name.replace(/\([^)]*\)/g, ''))) {
    // "Claude Sonnet (1M context)" → "Claude Sonnet 5.5 (1M context)".
    name = name.replace(/^(Claude\s+\S+)/i, `$1 ${version}`);
  }
  return name;
}

/** Keep CLI model values for requests, adding pinned IDs only when the CLI resolves them. */
export function claudeCatalogRows(models, fallback = []) {
  const rows = new Map();
  for (const model of models) {
    if (!model || typeof model !== 'object' || model.disabled === true) continue;
    const id = typeof model.value === 'string' ? model.value.trim() : '';
    if (!id || id === 'default' || rows.has(id)) continue;
    const resolved = typeof model.resolvedModel === 'string' ? model.resolvedModel.trim() : id;
    const known = fallback.find(row => row.id === resolved)
      ?? (!model.resolvedModel ? fallback.find(row => row.id === id) : undefined);
    const native1m = /^claude-(?:sonnet-5|opus-(?:4-[789]|5)|haiku-5-5|fable-5)/i.test(resolved);
    const advertisedContext = Number(model.contextWindow ?? model.context_window);
    const allowed_options = model.supportsEffort === true
      ? [...new Set((Array.isArray(model.supportedEffortLevels) ? model.supportedEffortLevels : REASONING.claude.allowed_options)
        .filter(value => MINNOW_REASONING_OPTIONS.has(value) && value !== 'off'))]
      : model.supportsEffort === false ? [] : known?.reasoning?.allowed_options ?? [];
    const preferred = model.defaultEffort
      ?? (/^claude-(?:opus|sonnet|haiku)-5-5/.test(resolved) ? 'medium' : known?.reasoning?.default ?? 'high');
    const label = typeof model.displayName === 'string' ? model.displayName.trim() : '';
    const name = claudeDisplayName(label, resolved);
    // Fable 5.2 requires an explicit native /fast opt-in even with fastMode set.
    const supportsFastMode = model.supportsFastMode === true && !/^claude-fable-5-2\b/i.test(resolved);
    const row = { id, type: 'llm', state: 'loaded', owned_by: 'anthropic', api: 'agent-cli-v1',
      catalogVision: true,
      ...(supportsFastMode ? { supportsFastMode: true } : {}),
      max_context_length: Number.isFinite(advertisedContext) && advertisedContext > 0
        ? advertisedContext : known?.max_context_length ?? (native1m ? 1_000_000 : 200_000),
      // An alias row floats with the CLI default and is named for what it runs now.
      ...(name ? { display_name: name } : {}),
      reasoning: { allowed_options, default: allowed_options.includes(preferred) ? preferred : allowed_options[0] ?? 'off' },
    };
    rows.set(id, row);
    // The pinned model behind an alias is listed once, through the alias. Its row
    // stays (marked alias_of) so chats already bound to the pinned id keep working.
    if (resolved && resolved !== id) {
      const pinned = rows.get(resolved);
      if (!pinned) rows.set(resolved, { ...row, id: resolved, alias_of: id, ...(name ? { display_name: name } : {}) });
      // The CLI listed the pinned id on its own before this alias: list it once, through the alias (#1500).
      else if (!pinned.alias_of) rows.set(resolved, { ...pinned, alias_of: id });
    }
  }
  return [...rows.values()];
}

export function codexCatalogRows(models) {
  const rows = models
    .filter((model) => model && typeof model === 'object' && model.visibility === 'list')
    .map((model) => {
      const id = typeof model.slug === 'string' ? model.slug.trim() : '';
      if (!id) return null;
      const context = Number(model.context_window);
      const tiers = model.service_tiers;
      const supportsFastMode = Array.isArray(tiers) && tiers.length
        ? tiers.some(tier => tier?.id === 'priority')
        : Array.isArray(model.additional_speed_tiers) && model.additional_speed_tiers.includes('fast');
      return {
        id,
        ...(typeof model.display_name === 'string' ? { display_name: model.display_name } : {}),
        type: 'llm',
        state: 'loaded',
        owned_by: 'openai',
        api: 'agent-cli-v1',
        catalogVision: !Array.isArray(model.input_modalities) || model.input_modalities.includes('image'),
        ...(supportsFastMode ? { supportsFastMode: true } : {}),
        ...(Number.isFinite(context) && context > 0 ? { max_context_length: context } : {}),
        reasoning: normalizeCodexReasoning(model.supported_reasoning_levels, model.default_reasoning_level),
        ...(Number.isFinite(model.priority) ? { priority: model.priority } : {}),
      };
    })
    .filter(Boolean)
    .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999) || a.id.localeCompare(b.id))
    .map(({ priority: _priority, ...row }) => row);
  return rows;
}

/** @param {Array<Record<string, any>>} rows */
function capabilityPatchesForRows(rows) {
  return Object.fromEntries(
    rows.map((row) => [
      row.id,
      {
        vision: row.catalogVision,
        tools: true,
        streaming: true,
        grammar: false,
        reasoning: row.reasoning.allowed_options.length > 0,
        contextLength: row.max_context_length,
        loadState: 'loaded',
        api: 'agent-cli-v1',
        sources: {
          vision: 'catalog',
          tools: 'assumed',
          streaming: 'assumed',
          grammar: 'assumed',
          reasoning: 'catalog',
          contextLength: 'catalog',
          loadState: 'catalog',
        },
        probeErrors: {},
      },
    ]),
  );
}

/** Static fallback patches for callers that cannot read the Codex model cache. */
export function agentCliCapabilityPatches(providerId) {
  return capabilityPatchesForRows(listAgentCliModels(providerId));
}

/** Model-specific patches, including cheap Codex cache metadata when available. */
export async function agentCliCapabilityPatchesWithConfig(providerId, options = {}) {
  return capabilityPatchesForRows(await listAgentCliModelsWithConfig(providerId, options));
}
