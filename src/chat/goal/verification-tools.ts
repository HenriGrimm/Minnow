/** Tools for independent verification in renderer and server goal evaluations. */
export const GOAL_EVAL_TOOL_ALLOWLIST = [
  'read_file',
  'list_directory',
  'find_files',
  'get_file_metadata',
  'execute_command',
  'git_status',
  'git_diff',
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
] as const;

export type GoalEvalToolName = (typeof GOAL_EVAL_TOOL_ALLOWLIST)[number];

const allowlistSet = new Set<string>(GOAL_EVAL_TOOL_ALLOWLIST);

/** True when the tool name is part of the goal-eval verification allowlist. */
export function isGoalEvalVerificationTool(name: string): boolean {
  return allowlistSet.has(name);
}
