/**
 * Tool-call argument parsing shared by the runner's tool batch and the
 * renderer (`src/tools/parse-tool-arguments.ts` re-exports this module).
 *
 * Arguments that are present but not a JSON object never reach a tool: running
 * it with `{}` used to make the agent repeat the same call until the repeat
 * guard stopped the turn. The model gets a tool error that says why instead.
 */

export const TOOL_ARGUMENTS_INVALID_JSON = 'Tool arguments were not valid JSON.';

export const TOOL_ARGUMENTS_EMPTY =
  'Tool arguments were empty. Retry the tool call with a complete JSON object for all required fields.';

export const TOOL_ARGUMENTS_NOT_OBJECT =
  'Tool arguments must be one JSON object of named fields. The tool did not run; send the call again with an object.';

/** Appended to an argument error when the reply stopped at the output token limit. */
export const TOOL_ARGUMENTS_LENGTH_HINT =
  'Your reply hit the output token limit while writing this call. Send less per call: split large content across several smaller calls.';

/**
 * True when the text opens a JSON value but never closes it: an unterminated
 * string, or more `{`/`[` than closers. That is a cut-off call, not a typo.
 * @param {string} text
 */
function looksCutOff(text) {
  const first = text[0];
  if (first !== '{' && first !== '[' && first !== '"') return false;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth <= 0) return false;
    }
  }
  return inString || depth > 0;
}

/**
 * @param {string} text
 * @returns {string}
 */
function invalidJsonError(text) {
  return looksCutOff(text)
    ? `${TOOL_ARGUMENTS_INVALID_JSON} The call looks cut off after ${text.length} characters. The tool did not run; send the call again with the complete JSON object.`
    : `${TOOL_ARGUMENTS_INVALID_JSON} The tool did not run; send the call again with a valid JSON object.`;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isArgumentObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} raw
 * @param {{ constrained?: boolean }} [options]
 * @returns {{ args: Record<string, unknown>, parseError?: string }}
 */
export function parseToolArguments(raw, options = {}) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  // No arguments (or `null`) is how models call tools that take none.
  if (!trimmed || trimmed === 'null') {
    return options.constrained ? { args: {}, parseError: TOOL_ARGUMENTS_EMPTY } : { args: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { args: {}, parseError: invalidJsonError(trimmed) };
  }
  if (isArgumentObject(parsed)) return { args: parsed };
  // Some models encode the object twice: `"{\"path\":\"a\"}"`. Unwrap once.
  if (typeof parsed === 'string') {
    try {
      const inner = JSON.parse(parsed);
      if (isArgumentObject(inner)) return { args: inner };
    } catch {
      /* A plain string is still not an argument object. */
    }
  }
  return { args: {}, parseError: TOOL_ARGUMENTS_NOT_OBJECT };
}
