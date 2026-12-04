import { buildCapabilityIndex, CORE_TOOL_NAMES, createLazyToolSession, SEARCH_TOOLS_DEFINITION, SEARCH_TOOLS_NAME } from './lazy-tools.js';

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

/** Native sessions fingerprint their schemas. Discover without mutating the advertised list. */
function createCliDiscovery(catalog, searchName, callName, kind) {
  const permitted = new Map(catalog.map(tool => [tool.function.name, tool]));
  const discovery = createLazyToolSession([...permitted.values()]);
  return {
    search(raw) {
      const found = discovery.search(raw);
      if (found.startsWith('Error:')) return found.replaceAll('search_tools', searchName);
      const result = JSON.parse(found);
      return JSON.stringify(result.names ? { names: result.names, message: `Search by name to retrieve its schema, then use ${callName}.` }
        : { tools: result.loaded.map(name => permitted.get(name).function),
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
      if (!permitted.has(args.name)) return { error: `Error: this ${kind} tool is not available or permitted. Use ${searchName} to find permitted tools.` };
      return { name: args.name, arguments: args.arguments };
    },
  };
}

/** Shared by execution and the outbound context estimate. */
export function createToolExposure(catalog, { apiKind, lazyTools = false, alwaysLoaded = [] } = {}) {
  if (apiKind === 'agent-cli-v1') {
    // Keep file edits and agent lifecycle calls identifiable in native transcripts.
    const direct = new Set([...CORE_TOOL_NAMES, ...alwaysLoaded, 'git_status', 'git_diff', 'git_log', 'recall_history',
      'append_file', 'insert_at_line', 'move_file', 'copy_file', 'delete_path', 'make_directory', 'wait', 'list_sub_agents']);
    const tools = [], deferred = [], mcp = [];
    for (const tool of catalog) {
      const name = tool.function.name;
      if (name.startsWith('mcp__')) mcp.push(tool);
      else if (![SEARCH_MCP_TOOLS_NAME, CALL_MCP_TOOL_NAME, SEARCH_TOOLS_NAME, CALL_DEFERRED_TOOL_NAME].includes(name)) {
        if (lazyTools && !direct.has(name) && !name.endsWith('_sub_agent')) deferred.push(tool);
        else tools.push(tool);
      }
    }
    let cliDeferredTools = null;
    if (deferred.length) {
      const search = structuredClone(SEARCH_TOOLS_DEFINITION);
      search.function.description = 'Discover permitted Minnow tools by keyword or select:name. Use call_deferred_tool with the returned schema. list_only lists names.\n' +
        buildCapabilityIndex(deferred.map(tool => tool.function.name));
      const call = structuredClone(MCP_TOOLS[1]);
      call.function.name = CALL_DEFERRED_TOOL_NAME;
      call.function.description = 'Invoke a deferred Minnow tool by its exact name and arguments from search_tools. The original permissions apply.';
      call.function.parameters.properties.name.description = 'Exact name returned by search_tools.';
      call.function.parameters.properties.arguments.description = 'Arguments matching the discovered schema.';
      tools.push(search, call);
      cliDeferredTools = createCliDiscovery(deferred, SEARCH_TOOLS_NAME, CALL_DEFERRED_TOOL_NAME, 'deferred');
    }
    tools.push(...structuredClone(MCP_TOOLS));
    return { tools, cliDeferredTools, cliMcpTools: createCliDiscovery(mcp, SEARCH_MCP_TOOLS_NAME, CALL_MCP_TOOL_NAME, 'MCP'), lazyTools: null };
  }
  const lazy = lazyTools ? createLazyToolSession(catalog, alwaysLoaded) : null;
  return { tools: lazy?.tools ?? catalog, cliMcpTools: null, lazyTools: lazy };
}
