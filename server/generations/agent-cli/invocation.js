/** Build shell-free invocations for supported agent CLIs. */

import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { resolveAgentCliBin, applyAgentNodeEnv, agentCliBinKind } from './resolve-bin.js';
import { MAX_TRANSCRIPT_BYTES } from './prompt.js';
import { prepareCodexAuth } from './codex-auth.js';
import { agentCliContextWindowTokens, supportsClaudeExtendedContext } from '../../models/agent-cli-context.js';
import { cursorAuthPath } from '../../models/cursor-cli-usage.js';

function safeString(value, label, max = 512_000) {
  if (typeof value !== 'string') return '';
  if (value.includes('\0')) throw new Error(`${label} contains NUL bytes`);
  if (Buffer.byteLength(value, 'utf8') > max) throw new Error(`${label} exceeds its size limit`);
  return value;
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function normalizeEffort(kind, value) {
  if (!value) return '';
  if (value === 'off') return kind === 'cursor' ? '' : kind === 'codex' ? 'none' : 'low';
  return value;
}

async function writePrivate(file, data) {
  await fs.writeFile(file, data, { encoding: 'utf8', mode: 0o600 });
  try { await fs.chmod(file, 0o600); } catch { /* Windows */ }
  return file;
}

function bridgeParts(bridgeConfig) {
  const command = safeString(bridgeConfig?.command ?? '', 'bridge command', 4096);
  const args = Array.isArray(bridgeConfig?.args)
    ? bridgeConfig.args.map((arg) => safeString(arg, 'bridge argument', 16_384))
    : [];
  if (!command || args.length === 0) throw new Error('Agent CLI MCP bridge command is required');
  return { command, args };
}

async function prepareClaudeFiles(tempDir, bridgeConfig, systemPrompt) {
  const { command, args } = bridgeParts(bridgeConfig);
  const mcpPath = path.join(tempDir, 'claude-mcp.json');
  await writePrivate(mcpPath, `${JSON.stringify({
    mcpServers: {
      minnow: { command, args, ...(bridgeConfig.env ? { env: bridgeConfig.env } : {}) },
    },
  }, null, 2)}\n`);
  const systemPath = path.join(tempDir, 'claude-system-prompt.txt');
  await writePrivate(systemPath, systemPrompt);
  return { mcpPath, systemPath };
}

async function prepareCodexHome(tempDir, bridgeConfig, secrets) {
  const home = path.join(tempDir, 'codex-home');
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  const { command, args } = bridgeParts(bridgeConfig);
  const envLines = Object.entries(bridgeConfig.env ?? {})
    .filter(([key, value]) => /^[A-Z_][A-Z0-9_]*$/i.test(key) && typeof value === 'string')
    .map(([key, value]) => `${tomlString(key)} = ${tomlString(value)}`)
    .join(', ');
  const argLines = args.map(tomlString).join(', ');
  const config = [
    'cli_auth_credentials_store = "file"',
    'approval_policy = "never"',
    'web_search = "disabled"',
    // A scratch CODEX_HOME does not inherit the user's display preferences.
    // Request shareable summaries so reasoning is visible in Minnow's stream.
    'model_reasoning_summary = "auto"',
    'hide_agent_reasoning = false',
    '[tools]',
    'experimental_request_user_input = { enabled = false }',
    '[features]',
    'shell_tool = false',
    'unified_exec = false',
    'hooks = false',
    'memories = false',
    'multi_agent = false',
    'skill_mcp_dependency_install = false',
    '[mcp_servers.minnow]',
    'enabled = true',
    // This bridge only yields a request; Minnow applies execution approvals later.
    'default_tools_approval_mode = "approve"',
    `command = ${tomlString(command)}`,
    `args = [${argLines}]`,
    ...(envLines ? [`env = { ${envLines} }`] : []),
    'required = true',
  ].join('\n') + '\n';
  await writePrivate(path.join(home, 'config.toml'), config);

  const syncAuth = await prepareCodexAuth(home, secrets);
  return { home, syncAuth };
}

const CURSOR_CACHED_CONFIG_KEYS = ['authInfo', 'privacyCache', 'model', 'selectedModel', 'modelParameters',
  'modelSelectionHistory', 'hasChangedDefaultModel', 'maxMode', 'network'];

const ANTIGRAVITY_AGENT = `---
name: minnow
description: Minnow chat agent
excludeDefaultComponents: true
mainAgent: true
subagent: false
tools: []
---
You are the agent behind a Minnow chat. The only tools you may call come from the minnow MCP server.
`;
const ANTIGRAVITY_SETTINGS = {
  permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)'] },
};

/**
 * Private Antigravity config. agy's own agent edits files in its working folder
 * and reads any schema file without asking, so Minnow runs one that has no native
 * tools, and denies them in settings as well. The login stays in the OS keyring.
 * @param {string} cwd
 * @param {string} home private `--gemini-dir`; kept between turns for session/load
 */
async function prepareAntigravityFiles(cwd, home) {
  const dataDir = path.join(home, 'antigravity-cli');
  const agentDir = path.join(cwd, '.agents', 'agents');
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
  await writePrivate(path.join(dataDir, 'settings.json'), `${JSON.stringify(ANTIGRAVITY_SETTINGS, null, 2)}\n`);
  await writePrivate(path.join(agentDir, 'minnow.md'), ANTIGRAVITY_AGENT);
  // agy normally writes each MCP schema to <data>/mcp/<server>/ for the model to
  // read before calling it. A file in that folder's place makes it fall back to
  // registering every tool directly, as `mcp_minnow_<tool>` with its full schema.
  await writePrivate(path.join(dataDir, 'mcp'), '');
  // Without a keyring (headless Linux) agy keeps its login in a file beside its
  // settings. Link to it, so a refreshed login is never forked into a copy.
  const token = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  if (await fs.stat(token).catch(() => null)) {
    await fs.symlink(token, path.join(dataDir, 'antigravity-oauth-token')).catch(() => {});
  }
}

async function prepareCursorFiles(tempDir, bridgeConfig, configDir = path.join(tempDir, 'cursor-config')) {
  const { command, args } = bridgeParts(bridgeConfig);
  const projectDir = path.join(tempDir, '.cursor');
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(projectDir, { recursive: true, mode: 0o700 });
  const mcp = { mcpServers: { minnow: { command, args, ...(bridgeConfig.env ? { env: bridgeConfig.env } : {}) } } };
  await writePrivate(path.join(projectDir, 'mcp.json'), `${JSON.stringify(mcp, null, 2)}\n`);
  // Keep what Cursor cached in an earlier run of this private config dir
  // (account, privacy, model metadata); its absence costs seconds at startup.
  // Only cache fields carry over — never approvals, sandbox or permissions.
  const cached = await fs.readFile(path.join(configDir, 'cli-config.json'), 'utf8').then(JSON.parse).catch(() => null);
  await writePrivate(path.join(configDir, 'cli-config.json'), `${JSON.stringify({
    ...Object.fromEntries(CURSOR_CACHED_CONFIG_KEYS.filter(key => cached?.[key] != null).map(key => [key, cached[key]])),
    version: 1,
    editor: { vimMode: false },
    permissions: {
      allow: ['Mcp(minnow:*)'],
      deny: ['Shell(*)', 'Read(**)', 'Write(**)', 'WebFetch(*)'],
    },
  }, null, 2)}\n`);
  return configDir;
}

function scopedEnv(bridgeConfig = {}, kind, secrets = {}) {
  const allowed = [
    'PATH', 'Path', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP',
    'SystemRoot', 'COMSPEC', 'ComSpec', 'LANG', 'LC_ALL', 'TERM', 'TERM_PROGRAM',
    // Claude Code reads its macOS Keychain login under the account named by USER;
    // without it the CLI reports "not logged in" despite a valid session.
    'USER', 'LOGNAME',
  ];
  const env = {};
  for (const key of allowed) if (typeof process.env[key] === 'string') env[key] = process.env[key];
  if (kind === 'claude' && process.env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
  for (const [key, value] of Object.entries(bridgeConfig.env ?? {})) {
    if (/^[A-Z_][A-Z0-9_]*$/i.test(key) && typeof value === 'string' && value.length <= 4096) env[key] = value;
  }
  if (typeof bridgeConfig.codexHome === 'string' && bridgeConfig.codexHome) env.CODEX_HOME = bridgeConfig.codexHome;
  if (typeof bridgeConfig.cursorConfigDir === 'string' && bridgeConfig.cursorConfigDir) env.CURSOR_CONFIG_DIR = bridgeConfig.cursorConfigDir;
  // Linux login state is separate from Cursor's private session config.
  if (kind === 'cursor' && process.env.XDG_CONFIG_HOME) env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
  // Antigravity reads its Google login from the OS keyring (Secret Service on Linux).
  if (kind === 'antigravity') {
    for (const key of ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE']) {
      if (typeof process.env[key] === 'string') env[key] = process.env[key];
    }
    // Minnow updates the CLI from its own Updates row, never under a live chat.
    env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
  }
  if (typeof bridgeConfig.claudeConfigDir === 'string' && bridgeConfig.claudeConfigDir) env.CLAUDE_CONFIG_DIR = bridgeConfig.claudeConfigDir;
  const cliToken = typeof secrets.cliToken === 'string' ? secrets.cliToken.trim() : '';
  const authKeys = kind === 'claude'
    ? ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
    : kind === 'codex' ? ['OPENAI_API_KEY', 'CODEX_API_KEY'] : kind === 'cursor' ? ['CURSOR_API_KEY'] : [];
  for (const key of authKeys) if (typeof process.env[key] === 'string' && process.env[key]) env[key] = process.env[key];
  if (cliToken && authKeys.length) env[authKeys[0]] = cliToken;
  return env;
}

/**
 * @param {{ kind: 'claude'|'codex'|'cursor-agent'|'antigravity', profile?: object, body?: object, tempDir: string, prompt: string, systemPrompt?: string, bridgeConfig?: object, secrets?: object, signal?: AbortSignal }} input
 */
export async function prepareAgentCliInvocation(input) {
  const kind = input.kind === 'cursor-agent' ? 'cursor' : input.kind;
  const profile = input.profile && typeof input.profile === 'object' ? input.profile : {};
  const bin = await resolveAgentCliBin({ kind: agentCliBinKind(kind), binPath: profile.binPath });
  const cwd = path.resolve(safeString(input.tempDir, 'tempDir', 4096));
  const prompt = safeString(input.prompt, 'prompt', MAX_TRANSCRIPT_BYTES);
  const systemPrompt = safeString(input.systemPrompt ?? '', 'systemPrompt', MAX_TRANSCRIPT_BYTES);
  if (Buffer.byteLength(prompt) + Buffer.byteLength(systemPrompt) > MAX_TRANSCRIPT_BYTES) throw new Error('Agent CLI transcript exceeds 8 MB.');
  const args = [...bin.argsPrefix];
  let cleanup;
  let claudeSettings;
  let stdin = '';
  let redactionSecrets = [];
  const model = safeString(input.body?.model ?? profile.modelId ?? '', 'model', 256);
  const contextWindow = agentCliContextWindowTokens(profile.contextWindowTokens);
  const effort = normalizeEffort(kind, safeString(input.body?.reasoning_effort ?? profile.effort ?? '', 'effort', 32).toLowerCase());

  if (kind === 'claude') {
    args.push('--print', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--input-format', 'stream-json', '--tools', '', '--allowedTools', 'mcp__minnow__*', '--setting-sources', '',
      ...(input.sessionId ? ['--session-id', input.sessionId] : ['--no-session-persistence']), '--strict-mcp-config', '--no-chrome',
      // Headless stream-json defaults to omitted thinking: blocks arrive with
      // empty text. Request summaries so Minnow can show live reasoning.
      '--thinking-display', 'summarized');
    const files = await prepareClaudeFiles(cwd, input.bridgeConfig ?? {}, systemPrompt);
    if (input.resumeId) {
      const sessionFlag = args.indexOf('--session-id');
      if (sessionFlag !== -1) args.splice(sessionFlag, 2);
      args.push('--resume', input.resumeId);
    }
    args.push('--mcp-config', files.mcpPath, '--system-prompt-file', files.systemPath);
    const extended = contextWindow > 200_000 && supportsClaudeExtendedContext(model);
    // Native 1M models need no suffix; older models and moving aliases do.
    const native1m = /^claude-(?:sonnet-5|opus-(?:4-[789]|5)|haiku-5-5|fable-5)/i.test(model);
    const claudeModel = extended && !native1m && !model.endsWith('[1m]') ? `${model}[1m]` : model;
    if (claudeModel) args.push('--model', claudeModel);
    claudeSettings = { fastMode: input.body?.minnow_cli_fast_mode === true };
    // Claude reads one --settings. The interactive transport writes its own
    // settings file (hooks), so it merges these in rather than adding a second.
    if (!input.interactive) args.push('--settings', JSON.stringify(claudeSettings));
    if (effort) args.push('--effort', effort);
    const configuredBudgetUsd = Number(profile.maxBudgetUsd);
    const requestedBudgetUsd = Number(input.body?.max_budget_usd);
    const maxBudgetUsd = Number.isFinite(configuredBudgetUsd) && configuredBudgetUsd > 0
      ? (Number.isFinite(requestedBudgetUsd) && requestedBudgetUsd > 0
        ? Math.min(configuredBudgetUsd, requestedBudgetUsd)
        : configuredBudgetUsd)
      : requestedBudgetUsd;
    if (Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0) args.push('--max-budget-usd', String(maxBudgetUsd));
    const imageRows = Array.isArray(input.body?.agentCliImages)
      ? input.body.agentCliImages
          .filter((row) => row && typeof row === 'object')
          .slice(0, 16)
          .map((row) => ({
            type: 'image',
            source: {
              type: 'base64',
              media_type: typeof row.source?.media_type === 'string'
                ? row.source.media_type
                : (typeof row.media_type === 'string' ? row.media_type : 'image/png'),
              data: safeString(row.source?.data ?? row.data ?? '', 'image data', 16 * 1024 * 1024),
            },
          }))
          .filter((row) => row.source.data)
      : [];
    const content = imageRows.length > 0 ? [{ type: 'text', text: prompt }, ...imageRows] : prompt;
    stdin = `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;
    if (input.interactive) {
      if (Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0) throw new Error('Claude interactive sessions do not support the CLI dollar budget. Clear the budget in Models → Subscriptions to use interactive chat.');
      const printFlags = new Map([['--print', 0], ['--output-format', 1], ['--include-partial-messages', 0], ['--input-format', 1], ['--no-session-persistence', 0]]);
      for (let i = args.length - 1; i >= 0; i--) if (printFlags.has(args[i])) args.splice(i, 1 + printFlags.get(args[i]));
      args.push('--permission-mode', 'dontAsk');
    }
  } else if (kind === 'codex') {
    const codexState = await prepareCodexHome(cwd, input.bridgeConfig ?? {}, input.secrets ?? {});
    const codexHome = codexState.home;
    cleanup = codexState.syncAuth;
    // Codex treats model, config, disable, approval, and sandbox as global
    // options; placing them after `exec` makes the installed CLI reject them.
    args.push('--ask-for-approval', 'never', '--sandbox', 'read-only');
    for (const feature of [
      'shell_tool', 'unified_exec',
      'hooks', 'memories', 'multi_agent', 'skill_mcp_dependency_install', 'apps',
      'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'computer_use',
      'image_generation', 'in_app_browser', 'in_app_local_automation', 'request_permissions_tool',
      'default_mode_request_user_input', 'sleep_tool', 'view_image', 'workspace_dependencies',
      'plugins', 'plugin_sharing', 'tool_suggest', 'skill_search',
    ]) {
      args.push('--disable', feature);
    }
    if (model) args.push('--model', model);
    if (input.body?.minnow_cli_fast_mode === true) args.push('--config', 'service_tier="priority"');
    if (effort) args.push('--config', `model_reasoning_effort=${tomlString(effort)}`);
    if (contextWindow) args.push('--config', `model_context_window=${contextWindow}`);
    args.push('exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-rules', '-');
    stdin = systemPrompt ? `${systemPrompt}\n\n${prompt}\n` : `${prompt}\n`;
    input.bridgeConfig = { ...(input.bridgeConfig ?? {}), codexHome };
  } else if (kind === 'antigravity') {
    // Antigravity runs only as an ACP server: Minnow drives the session, and the
    // model is picked per session (session/set_config_option), not on argv.
    // The prompt is sent with session/prompt, never on stdin or argv.
    bridgeParts(input.bridgeConfig ?? {});
    input.acp = true;
    const home = path.resolve(input.agentHome ?? path.join(cwd, 'antigravity-home'));
    await prepareAntigravityFiles(cwd, home);
    args.push('acp', '--disable-telemetry', '--agent', 'minnow', '--gemini-dir', home);
  } else {
    // Cursor's --print mode treats --print as a boolean and the prompt as an
    // optional positional. When that positional is omitted and stdin is not a
    // TTY, build-prompt.ts reads stdin to EOF. Putting the transcript on argv
    // hit Windows CreateProcess limits (~32 KiB) and rejected ordinary Minnow
    // turns at 24 KiB. Keep the prompt off argv on every platform.
    const cursorPrompt = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
    // ACP sessions keep their native store (acp-sessions/, chats/) in the
    // config dir. Place it beside cursor-data, outside the work dir that is
    // removed on close, so a restarted process can load the saved session.
    const configDir = await prepareCursorFiles(cwd, input.bridgeConfig ?? {},
      input.acp ? path.join(path.dirname(cwd), 'cursor-config') : undefined);
    input.bridgeConfig = { ...(input.bridgeConfig ?? {}), cursorConfigDir: configDir };
    // Capture native file credentials for output redaction, without copying
    // them to CURSOR_CONFIG_DIR (which the login store does not consult).
    const auth = await fs.readFile(cursorAuthPath(), 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (auth) {
      try {
        const collect = value => { for (const [name, entry] of Object.entries(value ?? {})) {
          if (entry && typeof entry === 'object') collect(entry);
          else if (/token|password|api.?key/i.test(name) && typeof entry === 'string') redactionSecrets.push(entry);
        } };
        collect(JSON.parse(auth));
      } catch { /* The native CLI validates its credential file. */ }
    }
    if (input.acp) {
      args.push('--trust', '--approve-mcps');
      if (model) args.push('--model', model);
      args.push('acp');
    } else args.push(
      '--print',
      '--output-format', 'stream-json',
      '--stream-partial-output',
      '--approve-mcps',
      // Headless scratch dirs are not a TTY; without --trust the CLI can block
      // on the workspace-trust prompt instead of running the turn.
      '--trust',
    );
    if (!input.acp && model) args.push('--model', model);
    // Cursor's documented CLI has no effort flag; its isolated config is
    // selected through CURSOR_CONFIG_DIR in the returned environment.
    stdin = cursorPrompt;
  }

  const env = applyAgentNodeEnv(scopedEnv(input.bridgeConfig, kind, input.secrets), bin.command);
  if (kind === 'cursor' && input.acp) {
    // Login state lives in the native account store, NOT CURSOR_CONFIG_DIR:
    // Keychain on macOS, APPDATA on Windows, XDG on Linux. Replacing HOME
    // loses Linux logins; copying auth into private config does not repair it.
    // Let Cursor own credential refresh while config and chat data stay private.
    // Cursor opens ~/.cursor/ai-tracking/ai-code-tracking.db during every
    // turn and SQLite does not create the folder, so each response otherwise
    // ends in "unable to open database file".
    await fs.mkdir(path.join(os.homedir(), '.cursor', 'ai-tracking'), { recursive: true, mode: 0o700 });
    env.CURSOR_DATA_DIR = path.join(path.dirname(cwd), 'cursor-data');
    if (process.env.CURSOR_AUTH_TOKEN) env.CURSOR_AUTH_TOKEN = process.env.CURSOR_AUTH_TOKEN;
  }
  if (kind === 'claude') {
    // Inline tool programs do not have the tool_use transcript boundaries our
    // MCP handoff/checkpoint protocol verifies. Keep native calls on that path.
    env.CLAUDE_CODE_INLINE_TOOLS = '0';
    // Minnow owns tool execution and waits for answers before continuing.
    // Claude must neither abandon a quiet handoff nor background it mid-question.
    env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT = '0';
    env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = '0';
    // Minnow owns chat titles. Claude's automatic title request otherwise
    // sends the entire replay transcript to a second, uncached inference.
    env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = '1';
    env.DISABLE_AUTO_COMPACT = '1';
    // Settings → Updates owns updates for Minnow's Claude processes.
    env.DISABLE_AUTOUPDATER = '1';
    if (input.interactive) {
      env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = 'false';
      env.MCP_CONNECTION_NONBLOCKING = '0';
      env.ENABLE_TOOL_SEARCH = 'false';
      env.TERM = 'xterm-256color';
      delete env.CLAUDE_CODE_ENTRYPOINT;
    }
  }
  if (kind === 'claude' && contextWindow) {
    env.CLAUDE_CODE_DISABLE_1M_CONTEXT = contextWindow <= 200_000 ? '1' : '0';
  }
  if (input.bridgeConfig?.mcpConfigPath) env.MINNOW_AGENT_MCP_CONFIG = String(input.bridgeConfig.mcpConfigPath);
  return {
    kind, command: bin.command, args, env, cwd, stdin, redactionSecrets,
    transport: input.interactive ? 'claude-interactive' : input.acp ? 'acp' : 'stream-json',
    ...(claudeSettings && input.interactive ? { claudeSettings } : {}),
    ...(input.acp ? { selectedModel: model, selectedEffort: effort, mcpServers: [{ name: 'minnow', ...bridgeParts(input.bridgeConfig ?? {}),
      env: Object.entries(input.bridgeConfig?.env ?? {}).map(([name, value]) => ({ name, value })) }] } : {}),
    keepStdinOpen: Boolean(input.acp) || kind === 'claude' && Boolean(input.sessionId || input.resumeId),
    shell: false, windowsHide: true, signal: input.signal,
    display: bin.display,
    cleanup,
  };
}
