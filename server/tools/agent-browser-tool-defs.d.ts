import type { TurnToolDefinition } from '../runner/run-turn';
export const AGENT_BROWSER_TOOL_DEFINITIONS: readonly TurnToolDefinition[];
export const AGENT_BROWSER_TOOL_IDS: readonly string[];
export function agentBrowserToolDefinition(name: string): TurnToolDefinition | null;
export const BATCH_DESCRIPTION: string;
export const BATCH_STEPS: Record<string, unknown>;
export const AGENT_BROWSER_TOOL_LABELS: Readonly<Record<string, readonly [string, string]>>;
