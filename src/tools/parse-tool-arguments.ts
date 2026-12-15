/**
 * The runner's parser, shared so the renderer and the tool batch can never
 * disagree on which arguments reach a tool.
 */
export {
  parseToolArguments,
  TOOL_ARGUMENTS_EMPTY,
  TOOL_ARGUMENTS_INVALID_JSON,
  TOOL_ARGUMENTS_LENGTH_HINT,
  TOOL_ARGUMENTS_NOT_OBJECT,
} from '../../server/runner/tool-arguments.js';
export type { ParseToolArgumentsOptions, ParseToolArgumentsResult } from '../../server/runner/tool-arguments.js';
