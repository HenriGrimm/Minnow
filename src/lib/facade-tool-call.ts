/**
 * Lazy tools reach the model through facades: `call_deferred_tool` and
 * `call_mcp_tool` take `{ name, arguments }` for the real tool
 * (server/runner/tool-exposure.js). Transcripts and live events keep the facade
 * name because that is what the model called; display code unwraps it here so
 * rows, icons, batches and turn summaries describe the tool that actually ran.
 */
const FACADE_TOOL_NAMES = new Set(['call_deferred_tool', 'call_mcp_tool']);

export function isFacadeToolName(name: string): boolean {
  return FACADE_TOOL_NAMES.has(name);
}

function recordFrom(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** The inner tool's name and arguments; anything that is not a well-formed facade call passes through. */
export function unwrapFacadeToolCall<T>(name: string, args: T): { name: string; args: T | Record<string, unknown> } {
  if (!isFacadeToolName(name)) return { name, args };
  const outer = recordFrom(args);
  const inner = typeof outer?.name === 'string' ? outer.name.trim() : '';
  if (!inner) return { name, args };
  return { name: inner, args: recordFrom(outer?.arguments) ?? {} };
}
