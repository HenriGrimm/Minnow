/**
 * Tools retired from the model-facing catalog whose old names still run.
 *
 * Models copy tool names from earlier turns, so a chat that used
 * `read_file_range` keeps calling it after the merge. Each alias maps the old
 * call onto the tool that replaced it before permission checks and execution,
 * so the decision and the result are exactly those of the replacement.
 *
 * The server keeps the old handlers for the app's own internal calls (file
 * viewer, issue snippets); this only affects what a model may call.
 */

const positive = value => Number.isInteger(Number(value)) && Number(value) >= 1 ? Number(value) : undefined;
const withFullResult = (args, next) => (args?.full_result === true ? { ...next, full_result: true } : next);

/** @type {Record<string, { target: string, args: (args: any) => Record<string, unknown> }>} */
const RETIRED = {
  read_file_range: {
    target: 'read_file',
    args(args) {
      const start = positive(args?.start_line);
      const end = positive(args?.end_line);
      return withFullResult(args, {
        path: args?.path,
        ...(start ? { offset: start } : {}),
        ...(start && end && end >= start ? { limit: end - start + 1 } : {}),
      });
    },
  },
  search_in_file: {
    target: 'grep',
    args: args => withFullResult(args, { pattern: args?.pattern, path: args?.path, output_mode: 'content' }),
  },
};

/** The replacement's name for a retired tool, or the name unchanged. */
export function canonicalToolName(name) {
  return RETIRED[name]?.target ?? name;
}

/**
 * A retired call rewritten onto its replacement; other calls unchanged.
 * Arguments may arrive as a JSON string from a provider.
 * @param {string} name
 * @param {unknown} args
 * @returns {{ name: string, args: unknown }}
 */
export function resolveRetiredToolCall(name, args) {
  const retired = RETIRED[name];
  if (!retired) return { name, args };
  let parsed = args;
  if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { parsed = {}; } }
  return { name: retired.target, args: retired.args(parsed && typeof parsed === 'object' ? parsed : {}) };
}

export const RETIRED_TOOL_NAMES = Object.freeze(Object.keys(RETIRED));
