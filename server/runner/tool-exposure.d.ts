import type { TurnToolDefinition } from './run-turn';

export const SEARCH_MCP_TOOLS_NAME: 'search_mcp_tools';
export const CALL_MCP_TOOL_NAME: 'call_mcp_tool';
export const CALL_DEFERRED_TOOL_NAME: 'call_deferred_tool';
interface ToolDiscovery {
  has(name: string): boolean;
  search(raw: unknown): string;
  resolveCall(raw: unknown): { error: string } | { name: string; arguments: Record<string, unknown> };
}
export function createToolExposure(catalog: TurnToolDefinition[], options?: {
  apiKind?: string;
  lazyTools?: boolean;
  alwaysLoaded?: string[];
}): {
  tools: TurnToolDefinition[];
  deferredTools: ToolDiscovery | null;
  cliMcpTools: ToolDiscovery | null;
};
