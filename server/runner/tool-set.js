import { AGENT_BROWSER_TOOL_IDS } from '../tools/agent-browser-tool-defs.js';

export { AGENT_BROWSER_TOOL_IDS };

export const RENDERER_ONLY_TOOL_IDS = Object.freeze([
  'get_datetime',
  'calculate',
  'get_system_info',
  'read_clipboard',
  'write_clipboard',
  'ask_question',
  'wikipedia_search',
  'web_search',
  'spawn_sub_agent',
  'cancel_sub_agent',
  'list_sub_agents',
  'get_sub_agent_status',
  'launch_minnow_app',
  'todo_write',
  'get_appearance',
  'update_appearance',
  'upload_appearance_asset',
]);

const RENDERER_ONLY_SET = new Set(RENDERER_ONLY_TOOL_IDS);

/** Default server-side tool catalog. Sub-agent type allow/deny lists narrow it further. */
export const DEFAULT_HEADLESS_TOOL_IDS = Object.freeze([
  'plugin_inspect',
  'plugin_manage',
  ...AGENT_BROWSER_TOOL_IDS,
  'list_directory',
  'read_file',
  'read_file_range',
  'read_document',
  'find_files',
  'get_file_metadata',
  'present_files',
  'search_in_file',
  'grep',
  'save_file',
  'apply_patch',
  'append_file',
  'insert_at_line',
  'replace_text_in_file',
  'make_directory',
  'move_file',
  'copy_file',
  'delete_path',
  'create_pdf',
  'create_spreadsheet',
  'create_word_document',
  'git_status',
  'git_diff',
  'git_log',
  'git_branch',
  'git_add',
  'git_commit',
  'git_checkout',
  'execute_command',
  'read_command_log',
  'list_running_commands',
  'stop_command',
  'start_background_command',
  'stop_background_command',
  'manage_dev_servers',
  'run_javascript',
  'run_python',
  'repo_map',
  'find_symbol',
  'who_calls',
  'read_symbol',
  'get_lsp_diagnostics',
  'memory_search',
  'memory_read',
  'memory_save',
  'memory_forget',
  'web_search_ddg',
  'web_search_tavily',
  'web_map',
  'web_extract',
  'web_search_searxng',
  'fetch_web_content',
  'rag_web_content',
  'minnow_docs_search',
  'minnow_docs_read',
  'minnow_docs_list',
  'load_impeccable_context',
  'load_aesthetics_reference',
  'load_skill',
  'run_impeccable',
]);
/**
 * @param {string} name
 * @returns {boolean}
 */
export function isRendererOnlyTool(name) {
  return RENDERER_ONLY_SET.has(name);
}

/**
 * @param {Iterable<string>} ids
 * @returns {string[]}
 */
export function rendererOnlyToolsIn(ids) {
  const hits = [];
  for (const id of ids) {
    if (RENDERER_ONLY_SET.has(id)) hits.push(id);
  }
  return hits;
}
