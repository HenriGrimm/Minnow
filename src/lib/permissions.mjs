/**
 * One permission level for every agent action (Manual / Auto / Full access).
 *
 * Shared by the renderer gate (`src/tools/permission-gate.ts`), the server chat
 * policy (`server/chats/policy.js`) and the headless runner so the three can
 * never disagree about what a tool call is or whether it needs the user.
 *
 * Flow: `classifyToolCall` turns a call into an action (kind, risk, resources,
 * a human title/detail, and the key a "for this chat" grant would use), then
 * `decidePermission` maps level × action × grants × turn clamp to
 * allow / ask / deny. Nothing here performs I/O.
 */

import { parsePatch } from './apply-patch.mjs';
import { categorizeUrl } from './network-target.mjs';

// ── Levels ───────────────────────────────────────────────────────────────────

/** Ordered from most to least restrictive. */
export const PERMISSION_LEVELS = Object.freeze(['manual', 'auto', 'full']);
export const DEFAULT_PERMISSION_LEVEL = 'auto';

export const PERMISSION_LEVEL_META = Object.freeze({
  manual: Object.freeze({
    label: 'Manual',
    description: 'Ask before edits, commands, and anything outside this project',
    icon: 'hand',
  }),
  auto: Object.freeze({
    label: 'Auto',
    description: 'Minnow approves routine work and asks before risky actions',
    icon: 'shield-sparkle',
  }),
  full: Object.freeze({
    label: 'Full access',
    description: 'No prompts. Unrestricted files, commands, and internet',
    icon: 'shield-alert',
  }),
});

export function isPermissionLevel(value) {
  return typeof value === 'string' && PERMISSION_LEVELS.includes(value);
}

export function normalizePermissionLevel(value, fallback = DEFAULT_PERMISSION_LEVEL) {
  return isPermissionLevel(value) ? value : fallback;
}

/** The most restrictive of the given levels (delegation never widens authority). */
export function minPermissionLevel(...levels) {
  let rank = PERMISSION_LEVELS.length - 1;
  for (const level of levels) {
    if (!isPermissionLevel(level)) continue;
    rank = Math.min(rank, PERMISSION_LEVELS.indexOf(level));
  }
  return PERMISSION_LEVELS[rank];
}

/** Turn clamps narrow one turn (from a skill's `access` front matter); never widen. */
export const TURN_CLAMPS = Object.freeze(['lead', 'read-only', 'plans']);
export function normalizeTurnClamp(value) {
  return value === 'read-only' || value === 'plans' || value === 'lead' ? value : null;
}

/**
 * What a workspace Lead may change besides plan files: it coordinates other
 * chats, keeps the ledger (Issues, memory) and never edits the code itself.
 */
const LEAD_TOOLS = new Set([
  'lead_commit', 'lead_merge', 'lead_pr', 'chat_answer',
  'chat_create', 'chat_send', 'chat_stop', 'chat_retry_worktree',
  'issue_add', 'issue_update', 'issue_link', 'issue_comment', 'issue_assign', 'issue_unlink', 'issue_move',
  'bug_add', 'bug_update', 'memory_save', 'memory_forget',
  // Standing work for the workspace is coordination too; each change still needs approval.
  'automation_create', 'automation_update', 'automation_run', 'automation_delete',
  // So is getting a model ready for the chats it starts.
  'provider_add', 'provider_update', 'provider_remove', 'model_download', 'model_configure', 'model_start', 'model_stop',
]);

/** No shell or alternate delegation route, even for read-only commands. */
const LEAD_DENIED_COMMAND_TOOLS = new Set([
  'execute_code', 'spawn_sub_agent', 'agent',
  'execute_command', 'start_background_command', 'run_javascript', 'run_python', 'manage_dev_servers',
]);

/** One sentence the system prompt carries so the model knows how it is supervised. */
export function permissionLevelPromptLine(level) {
  switch (normalizePermissionLevel(level)) {
    case 'manual':
      return 'Permission level: Manual. Reads inside the project run freely; edits, commands, and anything outside the project wait for the user to approve. Respect denied actions and finish work that does not depend on them.';
    case 'full':
      return 'Permission level: Full access. Authorized actions run without approval. Stay within the requested scope and respect hard denials.';
    default:
      return 'Permission level: Auto. Routine work runs on its own; risky actions (outside the project, destructive, or sending data out) pause for the user. Respect denied actions and finish work that does not depend on them.';
  }
}

/** Prompt line for a turn clamp, or '' when the turn is unrestricted. */
export function turnClampPromptLine(clamp) {
  switch (normalizeTurnClamp(clamp)) {
    case 'read-only':
      return 'This turn is read-only (/ask): answer from reading and searching; do not edit files or change state.';
    case 'plans':
      return 'This turn is planning only (/plan): investigate freely and run safe commands, but only write Markdown under documentation/plans/ and issues.';
    case 'lead':
      return 'Workspace Lead: manage Issues, tasks, plans and repository review directly. Use only the offered Lead operations for authorized integration. Delegate substantive implementation, testing and investigation to chats. No general shell or code edits.';
    default:
      return '';
  }
}

/** Environment lines for the system prompt: permission level plus any turn clamp. */
export function permissionPromptBlock(level, clamp) {
  return [permissionLevelPromptLine(level), turnClampPromptLine(clamp)].filter(Boolean).join('\n');
}

// ── Tool tables ──────────────────────────────────────────────────────────────

/** No side effects and nothing leaves the machine: always allowed. */
const NO_EFFECT_TOOLS = new Set([
  'get_datetime', 'calculate', 'get_system_info', 'wait', 'ask_question', 'todo_write',
  'load_skill', 'plugin_inspect', 'present_files', 'show_visual', 'launch_minnow_app',
  'search_tools', 'search_mcp_tools',
  'agent_capabilities', 'chat_list', 'chat_read', 'chat_wait',
  'spawn_sub_agent', 'cancel_sub_agent', 'list_sub_agents', 'get_sub_agent_status', 'agent',
  'issue_get_state', 'issue_search', 'bug_get_state',
  'automation_list',
  'provider_list', 'model_list',
  'memory_search', 'memory_read',
  'minnow_docs_search', 'minnow_docs_read', 'minnow_docs_list',
  'fluid_rewatch', 'fluid_events',
  'search_settings', 'get_settings', 'get_appearance', 'read_diagnostics',
  'load_impeccable_context', 'load_aesthetics_reference',
  'action_inspect', 'release_inspect',
  'read_command_log', 'command_output', 'list_running_commands', 'stop_command', 'stop_background_command',
  // The agent's own private browser: reading it or closing it touches nothing of the user's.
  'browser_snapshot', 'browser_screenshot', 'browser_close',
  // Legacy mode tools still resolve while old transcripts replay.
  'set_chat_mode', 'create_chat_with_mode', 'propose_mode_switch',
]);

/** Filesystem reads; risk depends on where the path points. */
const READ_PATH_TOOLS = new Set([
  'list_directory', 'read_file', 'read_file_range', 'read_document', 'find_files',
  'get_file_metadata', 'search_in_file', 'grep', 'get_lsp_diagnostics', 'godot_inspect',
  'git_status', 'git_diff', 'git_log', 'repo_map', 'find_symbol', 'who_calls', 'read_symbol',
]);

/** Filesystem writes; risk depends on where the paths point. */
const EDIT_PATH_TOOLS = new Set([
  'save_file', 'apply_patch', 'append_file', 'insert_at_line', 'replace_text_in_file', 'edit_file',
  'make_directory', 'move_file', 'copy_file', 'delete_path',
  'create_pdf', 'create_spreadsheet', 'create_word_document',
]);

const PLAN_WRITE_TOOLS = new Set(['save_file', 'append_file', 'insert_at_line', 'replace_text_in_file', 'make_directory']);

const PATH_ARG_KEYS = {
  move_file: ['source', 'destination'],
  copy_file: ['source', 'destination'],
};

const SHELL_TOOLS = new Set([
  'execute_command', 'start_background_command', 'run_javascript', 'run_python',
  'godot_control', 'manage_dev_servers', 'run_impeccable',
]);

const GIT_WRITE_TOOLS = new Set(['git_add', 'git_commit', 'git_checkout', 'git_branch']);

/** Writes to Minnow's own data (tracker, wiki, clipboard). */
const APP_WRITE_TOOLS = new Set([
  'issue_add', 'issue_update', 'issue_link', 'issue_delete', 'issue_comment', 'issue_assign',
  'issue_unlink', 'issue_move', 'bug_add', 'bug_update',
  'memory_save', 'memory_forget', 'manage_brain',
  'write_clipboard',
]);

const NETWORK_READ_TOOLS = new Set([
  'web_search', 'web_search_ddg', 'web_search_tavily', 'web_search_searxng',
  'model_search',
  'web_map', 'web_extract', 'wikipedia_search', 'fetch_web_content', 'rag_web_content', 'web_fetch',
]);

/** Tools that fetch the URL from this computer, so the URL's network location matters. */
const LOCAL_FETCH_TOOLS = new Set(['fetch_web_content', 'rag_web_content', 'web_fetch']);

const NETWORK_TARGET_RISK = {
  loopback: { risk: 'elevated', reason: 'Reaches a server on this computer' },
  private: { risk: 'elevated', reason: 'Reaches your local network' },
  'link-local': { risk: 'high', reason: 'Reaches a link-local address' },
  metadata: { risk: 'high', reason: 'Reaches a cloud metadata service' },
};

/** Remote writes on a forge (GitHub Actions, releases). */
const REMOTE_WRITE_TOOLS = new Set([
  'action_run', 'action_cancel', 'action_command', 'release_manage', 'release_asset',
]);

/** Changes to providers and models. High risk ones decide where chats and keys are sent, or fill the disk. */
const MODEL_WRITE_RISK = Object.freeze({
  provider_add: 'high', provider_update: 'high', provider_remove: 'high', model_download: 'high',
  model_configure: 'elevated', model_start: 'elevated', model_stop: 'elevated',
});

const AUTOMATION_WRITE_TOOLS = new Set(['automation_create', 'automation_update', 'automation_run', 'automation_delete']);

const SETTINGS_TOOLS = new Set(['update_settings', 'update_appearance', 'upload_appearance_asset', 'plugin_manage']);

const SECURITY_SETTING_PATTERN = /security|permission|filesystem|sandbox|device|network|lan|tailscale|secret|token|password|api.?key|allowlist|remote/i;

// ── Paths ────────────────────────────────────────────────────────────────────

function normSlashes(p) {
  let out = String(p).trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (/^[a-zA-Z]:\//.test(out)) out = out.charAt(0).toUpperCase() + out.slice(1);
  if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function isAbsolutePath(p) {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('\\');
}

/** Collapse `.` and `..` segments without touching the filesystem. */
function collapse(p) {
  const abs = p.startsWith('/');
  const drive = /^[A-Z]:\//.test(p) ? p.slice(0, 2) : '';
  const body = drive ? p.slice(2) : p;
  const out = [];
  for (const seg of body.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (out.length) out.pop(); continue; }
    out.push(seg);
  }
  return `${drive}${abs || drive ? '/' : ''}${out.join('/')}`;
}

/** Drive-letter paths name the same file in any letter case; POSIX paths may not. */
function pathKey(p) {
  return /^[a-zA-Z]:(\/|$)/.test(p) ? p.toLowerCase() : p;
}

/** Resolve a tool path argument the way the server does (relative to the workspace). */
export function resolveActionPath(userPath, workspaceRoot, homeDir = '', folders = []) {
  let raw = String(userPath ?? '').trim();
  if (!raw) return '';
  // `@id/…` names a folder added to the workspace (server/workspace/folders.js).
  const alias = folders.length ? /^@([^\\/]+)(?:[\\/]+(.*))?$/s.exec(raw) : null;
  const folder = alias && folders.find((f) => f.id && f.id.toLowerCase() === alias[1].toLowerCase());
  if (folder) return collapse(normSlashes(`${folder.path}/${alias[2] ?? ''}`));
  if ((raw === '~' || raw.startsWith('~/')) && homeDir) raw = `${homeDir}${raw.slice(1)}`;
  const slashed = normSlashes(raw);
  if (isAbsolutePath(slashed)) return collapse(slashed);
  const root = normSlashes(workspaceRoot || '');
  return collapse(root ? `${root}/${slashed}` : slashed);
}

function isUnder(resolved, root) {
  const r = pathKey(normSlashes(root));
  if (!r) return false;
  const p = pathKey(resolved);
  return p === r || p.startsWith(r.endsWith('/') ? r : `${r}/`);
}

const SECRET_PATH_PATTERNS = [
  /(^|\/)\.env(\.[^/]*)?$/i,
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.aws\/credentials$/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)\.netrc$/,
  /(^|\/)\.npmrc$/,
  /(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/,
  /\.(pem|p12|pfx|key)$/i,
  /(^|\/)Library\/Keychains(\/|$)/,
  // Sign-ins other tools keep in plain files.
  /(^|\/)\.git-credentials$/,
  /(^|\/)git\/credentials$/,
  /(^|\/)_netrc$/i,
  /(^|\/)(gh|GitHub CLI)\/hosts\.yml$/i,
  /(^|\/)glab-cli\/config\.yml$/i,
  /(^|\/)\.config\/hub$/,
  /(^|\/)github-copilot\/(hosts|apps)\.json$/i,
  /(^|\/)\.claude\/\.credentials\.json$/,
  /(^|\/)\.claude\.json$/,
  /(^|\/)(\.codex|codex-home)\/auth\.json$/,
  /(^|\/)(\.cursor|cursor)\/auth\.json$/i,
  /(^|\/)Cursor\/User\/globalStorage\/state\.vscdb$/i,
  /(^|\/)\.gemini\/oauth_creds\.json$/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)\.kube\/config$/,
  /(^|\/)\.pypirc$/,
  // Cloud sign-ins.
  /(^|\/)gcloud\/(credentials\.db|access_tokens\.db|application_default_credentials\.json|legacy_credentials(\/|$))/i,
  /(^|\/)\.azure\/(msal_token_cache\.(json|bin)|accessTokens\.json|service_principal_entries\.json)$/,
  /(^|\/)\.aws\/(sso|cli)\/cache(\/|$)/,
  // Package registries and build tools.
  /(^|\/)\.cargo\/credentials(\.toml)?$/,
  /(^|\/)\.gem\/credentials$/,
  /(^|\/)\.m2\/settings(-security)?\.xml$/,
  /(^|\/)\.gradle\/gradle\.properties$/,
  /(^|\/)NuGet\/NuGet\.Config$/i,
  // Hosting and deploy CLIs.
  /(^|\/)com\.vercel\.cli\/(Data\/)?auth\.json$/i,
  /(^|\/)(\.config|Preferences|AppData\/Roaming)\/netlify\/(Config\/)?config\.json$/i,
  /(^|\/)(\.fly|flyctl)\/config\.yml$/,
  /(^|\/)\.wrangler\/config\/default\.toml$/,
  /(^|\/)configstore\/firebase-tools\.json$/,
  /(^|\/)\.supabase\/access-token$/,
  /(^|\/)\.terraform\.d\/credentials\.tfrc\.json$/,
  /(^|\/)\.vault-token$/,
  /(^|\/)rclone\/rclone\.conf$/,
  /(^|\/)\.(s3cfg|boto|pgpass|my\.cnf)$/,
  /(^|\/)huggingface\/token$/,
  // Operating system and browser credential stores.
  /(^|\/)Microsoft\/(Credentials|Protect|Vault)(\/|$)/i,
  /(^|\/)\.local\/share\/keyrings(\/|$)/,
  /(^|\/)(Google\/Chrome|google-chrome|Chromium|chromium|BraveSoftware|Microsoft\/Edge|microsoft-edge)\/.*\/(Login Data|Cookies|Web Data)$/i,
  /(^|\/)(Firefox|firefox)\/.*\/(logins\.json|key4\.db|cookies\.sqlite)$/i,
  // Shell histories keep pasted tokens and passwords.
  /(^|\/)\.(bash|zsh)_history$/,
  /(^|\/)fish_history$/,
  /(^|\/)PSReadLine\/ConsoleHost_history\.txt$/i,
];

export function isSecretPath(resolved) {
  if (/(^|\/)\.env\.(example|sample|template)$/i.test(resolved)) return false;
  return SECRET_PATH_PATTERNS.some((re) => re.test(resolved));
}

/**
 * Paths inside a Minnow home that hold the encryption key, the API session
 * token or a secret store, relative to that home.
 */
const FLOOR_ENTRIES = [
  '.key', 'session-token', 'secrets', 'auth', 'providers/*/secrets.json', 'mcp/secrets.json', 'mcp/oauth',
  'webhooks/secrets', 'webhooks/secrets.json',
  // Agent CLI homes Minnow prepares hold copies of the CLIs' sign-ins and the MCP bridge credential.
  'cli-sessions', 'tmp/agent-cli', 'tmp/codex-app-server',
  // A browser launch ticket trades for the session token once.
  'run/launch.html',
  // Sign-ins to the person's other computers.
  'computers',
];
const FLOOR_RELATIVE = /^(?:\.key|session-token|secrets(?:\/.*)?|auth(?:\/.*)?|providers\/[^/]+\/secrets\.json(?:\.[^/]*)?|mcp\/secrets\.json(?:\.[^/]*)?|mcp\/oauth(?:\/.*)?|webhooks\/secrets(?:\.json)?(?:\/.*)?|cli-sessions(?:\/.*)?|tmp\/agent-cli(?:\/.*)?|tmp\/codex-app-server(?:\/.*)?|run\/launch\.html|computers(?:\/.*)?)$/i;

function minnowHomesFor(homeDir, minnowHome) {
  return [minnowHome, homeDir ? `${homeDir}/.minnow` : ''].filter(Boolean).map(normSlashes);
}

/**
 * `resolved` relative to the Minnow home holding it, compared in any letter
 * case (Windows and macOS file systems ignore it). With no home known, any
 * `.minnow` folder counts.
 */
function relativeToMinnowHome(resolved, homeDir, minnowHome) {
  const homes = minnowHomesFor(homeDir, minnowHome);
  const lower = resolved.toLowerCase();
  for (const home of homes) {
    const h = home.toLowerCase();
    if (lower === h) return '';
    if (lower.startsWith(`${h}/`)) return resolved.slice(home.length + 1);
  }
  if (homes.length) return null;
  const m = /(?:^|\/)\.minnow(?:\/(.*))?$/i.exec(resolved);
  return m ? m[1] ?? '' : null;
}

/**
 * Minnow's encryption key, session token and secret stores: never readable or
 * writable by an agent, at any permission level.
 */
function isFloorPath(resolved, homeDir, minnowHome) {
  const rel = relativeToMinnowHome(resolved, homeDir, minnowHome);
  return rel !== null && rel !== '' && FLOOR_RELATIVE.test(rel);
}

/**
 * File tools also refuse a `.minnow/.key` in any folder: no project keeps a
 * file there, so the backstop costs nothing. Shell text is not held to this,
 * because `grep ".minnow/.key"` names the string, not the file.
 */
function isFloorFile(resolved, homeDir, minnowHome) {
  return isFloorPath(resolved, homeDir, minnowHome) || /(^|\/)\.minnow\/\.key$/i.test(resolved);
}

/**
 * The floor test for a real filesystem path, for the server's path-safety
 * check after symlinks are resolved (`server/runtime/path-access.js`).
 * @param {string} absPath
 * @param {{ homeDir?: string, minnowHome?: string }} [homes]
 */
export function isFloorFilePath(absPath, { homeDir = '', minnowHome = '' } = {}) {
  return isFloorFile(normSlashes(absPath), homeDir ? normSlashes(homeDir) : '', minnowHome ? normSlashes(minnowHome) : '');
}

/** A shell path that is the Minnow home, or a folder on the way to a secret store (`ls ~/.minnow/providers`). */
function isFloorAncestor(resolved, homeDir, minnowHome) {
  const rel = relativeToMinnowHome(resolved, homeDir, minnowHome);
  if (rel === null) return false;
  if (rel === '') return true;
  const parts = rel.split('/');
  return FLOOR_ENTRIES.some((entry) => {
    const want = entry.split('/');
    return want.length > parts.length &&
      parts.every((p, i) => want[i] === '*' || want[i].toLowerCase() === p.toLowerCase());
  });
}

/** A glob (`~/.minnow/.k*`, `~/.minnow/providers/*\/secrets.*`) that could name a floor path or its folders. */
function globMayHitFloor(resolved, homeDir, minnowHome) {
  if (!/[*?[]/.test(resolved)) return false;
  const pattern = resolved.replace(/\[[^\]/]*\]/g, '?');
  const body = pattern.split('').map((ch) => (ch === '*' ? '[^/]*' : ch === '?' ? '[^/]'
    : /[\\^$.|+(){}[\]]/.test(ch) ? `\\${ch}` : ch)).join('');
  const re = new RegExp(`^${body}$`, 'i');
  const homes = minnowHomesFor(homeDir, minnowHome);
  const literal = homes.length ? null : /^(.*?\/\.minnow)(?=\/|$)/i.exec(pattern);
  if (literal) homes.push(literal[1]);
  return homes.some((home) => re.test(home) || FLOOR_ENTRIES.some((entry) => {
    const parts = entry.replace('*', 'p').split('/');
    return parts.some((_, i) => re.test(`${home}/${parts.slice(0, i + 1).join('/')}`));
  }));
}

function toolPathArgs(name, args) {
  if (name === 'apply_patch') {
    try {
      return parsePatch(args.patch).flatMap((file) => (file.move ? [file.path, file.move] : [file.path]));
    } catch {
      return [];
    }
  }
  if (name === 'present_files' && Array.isArray(args.files)) {
    return args.files.flatMap((f) => (f && typeof f.path === 'string' && f.path.trim() ? [f.path.trim()] : []));
  }
  if (name === 'git_add' && Array.isArray(args.paths)) {
    return args.paths.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim());
  }
  const keys = PATH_ARG_KEYS[name] ?? ['path'];
  const out = [];
  for (const key of keys) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  }
  return out;
}

// ── Shell ────────────────────────────────────────────────────────────────────

const READ_ONLY_COMMANDS = new Set([
  'ls', 'll', 'la', 'cat', 'head', 'tail', 'wc', 'rg', 'grep', 'egrep', 'fgrep', 'ag', 'pwd',
  'echo', 'printf', 'which', 'where', 'type', 'file', 'stat', 'du', 'df', 'tree', 'less', 'more',
  'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'basename', 'dirname', 'realpath', 'readlink',
  'whoami', 'id', 'uname', 'date', 'env', 'printenv', 'hostname', 'jq', 'yq', 'column', 'nl',
  'true', 'false', 'test', 'sha1sum', 'sha256sum', 'shasum', 'md5', 'md5sum', 'Get-ChildItem',
  'Get-Content', 'dir', 'Select-String', 'Get-Location',
]);

const READ_ONLY_GIT = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'describe',
  'shortlog', 'grep', 'reflog', 'cat-file', 'merge-base', 'name-rev', 'whatchanged',
]);

/** `git branch` / `git tag` options that only filter or format a listing; the value-taking ones may consume the next token. */
const GIT_LIST_FLAGS = /^(-a|--all|-r|--remotes|-v+|--verbose|-l|--list|-i|--ignore-case|--show-current|--(no-)?color(=.*)?|--(no-)?column(=.*)?|--abbrev(=.*)?|--no-abbrev|-n\d*|--sort=.*|--format=.*|--(no-)?contains(=.*)?|--(no-)?merged(=.*)?|--points-at(=.*)?)$/;
const GIT_LIST_VALUE_FLAGS = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format']);

/**
 * True only for the listing forms of subcommands that can also write:
 * `git branch -f main origin/main`, `git branch new`, `git tag v1` and
 * `git reflog expire` all change refs, while `git branch -a` does not.
 */
function isReadOnlyGitSubcommand(sub, args) {
  if (sub === 'branch' || sub === 'tag') {
    // A bare name creates a branch or tag; with --list it is a pattern.
    const listing = args.some((a) => a === '-l' || a === '--list') || (sub === 'branch' && args.includes('--show-current'));
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (GIT_LIST_VALUE_FLAGS.has(arg)) { i += 1; continue; }
      if (GIT_LIST_FLAGS.test(arg)) continue;
      if (!arg.startsWith('-') && listing) continue;
      return false;
    }
    return true;
  }
  if (sub === 'reflog') return !['expire', 'delete', 'drop'].includes(args[0]);
  if (sub === 'remote') return args.length === 0 || (args.length === 1 && (args[0] === '-v' || args[0] === '--verbose'));
  if (sub === 'config') return args.includes('--get') || args.includes('--get-all');
  if (sub === 'stash') return args[0] === 'list' || args[0] === 'show';
  if (sub === 'worktree') return args[0] === 'list';
  return READ_ONLY_GIT.has(sub);
}

function isGitVersionProbe(args) {
  return args.length === 1 && ['--version', '-v', 'version'].includes(args[0]);
}

/**
 * Arguments that turn a read-only git subcommand into one that writes a file
 * (`--output`) or runs a program (`grep -O<cmd>`, `--ext-diff`, `--textconv`).
 */
function gitArgRunsOrWrites(sub, arg) {
  if (/^--(?:output|ext-diff|textconv)(?:=|$)/.test(arg)) return true;
  return sub === 'grep' && (/^-O/.test(arg) || /^--open-files-in-pager(?:=|$)/.test(arg));
}

/** `git [global options] <sub> [args]`, skipping global options that take a value. */
function parseGitInvocation(tokens) {
  const globals = [];
  let i = 1;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    globals.push(tokens[i]);
    if (/^(?:-c|-C|--git-dir|--work-tree|--namespace|--exec-path|--super-prefix|--config-env|--list-cmds)$/.test(tokens[i])) {
      globals.push(tokens[i + 1] ?? '');
      i++;
    }
    i++;
  }
  return { globals, sub: tokens[i] ?? '', args: tokens.slice(i + 1) };
}

/** Global options that change git's configuration, which can name programs to run. */
function gitOverridesConfig(globals) {
  return globals.some((t) => t === '-c' || /^--config-env(?:=|$)/.test(t) || /^--exec-path(?:=|$)/.test(t));
}

/** Commands that run another command named in their arguments. */
const COMMAND_WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'timeout', 'stdbuf', 'xargs']);

/** Environment assignments that cannot make a read-only command run anything else. */
const SAFE_ENV_NAMES = new Set(['NO_COLOR', 'FORCE_COLOR', 'CLICOLOR', 'CLICOLOR_FORCE', 'TERM', 'COLUMNS', 'LINES', 'LANG', 'LANGUAGE', 'TZ', 'CI', 'GIT_TERMINAL_PROMPT',
  'GH_PROMPT_DISABLED', 'GH_NO_UPDATE_NOTIFIER', 'GH_REPO', 'GH_HOST', 'NO_PROMPT']);
const PAGER_ENV_NAMES = new Set(['PAGER', 'GIT_PAGER', 'GH_PAGER', 'GLAB_PAGER']);

function isSafeEnvAssignment(token) {
  const eq = token.indexOf('=');
  const name = token.slice(0, eq);
  const value = token.slice(eq + 1);
  if (SAFE_ENV_NAMES.has(name) || /^LC_[A-Z]+$/.test(name)) return true;
  return PAGER_ENV_NAMES.has(name) && (value === '' || value === 'cat');
}

// ── Forge CLIs (gh, glab) ────────────────────────────────────────────────────

/**
 * Listing and viewing forms of `gh` and `glab`: they read the forge and change
 * nothing, so they run where read-only git runs (Manual, /ask, /plan). `null`
 * is a command with no verb (`gh status`). Not here on purpose: `glab variable`
 * (GitLab CI variables often hold secrets) and `glab ci view` (an interactive
 * screen that can run jobs).
 */
const FORGE_READS = {
  gh: {
    pr: ['list', 'view', 'diff', 'checks', 'status'],
    issue: ['list', 'view', 'status'],
    run: ['list', 'view', 'watch'],
    workflow: ['list', 'view'],
    release: ['list', 'view'],
    repo: ['list', 'view'],
    search: ['repos', 'issues', 'prs', 'code', 'commits'],
    label: ['list'],
    cache: ['list'],
    secret: ['list'],
    ruleset: ['list', 'view', 'check'],
    org: ['list'],
    extension: ['list'],
    gist: ['list', 'view'],
    project: ['list', 'view', 'item-list', 'field-list'],
    auth: ['status'],
    alias: ['list'],
    status: null,
    help: null,
    version: null,
  },
  glab: {
    mr: ['list', 'view', 'diff'],
    issue: ['list', 'view'],
    ci: ['list', 'status', 'get', 'trace'],
    release: ['list', 'view'],
    repo: ['view'],
    label: ['list'],
    auth: ['status'],
    help: null,
    version: null,
  },
};

/** Forms that change only this computer (a checkout, a download, a browser tab): not read-only, but nothing is sent. */
const FORGE_LOCAL = {
  gh: { pr: ['checkout'], repo: ['clone'], run: ['download'], release: ['download'], gist: ['clone'], config: ['get', 'list'], browse: null, completion: null },
  glab: { mr: ['checkout'], repo: ['clone'], config: ['get'], completion: null },
};

/** `--web` / `-w` (alone or in a short-flag cluster such as `-cw`) opens a browser. */
function forgeOpensBrowser(args) {
  return args.some((a) => a === '--web' || /^-[A-Za-z]*w[A-Za-z]*$/.test(a));
}

/**
 * `gh api` / `glab api` reads only as a GET: no method other than GET/HEAD,
 * fields only with an explicit GET (they become query parameters), no
 * `--input`, no method-override header, and never `graphql` (always a POST,
 * and a mutation cannot be told from a query by shape).
 */
function forgeApiIsRead(args) {
  let method = '';
  let fields = false;
  let endpoint = '';
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '-X' || a === '--method') { method = String(args[i + 1] ?? '').toUpperCase(); i += 1; continue; }
    const inline = /^(?:-X|--method=)(.+)$/.exec(a);
    if (inline) { method = inline[1].toUpperCase(); continue; }
    if (/^(?:-f|-F|--field|--raw-field)$/.test(a)) { fields = true; i += 1; continue; }
    if (/^(?:-[fF].|--(?:raw-)?field=)/.test(a)) { fields = true; continue; }
    if (a === '--input' || a.startsWith('--input=')) return false;
    if (a === '-H' || a === '--header') {
      if (/method-override/i.test(String(args[i + 1] ?? ''))) return false;
      i += 1;
      continue;
    }
    if (/^(?:-H|--header=)/.test(a)) { if (/method-override/i.test(a)) return false; continue; }
    if (/^(?:-q|--jq|-t|--template|--hostname|-p|--preview|--cache)$/.test(a)) { i += 1; continue; }
    if (a.startsWith('-')) continue;
    if (!endpoint) endpoint = a;
  }
  if (!endpoint || /^\/?graphql$/i.test(endpoint)) return false;
  if (method) return method === 'GET' || method === 'HEAD';
  return !fields;
}

/**
 * Classify a `gh` / `glab` invocation: `readOnly` for the listing and viewing
 * forms, `writes` for anything that may change the forge (every other verb,
 * which keeps new gh commands asking until they are listed here).
 * @param {string[]} tokens with tokens[0] = gh | glab
 */
function classifyForgeCommand(tokens) {
  const cli = tokens[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
  const args = tokens.slice(1);
  const reads = FORGE_READS[cli];
  if (!reads) return { readOnly: false, writes: false };
  if (args.length === 0 || args.every((a) => a === '--help' || a === '--version')) return { readOnly: true, writes: false };
  const [group, verb] = args;
  if (args.includes('--help')) return { readOnly: true, writes: false };
  if (group === 'api') {
    const read = forgeApiIsRead(args.slice(1));
    return { readOnly: read, writes: !read };
  }
  const local = FORGE_LOCAL[cli][group];
  const isLocal = local === null || (Array.isArray(local) && local.includes(verb));
  const listed = Object.hasOwn(reads, group) && (reads[group] === null || reads[group].includes(verb));
  if (listed && !forgeOpensBrowser(args)) return { readOnly: true, writes: false };
  if (listed || isLocal) return { readOnly: false, writes: false };
  return { readOnly: false, writes: true };
}

/**
 * Strip wrappers such as `env FOO=1 cmd`, `nice -n 5 cmd`, `timeout 10 cmd` or
 * `xargs cmd` so the command that actually runs is the one classified.
 * `env -S "cmd args"` is split the way env splits it.
 */
function unwrapCommand(tokens) {
  let t = tokens;
  let viaXargs = false;
  let assignments = [];
  for (let guard = 0; guard < 8 && t.length; guard++) {
    const bin = t[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
    if (!COMMAND_WRAPPERS.has(bin)) break;
    let i = 1;
    let split = null;
    if (bin === 'env') {
      while (i < t.length) {
        const a = t[i];
        if (a === '-S' || a === '--split-string') { split = [...tokenize(t[i + 1] ?? ''), ...t.slice(i + 2)]; break; }
        if (/^(?:-S|--split-string=)./.test(a)) { split = [...tokenize(a.replace(/^(?:-S|--split-string=)/, '')), ...t.slice(i + 1)]; break; }
        if (/^(?:-u|--unset|-C|--chdir)$/.test(a)) { i += 2; continue; }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) { assignments.push(a); i++; continue; }
        if (a.startsWith('-')) { i++; continue; }
        break;
      }
    } else if (bin === 'nice') {
      if (t[1] === '-n' || t[1] === '--adjustment') i = 3;
      else if (/^-(?:n)?-?\d+$|^--adjustment=/.test(t[1] ?? '')) i = 2;
    } else if (bin === 'timeout') {
      while (i < t.length && t[i].startsWith('-')) i += /^-[sk]$/.test(t[i]) ? 2 : 1;
      i++;
    } else if (bin === 'xargs') {
      viaXargs = true;
      while (i < t.length && t[i].startsWith('-')) i += /^-[ILnPsdEa]$/.test(t[i]) ? 2 : 1;
    } else {
      while (i < t.length && t[i].startsWith('-')) i++;
    }
    const rest = split ?? t.slice(i);
    if (!rest.length) return { tokens: bin === 'env' ? t : [], viaXargs, assignments };
    const stripped = stripEnvAssignments(rest);
    assignments = assignments.concat(rest.slice(0, rest.length - stripped.length));
    t = stripped;
  }
  return { tokens: t, viaXargs, assignments };
}

/** Shells that run their argument as a script: `bash -c "…"`, `pwsh -Command …`, `cmd /c …`. */
function innerShellScript(bin, tokens) {
  const name = bin.toLowerCase().replace(/\.exe$/, '');
  if (['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'].includes(name)) {
    const at = tokens.findIndex((t, i) => i > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t));
    return at > 0 ? { script: tokens[at + 1] ?? '' } : null;
  }
  if (name === 'powershell' || name === 'pwsh') {
    if (tokens.some((t, i) => i > 0 && /^-(?:e|ec|enc|encodedcommand)$/i.test(t))) return { encoded: true };
    const at = tokens.findIndex((t, i) => i > 0 && /^-(?:c|command)$/i.test(t));
    if (at > 0) return { script: tokens.slice(at + 1).join(' ') };
    const file = tokens.findIndex((t, i) => i > 0 && /^-(?:f|file)$/i.test(t));
    return file > 0 ? null : tokens.length > 1 && !tokens[1].startsWith('-') ? { script: tokens.slice(1).join(' ') } : null;
  }
  if (name === 'cmd') {
    const at = tokens.findIndex((t, i) => i > 0 && /^\/[ck]$/i.test(t));
    return at > 0 ? { script: tokens.slice(at + 1).join(' ') } : null;
  }
  return null;
}

/**
 * Folders that credential stores live under, by environment variable. Callers
 * on the server pass the real values; these defaults derive from the home.
 */
const ENV_DIR_DEFAULTS = {
  APPDATA: 'AppData/Roaming',
  LOCALAPPDATA: 'AppData/Local',
  XDG_CONFIG_HOME: '.config',
  XDG_DATA_HOME: '.local/share',
  XDG_CACHE_HOME: '.cache',
  CODEX_HOME: '.codex',
  CLAUDE_CONFIG_DIR: '.claude',
};

function envDir(name, homeDir, envDirs) {
  const given = envDirs?.[name];
  if (typeof given === 'string' && given.trim()) return normSlashes(given);
  const rel = ENV_DIR_DEFAULTS[name];
  return rel ? `${homeDir || '~'}/${rel}` : '';
}

/**
 * Expand the folder spellings a shell would expand: `~`, `$HOME`, `${HOME}`,
 * `$env:USERPROFILE`, `%USERPROFILE%`, `$MINNOW_HOME`, `%MINNOW_HOME%`, and the
 * same forms of APPDATA, LOCALAPPDATA, XDG_*_HOME, CODEX_HOME and CLAUDE_CONFIG_DIR.
 */
function expandShellHome(token, homeDir, minnowHome, envDirs) {
  const minnow = /^(?:\$\{?MINNOW_HOME\}?|\$env:MINNOW_HOME|%MINNOW_HOME%)(?=$|[\\/])/i.exec(token);
  if (minnow) return `${minnowHome || `${homeDir || '~'}/.minnow`}${token.slice(minnow[0].length)}`;
  const home = /^(?:~|\$\{?HOME\}?|\$\{?USERPROFILE\}?|\$env:(?:USERPROFILE|HOME)|%(?:USERPROFILE|HOME)%)(?=$|[\\/])/i.exec(token);
  if (home) return `${homeDir || '~'}${token.slice(home[0].length)}`;
  const named = /^(?:\$\{?([A-Za-z_]\w*)\}?|\$env:([A-Za-z_]\w*)|%([A-Za-z_]\w*)%)(?=$|[\\/])/i.exec(token);
  if (!named) return null;
  const name = (named[1] ?? named[2] ?? named[3]).toUpperCase();
  const dir = name in ENV_DIR_DEFAULTS ? envDir(name, homeDir, envDirs) : '';
  return dir ? `${dir}${token.slice(named[0].length)}` : null;
}

/** A path rooted in a variable the classifier cannot resolve (`$BUILD_DIR/x`, `%FOO%\\x`). */
function isUnknownVariablePath(token) {
  return /^(?:\$\{?[A-Za-z_]\w*\}?|\$env:[A-Za-z_]\w*|%[A-Za-z_]\w*%)[\\/]/i.test(token);
}

/** Commands whose arguments are text, not files, at least in the given positions. */
const PATTERN_FIRST_COMMANDS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'Select-String']);
const TEXT_ONLY_COMMANDS = new Set(['echo', 'printf', 'Write-Host', 'Write-Output']);
const PATTERN_VALUE_FLAGS = /^(?:-e|--regexp|-S|-G|--grep|-m|--message|-Pattern)$/i;

/**
 * Indexes of tokens that are search patterns or messages rather than paths,
 * so `grep -rn "server.key" src` does not read as touching a key file.
 */
function textTokenIndexes(bin, tokens) {
  const skip = new Set();
  if (TEXT_ONLY_COMMANDS.has(bin)) {
    for (let i = 1; i < tokens.length; i += 1) skip.add(i);
    return skip;
  }
  let patternSeen = false;
  const gitGrep = bin === 'git' && tokens.includes('grep');
  for (let i = 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (PATTERN_VALUE_FLAGS.test(t)) { skip.add(i + 1); patternSeen = true; i += 1; continue; }
    if (t.startsWith('-')) continue;
    if (gitGrep && t === 'grep') continue;
    if ((PATTERN_FIRST_COMMANDS.has(bin) || gitGrep) && !patternSeen) { skip.add(i); patternSeen = true; }
  }
  return skip;
}

/** Reject shell forms that can change state even when the leading command
 * looks like discovery to the general approval classifier. */
function isClampedShellRead(command) {
  const unquoted = command.replace(/'[^']*'/g, '');
  if (/[<>\x60%\r$]|(^|[^&])&(?!&)/.test(unquoted)) return false;
  return splitShellSegments(command).every(({ text }) => {
    const [bin, sub, ...args] = tokenize(text);
    if (!bin || !/^[\w-]+$/.test(bin)) return false;
    if (bin === 'git') {
      if (isGitVersionProbe([sub, ...args])) return true;
      if (sub === 'reflog') return args.length === 0 || args[0] === 'show';
      if (sub === 'branch' || sub === 'remote') return args.length === 0;
      if (sub === 'config') return args[0] === '--get';
      return READ_ONLY_GIT.has(sub) && !args.some(arg => gitArgRunsOrWrites(sub, arg));
    }
    if (bin === 'env') return sub === undefined;
    if (bin === 'gh' || bin === 'glab') return classifyForgeCommand([bin, sub, ...args].filter((t) => t !== undefined)).readOnly;
    if (bin === 'find') return !/(?:^|\s)-(?:delete|exec|ok|fprint|fls)/.test(text);
    if (bin === 'sort') return ![sub, ...args].some(arg => /^-(?:[A-Za-z]*o|-[Oo]utput)/.test(arg ?? ''));
    if (bin === 'yq' || bin === 'less' || bin === 'more' || bin === 'date') return false;
    return true;
  });
}

/** Leading tokens that are version/help probes for any binary. */
function isVersionProbe(tokens) {
  return tokens.length === 2 && /^(--version|-v|-V|version|--help|-h)$/.test(tokens[1]);
}

/** Where a dev server's `cwd` starts: its folder, named by `folder` or by an id such as `web@api`. */
function devServerRoot(args, workspaceRoot, folders) {
  const id = str(args.folder).replace(/^@/, '') || str(args.id).split('@')[1];
  return (id && folders.find((f) => f.id === id.toLowerCase())?.path) || workspaceRoot;
}

/** Split on command separators outside quotes. Good enough for classification, not execution. */
export function splitShellSegments(command) {
  const segments = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote && command[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; current += ch; continue; }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') { segments.push({ text: current, pipe: false }); current = ''; i++; continue; }
    if (ch === ';' || ch === '\n') { segments.push({ text: current, pipe: false }); current = ''; continue; }
    if (ch === '|') { segments.push({ text: current, pipe: true }); current = ''; continue; }
    current += ch;
  }
  segments.push({ text: current, pipe: false });
  return segments.map((s) => ({ ...s, text: s.text.trim() })).filter((s) => s.text);
}

function tokenize(segment) {
  const tokens = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(segment))) tokens.push(m[1] ?? m[2] ?? m[3]);
  return tokens;
}

function stripEnvAssignments(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
  return tokens.slice(i);
}

const DESTRUCTIVE_SHELL = [
  { re: /\bgit\s+reset\s+--hard\b/, reason: 'Discards uncommitted work' },
  { re: /\bgit\s+clean\s+-[a-z]*f/, reason: 'Deletes untracked files' },
  { re: /\bgit\s+checkout\s+(--\s+)?\.(\s|$)/, reason: 'Discards uncommitted work' },
  { re: /\bgit\s+restore\s+(--staged\s+)?\.(\s|$)/, reason: 'Discards uncommitted work' },
  { re: /\bgit\s+push\b[^|;&]*\s(--force\b|-f\b|--force-with-lease\b|\+)/, reason: 'Force-pushes history' },
  { re: /\bgit\s+branch\s+-D\b/, reason: 'Deletes a branch' },
  { re: /\bgit\s+(stash\s+(drop|clear)|update-ref\s+-d|filter-branch|filter-repo|reflog\s+(expire|delete))\b/, reason: 'Rewrites or drops history' },
  { re: /\bgit\s+branch\b[^|;&]*\s(-f|--force)(\s|$)/, reason: 'Moves a branch, which can orphan commits' },
  { re: /(^|\s)sudo\s/, reason: 'Runs as administrator' },
  { re: /\b(mkfs|diskutil\s+erase|format\s+[a-z]:)/i, reason: 'Erases a disk' },
  { re: /\bdd\s+[^|;&]*of=/, reason: 'Writes raw disk data' },
  { re: /\b(curl|wget|iwr|Invoke-WebRequest)\b[^|;&]*\|\s*(sudo\s+)?(sh|bash|zsh|iex|python|node)\b/, reason: 'Pipes a download into a shell' },
  { re: /\bchmod\s+(-R\s+)?[0-7]*777\b/, reason: 'Opens file permissions to everyone' },
  { re: /\b(chmod|chown)\s+-R\b/, reason: 'Changes permissions recursively' },
  { re: /:\(\)\s*\{/, reason: 'Fork bomb' },
  { re: /\bRemove-Item\b[^|;&]*-Recurse/i, reason: 'Deletes recursively' },
  { re: /(^|\s)(HOME|USERPROFILE)=/, reason: 'Shadows the home directory' },
];

/** Commands whose whole purpose is to print a stored token or password. */
const CREDENTIAL_SHELL = [
  /\bgh\s+auth\s+token\b/,
  /\bgh\s+auth\s+status\b[^|;&]*\s(--show-token|-t)\b/,
  /\bglab\s+auth\s+status\b[^|;&]*\s(--show-token|-t)\b/,
  /\bgh\s+config\s+get\b[^|;&]*\boauth_token\b/,
  /\bglab\s+config\s+get\b[^|;&]*\btoken\b/,
  /\bgit\s+credential(-manager(-core)?)?\s+(fill|get)\b/,
  /\bsecurity\s+find-(generic|internet)-password\b[^|;&]*\s-[a-z]*w/,
  /\b(op\s+read|op\s+item\s+get\b[^|;&]*--reveal)/,
  /\baws\s+configure\s+get\s+\S*secret/i,
];

const NETWORK_SHELL = [
  { re: /\bgit\s+push\b/, reason: 'Pushes to a remote' },
  { re: /\b(npm|pnpm|yarn)\s+publish\b/, reason: 'Publishes a package' },
  { re: /\bgh\s+(pr\s+(create|merge|close|comment|edit|review)|issue\s+(create|close|comment|edit)|release\s+create|repo\s+(create|delete)|api\s+-X\s*(POST|PUT|PATCH|DELETE))/i, reason: 'Writes to GitHub' },
  { re: /\bcurl\b[^|;&]*(\s-X\s*(POST|PUT|PATCH|DELETE)|\s(-d|--data|--data-binary|-F|--form|-T|--upload-file)\s)/, reason: 'Sends data to a server' },
  { re: /\b(scp|rsync|sftp)\b[^|;&]*:/, reason: 'Copies files to another machine' },
];

/** Commands that fetch a URL named on their command line. */
const URL_FETCH_COMMANDS = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'http', 'https', 'xh', 'httpie', 'aria2c']);
/** The port Minnow's desktop listener prefers, when the caller does not say which ports are Minnow's. */
const DEFAULT_MINNOW_PORTS = [9473];

/**
 * A fetch of Minnow's own server from the shell (`curl http://127.0.0.1:9473/…`)
 * reaches the app the agent runs in, so it is never a plain read.
 * @param {string[]} tokens
 * @param {number[]} ownPorts
 */
function fetchesOwnServer(tokens, ownPorts) {
  for (const raw of tokens.slice(1)) {
    const token = raw.replace(/^[('"]+|[)'";,]+$/g, '').replace(/^--?[\w-]+=/, '');
    const candidate = /^[a-z][\w+.-]*:\/\//i.test(token) ? token
      : /^(localhost|127(?:\.\d+){3}|\[::1\])(:\d+)?(\/|$)/i.test(token) ? `http://${token}` : '';
    if (!candidate) continue;
    let url;
    try { url = new URL(candidate); } catch { continue; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'ws:' && url.protocol !== 'wss:') continue;
    if (categorizeUrl(`http://${url.host}/`)?.category !== 'loopback') continue;
    const port = Number(url.port) || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80);
    if (ownPorts.includes(port)) return true;
  }
  return false;
}

export const SHARED_FOLDER_REASON = 'Changes a folder other chats share';

function rmTargetsAreScoped(tokens, { roots, cwd, homeDir }) {
  const targets = tokens.slice(1).filter((t) => !t.startsWith('-'));
  if (!targets.length) return false;
  return targets.every((t) => {
    if (/[$*?`]/.test(t) || t === '.' || t === '..' || t === '/' || t === '~') return false;
    const resolved = resolveActionPath(t, cwd, homeDir);
    // Inside one workspace folder, and never a workspace folder itself.
    return roots.some((r) => isUnder(resolved, r)) && !roots.some((r) => isUnder(r, resolved));
  });
}

/**
 * Classify one shell command line.
 *
 * `workspaceRoots` are all the folders the workspace covers (`workspaceRoot` is
 * the single-folder form). `cwd` is where relative paths start: the command's
 * own cwd when it has one, else the first root. `sharedRoots` are folders a
 * worktree chat shares with the live copy, where changes are worth a question.
 * @returns {{ readOnly: boolean, risk: 'low'|'elevated'|'high', reasons: string[], external: boolean, prefix: string }}
 */
export function classifyShellCommand(command, { workspaceRoot = '', workspaceRoots, sharedRoots = [], cwd = '', homeDir = '', minnowHome = '', envDirs = {}, ownPorts, _depth = 0 } = {}) {
  const minnowPorts = Array.isArray(ownPorts) && ownPorts.length ? ownPorts.map(Number).filter(Number.isInteger) : DEFAULT_MINNOW_PORTS;
  const text = String(command ?? '').trim();
  const roots = (workspaceRoots?.length ? workspaceRoots : [workspaceRoot]).map(normSlashes).filter(Boolean);
  homeDir = homeDir ? normSlashes(homeDir) : '';
  minnowHome = minnowHome ? normSlashes(minnowHome) : '';
  let start = cwd ? resolveActionPath(cwd, roots[0], homeDir) : roots[0] ?? '';
  const inRoots = (p) => roots.some((r) => isUnder(p, r));
  // Set once a `cd` leaves the project: relative paths after it are outside too.
  let escaped = false;
  const sharedAt = (p) => sharedRoots.some((r) => isUnder(p, r));
  const reasons = [];
  let risk = 'low';
  let readOnly = Boolean(text);
  let external = false;
  let floor = false;
  const bump = (to, reason) => {
    const order = ['low', 'elevated', 'high'];
    if (order.indexOf(to) > order.indexOf(risk)) risk = to;
    if (reason && !reasons.includes(reason)) reasons.push(reason);
  };
  const hitFloor = () => {
    floor = true;
    readOnly = false;
    bump('high', "Agents can't read or change Minnow's encryption key or secret stores");
  };

  for (const rule of DESTRUCTIVE_SHELL) if (rule.re.test(text)) { bump('high', rule.reason); readOnly = false; }
  // Output lands in the chat and goes to the model provider, so a command that
  // prints a saved credential always asks; chat grants never cover high risk.
  for (const re of CREDENTIAL_SHELL) if (re.test(text)) { bump('high', 'Prints a saved credential'); readOnly = false; }
  for (const rule of NETWORK_SHELL) if (rule.re.test(text)) { bump('elevated', rule.reason); readOnly = false; external = true; }

  let prefix = '';
  for (const segment of splitShellSegments(text)) {
    if (/(^|[^0-9<&])>>?\s*(?!\/dev\/null|&)/.test(segment.text.replace(/"[^"]*"|'[^']*'/g, ''))) readOnly = false;
    const all = tokenize(segment.text);
    const leading = stripEnvAssignments(all);
    const unwrapped = unwrapCommand(leading);
    const tokens = unwrapped.tokens;
    const assignments = [...all.slice(0, all.length - leading.length), ...unwrapped.assignments];
    if (!tokens.length) continue;
    const bin = tokens[0].replace(/^.*[\\/]/, '');
    if (!prefix) {
      // "Allow for this chat" covers the command's verb: `gh pr view` must not
      // also approve `gh pr merge`, nor `npm run lint` every other script.
      const words = bin === 'gh' || bin === 'glab' || (/^(npm|pnpm|yarn|bun)$/.test(bin) && tokens[1] === 'run') ? 3 : 2;
      const parts = [bin];
      for (const token of tokens.slice(1, words)) {
        if (token.startsWith('-')) break;
        parts.push(token);
      }
      prefix = parts.join(' ');
    }

    // Path arguments first: the floor holds for every command, read-only or not.
    for (const raw of tokens) {
      const t = raw.replace(/^[(]+/, '').replace(/[),;]+$/, '');
      const value = /^--?[\w-]+=(.+)$/.exec(t)?.[1] ?? (t.startsWith('-') ? '' : t);
      if (!value || /^[a-z][\w+.-]*:\/\//i.test(value)) continue;
      const expanded = expandShellHome(value, homeDir, minnowHome, envDirs);
      const candidate = expanded ?? value;
      const resolved = resolveActionPath(candidate, start, homeDir);
      if (isFloorPath(resolved, homeDir, minnowHome) || isFloorAncestor(resolved, homeDir, minnowHome) ||
        globMayHitFloor(resolved, homeDir, minnowHome)) hitFloor();
    }

    if (/^(?:cd|chdir|pushd|Set-Location|sl)$/i.test(bin) && tokens[1] && !tokens[1].startsWith('-')) {
      const target = tokens[1];
      if (isUnknownVariablePath(target) && !expandShellHome(target, homeDir, minnowHome, envDirs)) {
        escaped = true;
        external = true;
        continue;
      }
      start = resolveActionPath(expandShellHome(target, homeDir, minnowHome, envDirs) ?? target, start, homeDir);
      if (roots.length && !inRoots(start)) {
        escaped = true;
        external = true;
        if (isSecretPath(start)) bump('high', 'Touches credentials or secrets');
      }
      continue;
    }

    const inner = _depth < 4 ? innerShellScript(bin, tokens) : null;
    if (inner?.encoded) {
      readOnly = false;
      bump('elevated', 'Runs an encoded PowerShell command');
      continue;
    }
    if (inner) {
      const nested = classifyShellCommand(inner.script, {
        workspaceRoots: roots, sharedRoots, cwd: start, homeDir, minnowHome, envDirs, ownPorts, _depth: _depth + 1,
      });
      if (!nested.readOnly) readOnly = false;
      if (nested.external) external = true;
      if (nested.floor) floor = true;
      for (const r of nested.reasons) bump(nested.risk, r);
      if (nested.risk !== 'low' && !nested.reasons.length) bump(nested.risk, '');
      continue;
    }

    if (bin === 'rm' || bin === 'rmdir' || bin === 'del' || bin === 'rd' || bin === 'unlink') {
      readOnly = false;
      const recursive = tokens.some((t) => /^-[a-zA-Z]*[rR]/.test(t) || t === '--recursive');
      if (unwrapped.viaXargs || !rmTargetsAreScoped(tokens, { roots, cwd: start, homeDir })) bump('high', recursive ? 'Deletes recursively outside a specific project path' : 'Deletes files outside a specific project path');
      else bump('low', '');
      continue;
    }

    let segmentReadOnly = READ_ONLY_COMMANDS.has(bin) || isVersionProbe(tokens);
    if (bin === 'git') {
      const git = parseGitInvocation(tokens);
      const { sub } = git;
      segmentReadOnly = !gitOverridesConfig(git.globals) && !git.args.some((a) => gitArgRunsOrWrites(sub, a)) && (
        isGitVersionProbe(tokens.slice(1)) || isReadOnlyGitSubcommand(sub, git.args));
    } else if (bin === 'find') {
      segmentReadOnly = !tokens.some((t) => /^-(delete|exec|execdir|ok|fprint|fls)/.test(t));
    } else if (bin === 'sed') {
      segmentReadOnly = !tokens.some((t) => /^-[a-zA-Z]*i/.test(t) || t === '--in-place');
    } else if (bin === 'sort' || bin === 'tree') {
      segmentReadOnly = !tokens.some((t, i) => i > 0 && (/^-[A-Za-z]*o/.test(t) || /^--output(?:=|$)/.test(t)));
    } else if (bin === 'yq') {
      segmentReadOnly = !tokens.some((t) => /^-[A-Za-z]*i/.test(t) || /^--inplace(?:=|$)/.test(t));
    } else if (bin === 'date') {
      segmentReadOnly = !tokens.some((t) => /^-[A-Za-z]*s/.test(t) || /^--set(?:=|$)/.test(t));
    } else if (bin === 'hostname') {
      segmentReadOnly = !tokens.slice(1).some((t) => !t.startsWith('-'));
    } else if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn') {
      segmentReadOnly = ['ls', 'list', 'view', 'outdated', 'why', 'info', '--version', '-v'].includes(tokens[1] ?? '');
    } else if (/^(gh|glab)(\.exe)?$/i.test(bin)) {
      const forge = classifyForgeCommand(tokens);
      segmentReadOnly = forge.readOnly;
      if (forge.writes) {
        external = true;
        bump('elevated', /^glab/i.test(bin) ? 'Writes to GitLab' : 'Writes to GitHub');
      }
    }
    if (URL_FETCH_COMMANDS.has(bin.replace(/\.exe$/i, '').toLowerCase()) && fetchesOwnServer(tokens, minnowPorts)) {
      segmentReadOnly = false;
      bump('elevated', "Calls Minnow's own server");
    }
    // `PAGER=…`, `GIT_EXTERNAL_DIFF=…`, `LESSOPEN=…` can make a reader run a program.
    if (segmentReadOnly && assignments.some((a) => !isSafeEnvAssignment(a))) segmentReadOnly = false;
    if (!segmentReadOnly) readOnly = false;

    const textTokens = textTokenIndexes(bin, tokens);
    for (let index = 1; index < tokens.length; index += 1) {
      if (textTokens.has(index)) continue;
      const stripped = tokens[index].replace(/^[(]+/, '').replace(/[),;]+$/, '');
      const t = /^--?[\w-]+=(.+)$/.exec(stripped)?.[1] ?? (stripped.startsWith('-') ? '' : stripped);
      if (!t || /^[a-z][\w+.-]*:\/\//i.test(t) || t.startsWith('http')) continue;
      const expanded = expandShellHome(t, homeDir, minnowHome, envDirs);
      const candidate = expanded ?? t;
      if (!expanded && isUnknownVariablePath(candidate)) {
        external = true;
        if (!segmentReadOnly) bump('elevated', 'Works outside this project');
        continue;
      }
      if (/^\/dev\/(null|stdout|stderr|tty)$/.test(candidate) || /^\/tmp(\/|$)/.test(candidate)) continue;
      const resolved = resolveActionPath(candidate, start, homeDir);
      // Any argument can name a file, so secrets are checked wherever it resolves,
      // inside the project (`cat .env`) or after a `cd` (`cd ~/.ssh && cat id_rsa`).
      if (isSecretPath(resolved)) bump('high', 'Touches credentials or secrets');
      const pathLike = expanded || escaped || isAbsolutePath(candidate) || /(^|[\\/])\.\.([\\/]|$)/.test(candidate);
      if (!pathLike) continue;
      if (inRoots(resolved)) {
        if (!segmentReadOnly && sharedAt(resolved)) bump('elevated', SHARED_FOLDER_REASON);
        continue;
      }
      external = true;
      if (!segmentReadOnly) bump('elevated', 'Works outside this project');
    }
  }

  if (escaped && !readOnly) bump('elevated', 'Runs outside this project');
  if (!readOnly && sharedAt(start)) bump('elevated', SHARED_FOLDER_REASON);

  return { readOnly, risk, reasons, external, floor, prefix: prefix || text.split(/\s+/)[0] || '' };
}

// ── Classification ───────────────────────────────────────────────────────────

function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function originOf(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : '';
  } catch {
    return '';
  }
}

function hostOf(origin) {
  try { return new URL(origin).host; } catch { return origin; }
}

function shortArgs(args) {
  try {
    const text = JSON.stringify(args ?? {});
    return text.length > 160 ? `${text.slice(0, 157)}…` : text;
  } catch {
    return '';
  }
}

function plural(n, one, many) {
  return n === 1 ? one : many;
}

function displayPath(resolved, workspaceRoot, folders = []) {
  const root = normSlashes(workspaceRoot || '');
  if (root && isUnder(resolved, root)) return resolved.slice(root.length + 1) || '.';
  const folder = folders.find((f) => isUnder(resolved, f.path));
  if (!folder) return resolved;
  const rel = resolved.slice(folder.path.length + 1);
  return rel ? `${folder.name || folder.id} › ${rel}` : folder.name || folder.id;
}

/**
 * Classify any tool call.
 *
 * @param {string} name tool function name (built-in, `mcp__server__tool`, or `plugin__id__tool`)
 * @param {Record<string, unknown>} args
 * @param {{
 *   workspaceRoots?: string[],
 *   workspaceFolders?: Array<{ id: string, path: string, name?: string, shared?: boolean }>,
 *   homeDir?: string,
 *   minnowHome?: string,
 *   toolHint?: 'read'|'write'|'destructive'|null,
 * }} [options] `workspaceRoots[0]` is where relative paths start. `workspaceFolders` are
 *   folders added to the workspace; `shared` marks one a worktree chat shares with the live copy.
 */
export function classifyToolCall(name, args = {}, options = {}) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const folders = (options.workspaceFolders ?? []).filter((f) => f?.path).map((f) => ({ ...f, path: normSlashes(f.path) }));
  const ownRoots = (options.workspaceRoots ?? []).map((r) => normSlashes(r)).filter(Boolean);
  const roots = [...ownRoots, ...folders.map((f) => f.path)];
  const workspaceRoot = ownRoots[0] ?? '';
  const sharedRoots = folders.filter((f) => f.shared).map((f) => f.path);
  const homeDir = options.homeDir ? normSlashes(options.homeDir) : '';
  const minnowHome = options.minnowHome ? normSlashes(options.minnowHome) : '';
  const envDirs = options.envDirs && typeof options.envDirs === 'object' ? options.envDirs : {};
  const ownPorts = Array.isArray(options.ownPorts) ? options.ownPorts : undefined;
  const inWorkspace = (resolved) => roots.length === 0 || roots.some((r) => isUnder(resolved, r));

  const action = {
    tool: name,
    kind: 'none',
    mutates: false,
    external: false,
    risk: 'low',
    reasons: [],
    resources: [],
    floor: false,
    title: name,
    detail: '',
    grant: null,
  };
  const bump = (to, reason) => {
    const order = ['low', 'elevated', 'high'];
    if (order.indexOf(to) > order.indexOf(action.risk)) action.risk = to;
    if (reason && !action.reasons.includes(reason)) action.reasons.push(reason);
  };

  // MCP and plugin tools: classified from annotations when the server provides them.
  const mcp = /^mcp__([^_].*?)__(.+)$/.exec(name);
  const plugin = /^plugin__(.+?)__(.+)$/.exec(name);
  if (mcp || plugin) {
    const server = (mcp ?? plugin)[1];
    const tool = (mcp ?? plugin)[2];
    action.kind = 'integration';
    action.external = true;
    action.mutates = options.toolHint !== 'read';
    action.resources = [server];
    action.title = mcp ? `Use ${server}` : `Use the ${server.replace(/_/g, '-')} plugin`;
    action.detail = `${tool.replace(/_/g, ' ')}  ${shortArgs(a)}`.trim();
    action.grant = { key: `${mcp ? 'mcp' : 'plugin'}:${server}`, label: mcp ? `${server} tools` : `the ${server.replace(/_/g, '-')} plugin` };
    if (options.toolHint === 'destructive') bump('high', 'The integration marks this tool as destructive');
    else if (options.toolHint !== 'read') bump('elevated', 'May change data in another service');
    return action;
  }

  if (NO_EFFECT_TOOLS.has(name)) {
    action.title = name.replace(/_/g, ' ');
    return action;
  }

  if (['chat_create', 'chat_send', 'chat_stop', 'chat_retry_worktree', 'chat_answer'].includes(name)) {
    action.kind = 'app';
    action.mutates = true;
    action.title = name === 'chat_create' ? 'Create a new chat' : name === 'chat_send' ? 'Send work to another chat'
      : name === 'chat_stop' ? 'Stop another chat' : name === 'chat_answer' ? 'Handle a watched question' : 'Retry assigned worktree setup';
    action.detail = shortArgs(a);
    return action;
  }

  // Automations keep running after the chat ends, so every change is high risk:
  // Manual and Auto always ask, with no chat grant to skip it; Full access allows (#1472).
  if (AUTOMATION_WRITE_TOOLS.has(name)) {
    action.kind = 'app';
    action.mutates = true;
    const label = str(a.name) || str(a.id) || 'an automation';
    action.title = name === 'automation_create' ? `Set up the automation “${label}”`
      : name === 'automation_update' ? `Change the automation ${label}`
        : name === 'automation_run' ? `Run the automation ${label} now` : `Delete the automation ${label}`;
    const when = a.trigger && typeof a.trigger === 'object'
      ? `When: ${str(a.trigger.source)} ${Array.isArray(a.trigger.actions) ? a.trigger.actions.map(str).join('/') : ''}${a.trigger.repository ? ` on ${str(a.trigger.repository)}` : ''}${a.trigger.branch ? ` (${str(a.trigger.branch)})` : ''}`
      : str(a.when) ? `When: ${str(a.when)}` : '';
    action.detail = [when, str(a.can_change) ? `Can: ${str(a.can_change)}` : '', str(a.workspace) ? `In: ${str(a.workspace)}` : '',
      a.enabled === false ? 'Saved paused' : '', str(a.instructions)].filter(Boolean).join('\n');
    bump('high', name === 'automation_delete' ? 'Deletes an automation and its history' : 'Sets up work that runs without you');
    action.grant = { key: 'app:automations', label: 'automation changes' };
    return action;
  }

  // Adding a provider or a download asks at Manual and Auto; Full access allows (#1585).
  if (Object.hasOwn(MODEL_WRITE_RISK, name)) {
    action.kind = 'app';
    action.mutates = true;
    const provider = str(a.name) || str(a.id) || str(a.preset) || 'a provider';
    const model = str(a.model) || str(a.repo) || 'a model';
    action.title = {
      provider_add: `Add the provider “${provider}”`,
      provider_update: `Change the provider ${str(a.id) || provider}`,
      provider_remove: `Remove the provider ${str(a.id) || provider}`,
      model_download: str(a.cancel) ? 'Cancel a model download' : `Download the model ${model}`,
      model_configure: `Change settings for ${model}`,
      model_start: `Start the model ${model}`,
      model_stop: `Stop the model ${model}`,
    }[name];
    // Small cards show the first line only, so the address goes first.
    action.detail = Object.entries({ ...(a.base_url ? { base_url: a.base_url } : {}), ...a }).filter(([, value]) => value != null && value !== '')
      .map(([key, value]) => `${key.replace(/_/g, ' ')}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`).join('\n');
    bump(MODEL_WRITE_RISK[name], {
      provider_add: 'Chats can be sent to this server',
      provider_update: 'Changes where chats are sent',
      provider_remove: 'Removes a provider and its saved key',
      model_download: 'Downloads model files to this computer',
      model_configure: 'Changes how a model runs',
      model_start: 'Uses this computer’s memory and graphics card',
      model_stop: 'Chats using this model stop working until it loads again',
    }[name]);
    action.grant = { key: 'app:models', label: 'model changes' };
    return action;
  }

  if (READ_PATH_TOOLS.has(name) || EDIT_PATH_TOOLS.has(name)) {
    const edit = EDIT_PATH_TOOLS.has(name);
    const raw = toolPathArgs(name, a);
    const paths = raw.length ? raw : ['.'];
    const resolved = paths.map((p) => resolveActionPath(p, workspaceRoot, homeDir, folders));
    action.kind = edit ? 'edit' : 'read';
    action.mutates = edit;
    action.resources = resolved;
    if (edit && PLAN_WRITE_TOOLS.has(name) && raw.length) {
      const planRoot = resolveActionPath('documentation/plans', workspaceRoot);
      action.planScoped = resolved.every((p) => isUnder(p, planRoot) &&
        (name === 'make_directory' || /\.md$/i.test(p)));
    }
    const outside = resolved.filter((p) => !inWorkspace(p));
    if (outside.length) {
      action.external = true;
      action.outsidePath = outside[0];
      // Auto reads anywhere on disk; edits outside the project always pause.
      if (edit) bump('elevated', 'Edits files outside this project');
      else action.reasons.push('Reads outside this project');
    }
    if (edit && resolved.some((p) => sharedRoots.some((r) => isUnder(p, r)))) bump('elevated', SHARED_FOLDER_REASON);
    if (resolved.some(isSecretPath)) bump('high', 'Touches credentials or secrets');
    if (resolved.some((p) => isFloorFile(p, homeDir, minnowHome))) {
      action.floor = true;
      bump('high', "Agents can't read or change Minnow's encryption key or secret stores");
    }
    if (name === 'delete_path') bump(outside.length ? 'high' : 'low', outside.length ? 'Deletes outside this project' : '');
    const shown = resolved.map((p) => displayPath(p, workspaceRoot, folders));
    const count = new Set(shown).size;
    if (edit) {
      action.title = name === 'delete_path' ? `Delete ${shown[0]}` :
        name === 'move_file' ? `Move ${shown[0]}` :
        name === 'make_directory' ? `Create folder ${shown[0]}` :
        count === 1 ? `Edit ${shown[0]}` : `Edit ${count} files`;
    } else {
      action.title = count === 1 ? `Read ${shown[0]}` : `Read ${count} files`;
    }
    action.detail = shown.join('\n');
    if (outside.length) {
      const dir = outside[0].replace(/\/[^/]*$/, '') || outside[0];
      action.grant = { key: `${edit ? 'edit' : 'read'}-path:${dir}`, label: `${edit ? 'edits' : 'reads'} in ${dir}` };
    } else if (edit) {
      action.grant = { key: 'edit:workspace', label: 'file edits in this project' };
    }
    return action;
  }

  if (SHELL_TOOLS.has(name)) {
    action.kind = 'shell';
    action.mutates = true;
    if (name === 'run_javascript' || name === 'run_python') {
      action.title = name === 'run_python' ? 'Run Python code' : 'Run JavaScript code';
      action.detail = str(a.code).slice(0, 2000);
      action.grant = { key: `shell:${name}`, label: name === 'run_python' ? 'Python code' : 'JavaScript code' };
      return action;
    }
    if (name === 'manage_dev_servers') {
      const op = str(a.action) || 'list';
      if (op === 'list') { action.kind = 'none'; action.mutates = false; action.title = 'List dev servers'; return action; }
      const cmd = str(a.command);
      action.title = `${op[0].toUpperCase()}${op.slice(1)} a dev server`;
      action.detail = [str(a.name) || str(a.id), cmd].filter(Boolean).join(' · ');
      if (a.network === 'lan') bump('elevated', 'Exposes a server to your network');
      if (cmd) {
        const shell = classifyShellCommand(cmd, { workspaceRoots: roots, sharedRoots, cwd: resolveActionPath(str(a.cwd), devServerRoot(a, workspaceRoot, folders), homeDir, folders), homeDir, minnowHome, envDirs, ownPorts });
        if (shell.floor) action.floor = true;
        for (const r of shell.reasons) bump(shell.risk, r);
      }
      action.grant = { key: 'shell:dev-server', label: 'dev server changes' };
      return action;
    }
    if (name === 'godot_control' || name === 'run_impeccable') {
      action.title = name === 'godot_control' ? 'Control the Godot editor' : 'Run the Impeccable detector';
      action.detail = shortArgs(a);
      action.grant = { key: `shell:${name}`, label: name === 'godot_control' ? 'Godot control' : 'Impeccable runs' };
      return action;
    }
    if (a.stop === true || (str(a.run_id) && !str(a.command))) {
      action.kind = 'none';
      action.mutates = false;
      action.title = 'Manage a running command';
      return action;
    }
    const command = str(a.command);
    const cwd = str(a.cwd);
    if (cwd) {
      const resolved = resolveActionPath(cwd, workspaceRoot, homeDir, folders);
      if (!inWorkspace(resolved)) { action.external = true; action.outsidePath = resolved; bump('elevated', 'Runs outside this project'); }
    }
    const shell = classifyShellCommand(command, { workspaceRoots: roots, sharedRoots, cwd: resolveActionPath(cwd, workspaceRoot, homeDir, folders), homeDir, minnowHome, envDirs, ownPorts });
    if (shell.floor) action.floor = true;
    if (shell.readOnly) { action.kind = 'read'; action.mutates = false; }
    if (shell.external) action.external = true;
    for (const r of shell.reasons) bump(shell.risk, r);
    if (shell.risk !== 'low' && !shell.reasons.length) bump(shell.risk, '');
    action.title = shell.readOnly ? 'Run a read-only command' : 'Run a command';
    action.detail = command;
    action.resources = [command];
    if (shell.readOnly) action.clampedShellRead = isClampedShellRead(command);
    action.grant = shell.prefix ? { key: `shell:${shell.prefix}`, label: `\`${shell.prefix}\` commands` } : null;
    return action;
  }

  if (['lead_inspect', 'lead_commit', 'lead_merge', 'lead_pr'].includes(name)) {
    action.external = name === 'lead_pr';
    action.mutates = name !== 'lead_inspect' && !(action.external && ['list', 'view'].includes(a.action));
    action.kind = action.mutates ? 'git' : 'read';
    action.title = action.external ? `GitHub: ${str(a.action)} pull request ${a.number ?? ''}`
      : name === 'lead_commit' ? 'Commit selected files' : name === 'lead_merge' ? 'Merge local branch' : 'Inspect checkout';
    action.detail = shortArgs(a);
    if (action.mutates) bump('high', 'Changes repository history or pull request state');
    if (name === 'lead_commit' && Array.isArray(a.paths)) {
      action.resources = a.paths.map(p => resolveActionPath(str(p), workspaceRoot, homeDir, folders));
      if (action.resources.some(p => !inWorkspace(p) || isSecretPath(p) || isFloorFile(p, homeDir, minnowHome))) {
        action.floor = true;
        action.reasons.unshift('Cannot commit secrets or paths outside the checkout');
      }
    }
    return action;
  }

  if (GIT_WRITE_TOOLS.has(name)) {
    action.kind = 'git';
    action.mutates = true;
    const sub = name.replace(/^git_/, '');
    if (name === 'git_branch') {
      const deleting = a.delete === true || a.force_delete === true || str(a.action) === 'delete';
      if (!deleting && !str(a.name) && !str(a.branch) && !str(a.create)) {
        action.kind = 'read'; action.mutates = false; action.title = 'List branches';
        return action;
      }
      if (deleting) bump('elevated', 'Deletes a branch');
    }
    if (name === 'git_checkout' && (a.force === true || a.discard === true)) bump('high', 'Discards uncommitted work');
    const gitTargets = [str(a.repo), str(a.path), ...(Array.isArray(a.paths) ? a.paths.map(str) : [])].filter(Boolean)
      .map((p) => resolveActionPath(p, workspaceRoot, homeDir, folders));
    if (gitTargets.some((p) => sharedRoots.some((r) => isUnder(p, r)))) bump('elevated', SHARED_FOLDER_REASON);
    action.title = name === 'git_commit' ? 'Commit changes' : name === 'git_add' ? 'Stage changes' :
      name === 'git_checkout' ? `Check out ${str(a.branch) || str(a.ref) || 'a branch'}` : 'Change branches';
    action.detail = name === 'git_commit' ? str(a.message) : shortArgs(a);
    action.grant = { key: `git:${sub}`, label: `git ${sub}` };
    return action;
  }

  if (APP_WRITE_TOOLS.has(name)) {
    action.kind = 'app';
    action.mutates = true;
    const area = name.startsWith('issue_') || name.startsWith('bug_') ? 'issues' :
      name === 'write_clipboard' ? 'clipboard' : 'brain';
    action.title = area === 'issues' ? 'Update issues' : area === 'clipboard' ? 'Copy to the clipboard' : 'Update the Brain wiki';
    action.detail = str(a.title) || str(a.path) || shortArgs(a);
    if (name === 'issue_delete' || (name === 'manage_brain' && a.confirmed === true)) bump('elevated', 'Deletes saved data');
    action.grant = { key: `app:${area}`, label: area === 'issues' ? 'issue updates' : area === 'clipboard' ? 'clipboard writes' : 'Brain wiki writes' };
    return action;
  }

  if (name === 'read_clipboard') {
    action.kind = 'read';
    action.external = true;
    action.title = 'Read the clipboard';
    action.grant = { key: 'read:clipboard', label: 'clipboard reads' };
    return action;
  }

  if (NETWORK_READ_TOOLS.has(name)) {
    action.kind = 'network';
    action.external = true;
    const url = str(a.url) || (Array.isArray(a.urls) ? str(a.urls[0]) : '');
    const origin = originOf(url);
    if (origin) {
      action.title = `Open ${hostOf(origin)}`;
      action.detail = url;
      action.resources = [origin];
      action.grant = { key: `origin:${origin}`, label: hostOf(origin) };
      if (LOCAL_FETCH_TOOLS.has(name)) {
        // `networkTargets` carries DNS answers the server looked up before this call.
        const target = categorizeUrl(url, options.networkTargets);
        if (target) {
          action.network = target;
          const elevated = NETWORK_TARGET_RISK[target.category];
          if (elevated) bump(elevated.risk, elevated.reason);
        }
      }
    } else {
      action.title = name === 'model_search' ? 'Search Hugging Face' : 'Search the web';
      action.detail = str(a.query) || str(a.repo);
      action.grant = { key: 'network:search', label: 'web searches' };
    }
    return action;
  }

  // A batch is judged by its steps: the riskiest step sets the risk, every
  // navigated origin is listed, and a grant covers it only when it covers
  // every step's kind of action.
  if (name === 'browser_batch') {
    const steps = Array.isArray(a.steps) ? a.steps.filter((step) => step && typeof step === 'object' && !Array.isArray(step)) : [];
    const parts = steps
      .filter((step) => step.action !== 'wait_for')
      .map((step) => classifyToolCall(`browser_${str(step.action) || 'click'}`, step, options));
    action.kind = 'browser';
    action.external = true;
    action.mutates = parts.some((part) => part.mutates);
    action.floor = parts.some((part) => part.floor);
    for (const part of parts) {
      bump(part.risk);
      for (const reason of part.reasons) bump(part.risk, reason);
      for (const resource of part.resources) if (!action.resources.includes(resource)) action.resources.push(resource);
    }
    action.title = `Run ${steps.length} browser ${plural(steps.length, 'step', 'steps')}`;
    action.detail = parts.map((part) => part.detail ? `${part.title}: ${part.detail}` : part.title).join('\n');
    const grants = [];
    for (const part of parts) if (part.grant && !grants.some((g) => g.key === part.grant.key)) grants.push(part.grant);
    action.grant = grants.length === 0
      ? { key: 'browser:tabs', label: 'browser tabs' }
      : grants.length === 1
        ? grants[0]
        : { key: `browser:batch:${grants.map((g) => g.key).sort().join('+')}`, label: grants.map((g) => g.label).join(', '), keys: grants.map((g) => g.key) };
    return action;
  }

  // The user's own visible browser (the preview pane). Pages an agent opened
  // there (tab ids starting "agent-") are its to use; the user's own tabs and
  // the visible tab need the user's say-so outside Full access.
  if (name === 'user_browser_open' || name === 'user_browser_read' || name === 'user_browser_act') {
    action.kind = 'browser';
    action.external = true;
    const tab = str(a.tab);
    const agentTab = tab.startsWith('agent-');
    const url = str(a.url);
    const origin = originOf(url);
    if (name === 'user_browser_open') {
      action.title = origin ? `Show ${hostOf(origin)} in your browser` : 'Show a page in your browser';
      action.detail = url;
      action.resources = origin ? [origin] : [];
      action.grant = { key: 'user-browser:open', label: 'pages shown in your browser' };
      return action;
    }
    if (name === 'user_browser_read') {
      action.title = 'Read a page in your browser';
      action.detail = tab ? `tab ${tab}` : 'the visible tab';
      if (str(a.mode) !== 'tabs' && !agentTab) bump('elevated', 'Reads a page you opened in your own browser');
      action.grant = { key: agentTab ? 'user-browser:agent-tabs' : 'user-browser:read', label: agentTab ? 'pages it opened in your browser' : 'reading your browser' };
      return action;
    }
    const what = str(a.action);
    action.mutates = what !== 'close';
    action.title = what === 'navigate' ? (origin ? `Open ${hostOf(origin)} in your browser` : 'Navigate your browser')
      : what === 'close' ? 'Close a tab it opened in your browser' : `${what ? what[0].toUpperCase() + what.slice(1) : 'Act'} in your browser`;
    action.detail = url || str(a.expression) || str(a.value) || str(a.key) || (a.uid != null ? `uid ${a.uid}` : '') || (tab ? `tab ${tab}` : 'the visible tab');
    if (origin) action.resources = [origin];
    if (!agentTab && what !== 'close') bump('elevated', 'Acts in a page you opened in your own browser');
    if (what === 'eval') bump('elevated', 'Runs code inside a web page');
    if (what === 'fill') bump('elevated', 'Enters data into a web page');
    action.grant = { key: agentTab ? 'user-browser:agent-tabs' : `user-browser:act:${what || 'act'}`, label: agentTab ? 'pages it opened in your browser' : 'acting in your browser' };
    return action;
  }

  if (name.startsWith('browser_')) {
    action.kind = 'browser';
    action.external = true;
    const url = str(a.url);
    const origin = originOf(url);
    if (name === 'browser_tabs' && !(str(a.action) === 'new' && url)) {
      action.kind = 'read';
      action.external = false;
      action.title = 'Manage its own browser tabs';
      action.detail = [str(a.action) || 'list', str(a.tab)].filter(Boolean).join(' ');
      action.grant = { key: 'browser:tabs', label: 'browser tabs' };
      return action;
    }
    if (name === 'browser_navigate' || name === 'browser_tabs') {
      action.title = origin ? `Open ${hostOf(origin)} in the browser` : 'Open a browser tab';
      action.detail = url;
      action.resources = origin ? [origin] : [];
      action.grant = origin ? { key: `origin:${origin}`, label: hostOf(origin) } : { key: 'browser:tabs', label: 'browser tabs' };
      return action;
    }
    action.mutates = true;
    if (name === 'browser_fill') {
      action.title = 'Fill in a form';
      bump('elevated', 'Enters data into a web page');
    } else if (name === 'browser_eval') {
      action.title = 'Run script in a web page';
      bump('elevated', 'Runs code inside a web page');
    } else if (name === 'browser_press') {
      action.title = 'Press a key in the browser';
    } else {
      action.title = 'Click in the browser';
    }
    action.detail = str(a.selector) || str(a.uid) || str(a.key) || str(a.expression) || shortArgs(a);
    action.grant = { key: `browser:${name}`, label: name === 'browser_click' ? 'browser clicks' : name === 'browser_fill' ? 'form fills' : name === 'browser_press' ? 'key presses' : 'page scripts' };
    return action;
  }

  if (REMOTE_WRITE_TOOLS.has(name)) {
    action.kind = 'network';
    action.external = true;
    action.mutates = true;
    action.title = name.startsWith('release') ? 'Change a release' : 'Run a GitHub Action';
    action.detail = shortArgs(a);
    bump('elevated', 'Changes something on GitHub');
    action.grant = { key: `remote:${name}`, label: name.startsWith('release') ? 'release changes' : 'GitHub Actions runs' };
    return action;
  }

  if (SETTINGS_TOOLS.has(name)) {
    action.kind = 'settings';
    action.mutates = true;
    if (name === 'plugin_manage') {
      const op = str(a.action) || 'manage';
      action.title = `${op[0].toUpperCase()}${op.slice(1)} a plugin`;
      action.detail = str(a.id) || str(a.source) || shortArgs(a);
      if (['install', 'update', 'enable', 'scaffold', 'reload'].includes(op)) bump('elevated', 'Installs or runs plugin code');
      action.grant = { key: 'settings:plugins', label: 'plugin changes' };
      return action;
    }
    if (name === 'update_settings') {
      const keys = Array.isArray(a.changes) ? a.changes.map((c) => str(c?.key)).filter(Boolean) : [];
      action.title = keys.length === 1 ? `Change ${keys[0]}` : `Change ${keys.length || 'some'} ${plural(keys.length, 'setting', 'settings')}`;
      action.detail = Array.isArray(a.changes) ? a.changes.map((c) => `${str(c?.key)} → ${JSON.stringify(c?.value)}`).join('\n') : '';
      action.resources = keys;
      if (keys.some((k) => SECURITY_SETTING_PATTERN.test(k))) bump('high', 'Changes a security setting');
      action.grant = keys.length === 1 ? { key: `setting:${keys[0]}`, label: keys[0] } : { key: 'settings:all', label: 'settings changes' };
      return action;
    }
    action.title = 'Change the appearance';
    action.detail = shortArgs(a);
    action.grant = { key: 'settings:appearance', label: 'appearance changes' };
    return action;
  }

  // Unknown built-in: treat as an unclassified effect so it is never silently allowed in Auto.
  action.kind = 'unknown';
  action.mutates = true;
  action.title = name.replace(/_/g, ' ');
  action.detail = shortArgs(a);
  bump('elevated', 'Minnow does not know what this tool changes');
  action.grant = { key: `tool:${name}`, label: name };
  return action;
}

// ── Decisions ────────────────────────────────────────────────────────────────

function grantMatches(grants, action) {
  if (!action.grant || !Array.isArray(grants) || !grants.length) return false;
  const granted = new Set(grants.map((g) => (typeof g === 'string' ? g : g?.key)));
  if (granted.has(action.grant.key)) return true;
  // A batch grant lists the grants of its steps; holding all of them covers it.
  return Array.isArray(action.grant.keys) && action.grant.keys.length > 0 && action.grant.keys.every((key) => granted.has(key));
}

/** Keys an "allow for this chat" answer records: each step's grant for a batch. */
export function grantKeysFor(action) {
  if (!action?.grant) return [];
  return Array.isArray(action.grant.keys) && action.grant.keys.length ? [...action.grant.keys] : [action.grant.key];
}

function clampDenial(clamp, action) {
  if (clamp === 'lead' && LEAD_DENIED_COMMAND_TOOLS.has(action.tool)) {
    return 'This chat is the workspace Lead: it does not run commands. Start a chat with chat_create to investigate or change this, and relay what it finds.';
  }
  if (!clamp || (!action.mutates && action.clampedShellRead !== false)) return null;
  if (clamp === 'plans' && action.planScoped) return null;
  // Plans attach to Issues: filing and updating tracker cards stays allowed.
  if (clamp === 'plans' && /^issue_/.test(action.tool) && action.tool !== 'issue_delete') {
    return null;
  }
  if (clamp === 'lead' && (action.planScoped || LEAD_TOOLS.has(action.tool))) return null;
  if (clamp === 'lead') {
    return 'This chat is the workspace Lead: it starts and coordinates other chats, and they make the changes. Use chat_create or chat_send to hand this work to a chat.';
  }
  return clamp === 'plans'
    ? 'This turn is planning only: you can read, research, and write plan documents under documentation/plans/, but not change anything else.'
    : 'This turn is read-only (/ask): answer from what you can read and do not change anything.';
}

/**
 * @param {'manual'|'auto'|'full'} level
 * @param {ReturnType<typeof classifyToolCall>} action
 * @param {{ grants?: Array<string|{key:string}>, clamp?: 'read-only'|'plans'|'lead'|null }} [context]
 * @returns {{ decision: 'allow'|'ask'|'deny', reason: string }}
 */
export function decidePermission(level, action, context = {}) {
  if (action.floor) return { decision: 'deny', reason: action.reasons[0] ?? 'Blocked' };
  const clamped = clampDenial(normalizeTurnClamp(context.clamp), action);
  if (clamped) return { decision: 'deny', reason: clamped };
  const lvl = normalizePermissionLevel(level);
  if (lvl === 'full') return { decision: 'allow', reason: 'Full access' };
  if (action.kind === 'none') return { decision: 'allow', reason: 'No side effects' };
  if (action.kind === 'read' && !action.external && action.risk === 'low') return { decision: 'allow', reason: 'Reads inside the project' };
  if (action.risk !== 'high' && grantMatches(context.grants, action)) return { decision: 'allow', reason: 'Allowed for this chat' };
  if (lvl === 'auto' && action.risk === 'low') return { decision: 'allow', reason: 'Routine action' };
  return { decision: 'ask', reason: action.reasons[0] ?? (lvl === 'manual' ? 'Manual approval' : 'Needs approval') };
}
