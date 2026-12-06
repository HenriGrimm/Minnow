export function canonicalToolName(name: string): string;
export function resolveRetiredToolCall(name: string, args: unknown): { name: string; args: unknown };
export const RETIRED_TOOL_NAMES: readonly string[];
