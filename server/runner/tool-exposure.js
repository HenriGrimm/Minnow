import { buildCapabilityIndex, CORE_TOOL_NAMES, createLazyToolSession, SEARCH_TOOLS_DEFINITION, SEARCH_TOOLS_NAME } from './lazy-tools.js';
import { canonicalToolName } from '../tools/tool-aliases.js';

export const SEARCH_MCP_TOOLS_NAME = 'search_mcp_tools';
export const CALL_MCP_TOOL_NAME = 'call_mcp_tool';
export const CALL_DEFERRED_TOOL_NAME = 'call_deferred_tool';

const MCP_TOOLS = [{ type: 'function', function: {
  name: SEARCH_MCP_TOOLS_NAME,
  description: 'Discover permitted MCP integration tools by capability or exact namespaced name, before using call_mcp_tool. Returns the matching tools\' complete parameter schemas. Use list_only: true to list permitted names without schemas. MCP tools are invoked through call_mcp_tool, never as direct function calls.',
  parameters: { type: 'object', properties: {
    query: { type: 'string', description: 'Capability or exact mcp__server__tool name. Required unless list_only is true.' },
    list_only: { type: 'boolean', description: 'List names without loading parameter schemas.' },
    limit: { type: 'integer', minimum: 1, maximum: 5, description: 'Maximum matches; defaults to 3.' },
  } },
} }, { type: 'function', function: {
  name: CALL_MCP_TOOL_NAME,
  description: 'Invoke a permitted MCP tool discovered with search_mcp_tools. Supply its exact namespaced name and an arguments object matching its discovered parameter schema. Tools discovered in earlier turns remain usable when still permitted. Minnow applies the original tool\'s execution and permission checks.',
  parameters: { type: 'object', properties: {
    name: { type: 'string', description: 'Exact mcp__server__tool name returned by search_mcp_tools.' },
    arguments: { type: 'object', additionalProperties: true, description: 'Arguments matching that MCP tool\'s parameter schema.' },
  }, required: ['name', 'arguments'] },
} }];

/**
 * Discovery that never mutates the advertised list: a fixed list keeps the
 * provider prompt cache (and native session fingerprints) valid for the whole
 * chat. `callable` may be wider than the searchable set: core tools can also be
 * invoked through the call facade.
 */
function createDiscovery(catalog, searchName, callName, kind, callable = catalog) {
  const searchable = new Map(catalog.map(tool => [tool.function.name, tool]));
  const permitted = new Map(callable.map(tool => [tool.function.name, tool]));
  const discovery = createLazyToolSession([...searchable.values()]);
  return {
    has: name => permitted.has(canonicalToolName(name)),
    search(raw) {
      const found = discovery.search(raw);
      if (found.startsWith('Error:')) return found.replaceAll('search_tools', searchName);
      const result = JSON.parse(found);
      return JSON.stringify(result.names ? { names: result.names, message: `Search by name to retrieve its schema, then use ${callName}.` }
        : { tools: result.loaded.map(name => searchable.get(name).function),
          message: result.loaded.length ? `Use ${callName} with the exact name and arguments matching its schema.` : `No permitted ${kind} tools matched.` });
    },
    resolveCall(raw) {
      let args = raw;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { return { error: `Error: ${callName} requires valid JSON arguments.` }; }
      }
      if (!args || typeof args !== 'object' || Array.isArray(args) || typeof args.name !== 'string'
        || !args.arguments || typeof args.arguments !== 'object' || Array.isArray(args.arguments)) {
        return { error: `Error: provide an exact ${kind} tool name and an arguments object.` };
      }
      if (!permitted.has(canonicalToolName(args.name))) return { error: `Error: this ${kind} tool is not available or permitted. Use ${searchName} to find permitted tools.` };
      return { name: args.name, arguments: args.arguments };
    },
  };
}

// Agent CLIs keep file edits and agent lifecycle calls identifiable in native transcripts.
const CLI_DIRECT_TOOL_NAMES = ['git_status', 'git_diff', 'recall_history',
  'append_file', 'insert_at_line', 'delete_path', 'wait', 'list_sub_agents'];
const FACADE_NAMES = new Set([SEARCH_MCP_TOOLS_NAME, CALL_MCP_TOOL_NAME, SEARCH_TOOLS_NAME, CALL_DEFERRED_TOOL_NAME]);

/**
 * The tool list a provider sees; shared by execution and the outbound context
 * estimate. With lazy tools on, every provider gets one fixed list: the core
 * tools, `search_tools` (which returns schemas in its result) and
 * `call_deferred_tool`. Nothing is appended mid-chat, so the cached prompt
 * stays valid and constrained decoding keeps one grammar.
 *
 * `deferredTools` answers search_tools and resolves call_deferred_tool. An
 * OpenAI-style provider may also call a permitted deferred tool by its own
 * name; the runner executes it. Agent CLIs route MCP through their own
 * search/call pair, because native sessions fingerprint the advertised schemas.
 */
export function createToolExposure(catalog, { apiKind, lazyTools = false, alwaysLoaded = [] } = {}) {
  const cli = apiKind === 'agent-cli-v1';
  if (!cli && !lazyTools) return { tools: catalog, deferredTools: null, cliMcpTools: null };
  const direct = new Set([...CORE_TOOL_NAMES, ...alwaysLoaded, ...(cli ? CLI_DIRECT_TOOL_NAMES : [])]);
  const tools = [], deferred = [], mcp = [], callable = [];
  for (const tool of catalog) {
    const name = tool.function.name;
    if (FACADE_NAMES.has(name)) continue;
    if (cli && name.startsWith('mcp__')) { mcp.push(tool); continue; }
    callable.push(tool);
    if (lazyTools && !direct.has(name) && !(cli && name.endsWith('_sub_agent'))) deferred.push(tool);
    else tools.push(tool);
  }
  let deferredTools = null;
  if (deferred.length) {
    const search = structuredClone(SEARCH_TOOLS_DEFINITION);
    search.function.description = 'Discover permitted Minnow tools by keyword or select:name. The result holds their schemas; then use call_deferred_tool with the exact name and arguments. list_only lists names.\n' +
      buildCapabilityIndex(deferred.map(tool => tool.function.name));
    const call = structuredClone(MCP_TOOLS[1]);
    call.function.name = CALL_DEFERRED_TOOL_NAME;
    call.function.description = 'Invoke a deferred Minnow tool by its exact name and arguments from search_tools. The original permissions apply. Tools found in earlier turns stay usable.';
    call.function.parameters.properties.name.description = 'Exact name returned by search_tools.';
    call.function.parameters.properties.arguments.description = 'Arguments matching the discovered schema.';
    tools.push(search, call);
    deferredTools = createDiscovery(deferred, SEARCH_TOOLS_NAME, CALL_DEFERRED_TOOL_NAME, 'deferred', cli ? deferred : callable);
  }
  if (cli) tools.push(...structuredClone(MCP_TOOLS));
  const cliMcpTools = cli ? createDiscovery(mcp, SEARCH_MCP_TOOLS_NAME, CALL_MCP_TOOL_NAME, 'MCP') : null;
  return { tools, deferredTools, cliMcpTools };
}
