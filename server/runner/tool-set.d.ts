export const RENDERER_ONLY_TOOL_IDS: readonly string[];
export const AGENT_BROWSER_TOOL_IDS: readonly string[];
export const DEFAULT_HEADLESS_TOOL_IDS: readonly string[];
export function isRendererOnlyTool(name: string): boolean;
export function rendererOnlyToolsIn(ids: Iterable<string>): string[];
