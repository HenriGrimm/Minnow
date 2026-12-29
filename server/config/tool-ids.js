/** Built-in tool ids (keep in sync with src/tools/definitions.ts). */

/** Project memory tools (read-only pair first). */
export const MEMORY_READ_TOOL_IDS = ['memory_search', 'memory_read'];
export const MEMORY_WRITE_TOOL_IDS = ['memory_save', 'memory_forget'];
export const MEMORY_TOOL_IDS = [...MEMORY_READ_TOOL_IDS, ...MEMORY_WRITE_TOOL_IDS];

/** Code-index tools seeded at permission `full` (MIN-B7). */
export const BRAIN_CODE_TOOL_IDS = [
  'repo_map',
  'find_symbol',
  'who_calls',
  'read_symbol',
];

/** All Brain tools that default to permission `full`. */
export const BRAIN_FULL_PERMISSION_TOOL_IDS = [
  ...MEMORY_TOOL_IDS,
  ...BRAIN_CODE_TOOL_IDS,
];

/** Destructive Brain tool — defaults to permission `ask`. */
export const BRAIN_DESTRUCTIVE_TOOL_IDS = ['manage_brain'];

/** Official read-only product documentation tools. */
export const MINNOW_DOCS_TOOL_IDS = [
  'minnow_docs_search',
  'minnow_docs_read',
  'minnow_docs_list',
];

/** Read-only second looks at screen recordings the user sent (Fluid). */
export const FLUID_TOOL_IDS = ['fluid_rewatch', 'fluid_events'];

export const MEMORY_TOOL_ID_SET = new Set(MEMORY_TOOL_IDS);
export const BRAIN_CODE_TOOL_ID_SET = new Set(BRAIN_CODE_TOOL_IDS);
export const BRAIN_FULL_PERMISSION_TOOL_ID_SET = new Set(BRAIN_FULL_PERMISSION_TOOL_IDS);
export const BRAIN_DESTRUCTIVE_TOOL_ID_SET = new Set(BRAIN_DESTRUCTIVE_TOOL_IDS);

export const ALL_TOOL_IDS = [
  'action_inspect', 'release_inspect', 'action_run', 'action_cancel', 'action_command', 'release_manage', 'release_asset',
  'automation_list', 'automation_create', 'automation_update', 'automation_run', 'automation_delete',
  'provider_list', 'model_list', 'model_search',
  'provider_add', 'provider_update', 'provider_remove', 'model_download', 'model_configure', 'model_start', 'model_stop',
  'plugin_inspect',
  'plugin_manage',
  'web_search',
  'web_map',
  'web_extract',
  'wikipedia_search',
  'fetch_web_content',
  'rag_web_content',
  'get_datetime',
  'calculate',
  'wait',
  'read_clipboard',
  'write_clipboard',
  'get_system_info',
  'ask_question',
  'list_directory',
  'read_file',
  'save_file',
  'apply_patch',
  'append_file',
  'insert_at_line',
  'replace_text_in_file',
  'grep',
  'delete_path',
  'find_files',
  'get_file_metadata',
  'present_files',
  'show_visual',
  'git_status',
  'git_diff',
  'git_add',
  'git_commit',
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
  'spawn_sub_agent',
  'agent_capabilities', 'chat_list', 'chat_create', 'chat_read', 'chat_send', 'chat_wait', 'chat_stop', 'chat_retry_worktree',
  'cancel_sub_agent',
  'list_sub_agents',
  'get_sub_agent_status',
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
  'run_impeccable',
  'load_impeccable_context',
  'load_aesthetics_reference',
  'load_skill',
  'get_lsp_diagnostics',
  'godot_inspect',
  ...MEMORY_TOOL_IDS,
  ...MINNOW_DOCS_TOOL_IDS,
  ...FLUID_TOOL_IDS,
  'manage_brain',
  'search_settings',
  'get_settings',
  'repo_map',
  'find_symbol',
  'who_calls',
  'read_symbol',
  'read_diagnostics',
];
