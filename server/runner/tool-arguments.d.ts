/**
 * Tool-call argument parsing shared by the runner's tool batch and the renderer.
 * Arguments that are present but not a JSON object never reach a tool.
 */
export declare const TOOL_ARGUMENTS_INVALID_JSON: 'Tool arguments were not valid JSON.';
export declare const TOOL_ARGUMENTS_EMPTY: string;
export declare const TOOL_ARGUMENTS_NOT_OBJECT: string;
/** Appended to an argument error when the reply stopped at the output token limit. */
export declare const TOOL_ARGUMENTS_LENGTH_HINT: string;

export interface ParseToolArgumentsOptions {
  /** Blank arguments are an error too (structured-output decoding was on). */
  constrained?: boolean;
}

export interface ParseToolArgumentsResult {
  args: Record<string, unknown>;
  parseError?: string;
}

/**
 * Blank or `null` arguments mean `{}` (an error when constrained). Anything
 * else must decode to a JSON object, once more if it was double-encoded;
 * otherwise `parseError` says why and whether the call looks cut off.
 */
export declare function parseToolArguments(
  raw: string,
  options?: ParseToolArgumentsOptions,
): ParseToolArgumentsResult;
