import { isImpeccableDetectFindingsResult } from './impeccable-detect-result';

export function isToolResultFailure(content: unknown): boolean {
  return typeof content === 'string'
    && content.trimStart().startsWith('Error:')
    && !isImpeccableDetectFindingsResult(content);
}

const COMMAND_TOOLS = new Set(['execute_command', 'start_background_command', 'run_javascript', 'run_python']);

/** Tools whose result reports a process exit. */
export function isCommandTool(name: string): boolean {
  return COMMAND_TOOLS.has(name);
}

/**
 * A command that ran but did not succeed: an Error: result, a non-zero exit
 * ("npm test (exit 1)") or a timeout. A command the person stopped is not a
 * failure. Every CI UI colours by exit status, so Minnow does too.
 */
export function isFailedCommandResult(content: unknown): boolean {
  if (typeof content !== 'string') return false;
  if (isToolResultFailure(content)) return true;
  const head = content.trimStart().split('\n', 1)[0] ?? '';
  if (/\(stopped by user\b/.test(head)) return false;
  if (/\(timed out after [^)]*\)\s*$/.test(head)) return true;
  const exit = /\(exit (-?\d+|null)\)\s*$/.exec(head);
  return Boolean(exit && exit[1] !== '0');
}
