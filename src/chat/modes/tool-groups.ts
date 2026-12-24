import { ACTION_READ_TOOLS, ACTION_WRITE_TOOLS } from '../../../server/tools/action-catalog.js';
import { AUTOMATION_READ_TOOLS, AUTOMATION_WRITE_TOOLS } from '../../../server/tools/automation-catalog.js';
import { MODEL_READ_TOOLS, MODEL_WRITE_TOOLS } from '../../../server/tools/model-tool-catalog.js';
import type { ModeId, ModeToolPolicy } from './types';

// ── IDs ──────────────────────────────────────────────────────────────────────

/** Named tool groups keyed for mode matrix expansion. */
export const TOOL_GROUP_IDS = {
  'util-basic': [
    'get_datetime',
    'calculate',
    'get_system_info',
    'read_clipboard',
    'write_clipboard',
  ],
  wait: ['wait'],
  web: ['web_search', 'web_map', 'web_extract', 'wikipedia_search', 'fetch_web_content', 'rag_web_content'],
  'files-read': [
    'load_skill',
    'plugin_inspect',
    'list_directory',
    'read_file',
    'read_document',
    'find_files',
    'get_file_metadata',
    'present_files',
    'show_visual',
    'grep',
  ],
  'files-write': [
    'plugin_manage',
    'save_file',
    'apply_patch',
    'append_file',
    'insert_at_line',
    'replace_text_in_file',
    'delete_path',
    'create_pdf',
    'create_spreadsheet',
    'create_word_document',
  ],
  'git-read': ['git_status', 'git_diff', ...ACTION_READ_TOOLS],
  'git-write': ['git_add', 'git_commit', ...ACTION_WRITE_TOOLS],
  'code-exec': [
    'execute_command',
    'read_command_log',
    'list_running_commands',
    'stop_command',
    'start_background_command',
    'stop_background_command',
    'manage_dev_servers',
    'godot_control',
    'run_javascript',
    'run_python',
  ],
  'code-intel': ['repo_map', 'find_symbol', 'who_calls', 'read_symbol'],
  lsp: ['get_lsp_diagnostics', 'godot_inspect'],
  'sub-agents': [
    'agent_capabilities', 'chat_list', 'chat_read', 'chat_send', 'chat_wait', 'chat_stop', 'chat_retry_worktree',
    'spawn_sub_agent',
    'cancel_sub_agent',
    'list_sub_agents',
    'get_sub_agent_status',
  ],
  issues: [
    'issue_add',
    'issue_update',
    'issue_link',
    'issue_get_state',
    'issue_delete',
    'issue_search',
    'issue_comment',
    'issue_assign',
    'issue_unlink',
    'issue_move',
  ],
  automations: [...AUTOMATION_READ_TOOLS, ...AUTOMATION_WRITE_TOOLS],
  models: [...MODEL_READ_TOOLS, ...MODEL_WRITE_TOOLS],
  'mode-mgmt': [
    'set_chat_mode',
    'create_chat_with_mode',
    'launch_minnow_app',
    'propose_mode_switch',
  ],
  ask: ['ask_question'],
  browser: [
    'browser_navigate',
    'browser_snapshot',
    'browser_click',
    'browser_fill',
    'browser_press',
    'browser_eval',
    'browser_screenshot',
    'browser_batch',
    'browser_tabs',
    'browser_close',
    'user_browser_open',
    'user_browser_read',
    'user_browser_act',
  ],
  'brain-core': ['memory_search', 'memory_read', 'memory_save', 'memory_forget'],
  'brain-admin': ['manage_brain'],
  'minnow-docs': ['minnow_docs_search', 'minnow_docs_read', 'minnow_docs_list'],
  fluid: ['fluid_rewatch', 'fluid_events'],
  settings: ['search_settings', 'get_settings'],
  diagnostics: ['read_diagnostics'],
  impeccable: ['load_impeccable_context', 'load_aesthetics_reference', 'run_impeccable'],
  todo: ['todo_write'],
} as const;

export type ToolGroupId = keyof typeof TOOL_GROUP_IDS;

/** All group ids (stable order for tests). */
export const TOOL_GROUP_ID_LIST: ToolGroupId[] = Object.keys(
  TOOL_GROUP_IDS,
) as ToolGroupId[];

/**
 * Plan mode: files-write limited to planner doc writes (see context-reduction
 * matrix footnote 1). The edit tools are included so an existing plan can be
 * amended in place instead of rewritten whole — `plan-write-guard` still scopes
 * every one of them to `documentation/plans/**.md`.
 */
export const PLAN_FILES_WRITE_ALLOW = [
  'save_file',
  'append_file',
  'insert_at_line',
  'replace_text_in_file',
] as const;

/** Modes that still have a registry entry (persisted `desktop` / `email` remap to general). */
export type RegisteredModeId = Exclude<ModeId, 'desktop' | 'email'>;

// ── Matrix ───────────────────────────────────────────────────────────────────

export const MODE_ALLOWED_GROUPS: Record<RegisteredModeId, readonly ToolGroupId[]> = {
  general: [
    'util-basic',
    'wait',
    'web',
    'files-read',
    'files-write',
    'git-read',
    'git-write',
    'code-exec',
    'code-intel',
    'lsp',
    'sub-agents',
    'issues',
    'automations',
    'models',
    'mode-mgmt',
    'ask',
    'browser',
    'brain-core',
    'brain-admin',
    'fluid',
    'minnow-docs',
    'settings',
    'impeccable',
  ],
  build: [
    'util-basic',
    'wait',
    'web',
    'files-read',
    'files-write',
    'git-read',
    'git-write',
    'code-exec',
    'code-intel',
    'lsp',
    'sub-agents',
    'issues',
    'automations',
    'models',
    'mode-mgmt',
    'ask',
    'browser',
    'brain-core',
    'brain-admin',
    'fluid',
    'impeccable',
    'todo',
  ],
  plan: [
    'util-basic',
    'wait',
    'web',
    'files-read',
    'git-read',
    'code-exec',
    'code-intel',
    'lsp',
    'sub-agents',
    'issues',
    'automations',
    'models',
    'mode-mgmt',
    'ask',
    'browser',
    'brain-core',
    'brain-admin',
    'fluid',
    'impeccable',
  ],
  'super-plan': [
    'util-basic',
    'wait',
    'web',
    'files-read',
    'git-read',
    'code-intel',
    'lsp',
    'sub-agents',
    'issues',
    'automations',
    'models',
    'mode-mgmt',
    'ask',
    'browser',
    'brain-core',
    'brain-admin',
    'fluid',
    'impeccable',
  ],
  orchestrate: [
    'util-basic',
    'wait',
    'files-read',
    'git-read',
    'code-intel',
    'sub-agents',
    'mode-mgmt',
    'ask',
    'brain-core',
    'brain-admin',
  ],
  debug: [
    'util-basic',
    'wait',
    'web',
    'files-read',
    'files-write',
    'git-read',
    'git-write',
    'code-exec',
    'code-intel',
    'lsp',
    'sub-agents',
    'issues',
    'automations',
    'models',
    'mode-mgmt',
    'ask',
    'browser',
    'brain-core',
    'brain-admin',
    'fluid',
    'impeccable',
    'todo',
    'diagnostics',
  ],
  /** First-run wizard tour guide — safe demo set: no shell, no writes. */
  onboarding: [
    'util-basic',
    'wait',
    'web',
    'files-read',
    'brain-core',
    'brain-admin',
    'minnow-docs',
    'ask',
  ],
};

/** Per-mode explicit deny overrides applied after group expansion. */
export const MODE_TOOL_DENY_OVERRIDES: Partial<Record<ModeId, readonly string[]>> = {
  plan: ['delete_path'],
  'super-plan': ['delete_path'],
  orchestrate: ['spawn_sub_agent', 'cancel_sub_agent', 'agent_capabilities', 'chat_list', 'chat_read', 'chat_send', 'chat_wait', 'chat_stop'],
};

/** Per-mode explicit allow overrides applied after group expansion. */
export const MODE_TOOL_ALLOW_OVERRIDES: Partial<Record<ModeId, readonly string[]>> = {
  plan: [...PLAN_FILES_WRITE_ALLOW],
  'super-plan': [...PLAN_FILES_WRITE_ALLOW],
};

// ── Expand ───────────────────────────────────────────────────────────────────

/** Flatten group ids to a deduplicated tool id list. */
export function expandToolGroups(groups: readonly ToolGroupId[]): string[] {
  const ids = new Set<string>();
  for (const groupId of groups) {
    for (const toolId of TOOL_GROUP_IDS[groupId]) {
      ids.add(toolId);
    }
  }
  return [...ids];
}

/** Build a deny-by-default policy from allowed groups plus optional overrides. */
export function allowGroupsToolPolicy(
  modeId: ModeId,
  groups: readonly ToolGroupId[],
): ModeToolPolicy {
  const allowed = new Set(expandToolGroups(groups));
  for (const id of MODE_TOOL_ALLOW_OVERRIDES[modeId] ?? []) {
    allowed.add(id);
  }
  for (const id of MODE_TOOL_DENY_OVERRIDES[modeId] ?? []) {
    allowed.delete(id);
  }
  const tools: Record<string, 'allow'> = {};
  for (const id of allowed) {
    tools[id] = 'allow';
  }
  return { default: 'deny', tools };
}

export type BoardMemberRole = 'build' | 'test' | 'fix';

// ── Board ────────────────────────────────────────────────────────────────────

/**
 * Legacy board-role rows. The live board tool set is
 * `server/runner/tool-set.js` — `DEFAULT_HEADLESS_TOOL_IDS` — which is narrower;
 * these rows survive only for the leftover matrix tests.
 */
export const BOARD_ROLE_ALLOWED_GROUPS: Record<BoardMemberRole, readonly ToolGroupId[]> = {
  build: [
    'util-basic',
    'wait',
    'web',
    'files-read',
    'files-write',
    'git-read',
    'git-write',
    'code-exec',
    'code-intel',
    'lsp',
    'browser',
    'brain-core',
    'todo',
  ],
  test: [
    'util-basic',
    'web',
    'files-read',
    'git-read',
    'code-exec',
    'code-intel',
    'lsp',
    'brain-core',
    'todo',
  ],
  fix: [
    'util-basic',
    'web',
    'files-read',
    'files-write',
    'git-read',
    'git-write',
    'code-exec',
    'code-intel',
    'lsp',
    'brain-core',
    'todo',
  ],
};

/** Expand a leftover board role matrix row to the allowed tool id set. */
export function expandBoardRoleAllowedTools(role: BoardMemberRole): Set<string> {
  return new Set(expandToolGroups(BOARD_ROLE_ALLOWED_GROUPS[role]));
}

/** Inverse map: tool id → groups that contain it (for matrix tests). */
export function buildToolIdToGroupsMap(): Map<string, ToolGroupId[]> {
  const map = new Map<string, ToolGroupId[]>();
  for (const groupId of TOOL_GROUP_ID_LIST) {
    for (const toolId of TOOL_GROUP_IDS[groupId]) {
      const existing = map.get(toolId) ?? [];
      existing.push(groupId);
      map.set(toolId, existing);
    }
  }
  return map;
}
