import { openAcpAgent } from './acp-agent.js';
import { isAgentCliSignedOutMessage } from './errors.js';

export const ANTIGRAVITY_SIGNED_OUT_MESSAGE = 'Antigravity is not signed in: authentication required. Sign in from Models → Subscriptions, then retry.';

/** `agy models` slugs carry their effort (`gemini-4-neon-high`); ACP selects it as `thought_level`. */
const EFFORT_SUFFIX = /-(none|low|medium|high|xhigh|max)$/i;
const EFFORT_NAMES = Object.freeze({
  none: ['none', 'off'], low: ['low'], medium: ['medium'], high: ['high'],
  xhigh: ['xhigh', 'extra', 'extra-high', 'extra_high', 'extra high'], max: ['max', 'maximum'],
});
const SERVER_KEYS = ['serverName', 'server', 'mcpServer', 'mcpServerName', 'providerIdentifier'];
const TOOL_KEYS = ['toolName', 'tool', 'mcpToolName'];
// Antigravity names MCP tools `mcp_<server>_<tool>` internally; accept the
// common ACP renderings of a server-qualified name, never a bare tool name.
const QUALIFIED_TITLE = /^(?:mcp_minnow_|mcp__minnow__|minnow__|minnow\s*[:/›>]\s*|mcp:\s*minnow\s*[:/›>]\s*)([A-Za-z0-9_.-]+)$/i;

function identityFields(source) {
  if (!source || typeof source !== 'object') return {};
  const server = SERVER_KEYS.map(key => source[key]).find(value => typeof value === 'string');
  const tool = TOOL_KEYS.map(key => source[key]).find(value => typeof value === 'string');
  return { server, tool };
}

/** True only when the call names the minnow MCP server and an exposed tool. */
export function antigravityPermissionAllowed(params, names) {
  const call = params?.toolCall;
  const sources = [call?.rawInput, call?._meta, call?._meta?.antigravity].map(identityFields);
  const named = sources.filter(row => row.server != null || row.tool != null);
  if (named.length) {
    // Every identity the call carries must agree: a second server name wins nothing.
    return named.every(row => (row.server == null || row.server === 'minnow') && (row.tool == null || names.has(row.tool)))
      && named.some(row => row.server === 'minnow') && named.some(row => row.tool != null);
  }
  const title = typeof call?.title === 'string' ? call.title.trim() : '';
  const match = QUALIFIED_TITLE.exec(title);
  return Boolean(match && names.has(match[1]));
}

/** A first `tool_call` row with no title and no input names its tool in a later update. */
export function antigravityUnnamedMcpCall(update) {
  return update?.sessionUpdate === 'tool_call' && !update.title
    && (update.rawInput == null || (typeof update.rawInput === 'object' && Object.keys(update.rawInput).length === 0));
}

function selectOptions(option) {
  const rows = [];
  for (const entry of Array.isArray(option?.options) ? option.options : []) {
    if (Array.isArray(entry?.options)) rows.push(...entry.options); else rows.push(entry);
  }
  return rows.filter(row => row && typeof row.value === 'string');
}

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();

/** Which model value (and effort) Antigravity's session options offer for a Minnow slug. */
export function antigravityModelChoice(selected, result) {
  if (!selected || selected === 'auto') return null;
  const configOptions = Array.isArray(result?.configOptions) ? result.configOptions : [];
  const modelOption = configOptions.find(option => option?.id === 'model');
  const fromConfig = selectOptions(modelOption).map(row => ({ value: row.value, name: row.name }));
  const fromModels = (Array.isArray(result?.models?.availableModels) ? result.models.availableModels : [])
    .filter(row => typeof row?.modelId === 'string').map(row => ({ value: row.modelId, name: row.name }));
  const available = fromConfig.length ? fromConfig : fromModels;
  const via = fromConfig.length ? 'config' : 'models';
  const find = id => available.find(row => row.value === id) ?? available.find(row => same(row.value, id) || same(row.name, id));
  const exact = find(selected);
  if (exact) return { via, value: exact.value, effort: null };
  const effort = EFFORT_SUFFIX.exec(selected)?.[1]?.toLowerCase();
  const base = effort ? find(selected.replace(EFFORT_SUFFIX, '')) : null;
  if (base) return { via, value: base.value, effort };
  return { via, value: null, effort: null };
}

function currentModel(result) {
  const option = (Array.isArray(result?.configOptions) ? result.configOptions : []).find(row => row?.id === 'model');
  return option?.currentValue ?? result?.models?.currentModelId;
}

/** Pick the `thought_level` value Antigravity lists for an effort. */
export function antigravityEffortValue(effort, result) {
  const option = (Array.isArray(result?.configOptions) ? result.configOptions : []).find(row => row?.id === 'thought_level');
  const names = EFFORT_NAMES[effort] ?? [effort];
  return selectOptions(option).find(row => names.some(name => same(row.value, name) || same(row.name, name)))?.value ?? null;
}

const ANTIGRAVITY_PROFILE = Object.freeze({
  name: 'Antigravity',
  permissionAllowed: antigravityPermissionAllowed,
  unnamedMcpCall: antigravityUnnamedMcpCall,
  mapError(error) {
    // Without a cached login every session request fails with -32000 "Authentication required".
    if (isAgentCliSignedOutMessage(error?.rpcMessage) || isAgentCliSignedOutMessage(error?.message)) {
      return Object.assign(new Error(ANTIGRAVITY_SIGNED_OUT_MESSAGE), { acpAuthenticateFailed: true });
    }
    return undefined;
  },
  async prepareSession(rpc, { sessionId, result, invocation, signal }) {
    let state = result ?? {};
    const set = async (configId, value) => {
      const next = await rpc.request('session/set_config_option', { sessionId, configId, value }, { signal });
      if (Array.isArray(next?.configOptions)) state = { ...state, configOptions: next.configOptions };
    };
    // Native edits and commands must keep asking, so Minnow can refuse them.
    const modes = state.modes;
    if (Array.isArray(modes?.availableModes) && modes.currentModeId !== 'default'
      && modes.availableModes.some(mode => mode?.id === 'default')) {
      await rpc.request('session/set_mode', { sessionId, modeId: 'default' }, { signal });
    }
    const selected = invocation.selectedModel;
    const choice = antigravityModelChoice(selected, state);
    if (!choice) return;
    if (!choice.value) throw new Error(`Antigravity does not offer the model "${selected}" for this account. Refresh the model list in Models → Subscriptions.`);
    if (currentModel(state) !== choice.value) {
      if (choice.via === 'config') await set('model', choice.value);
      else {
        await rpc.request('session/set_model', { sessionId, modelId: choice.value }, { signal });
        state = { ...state, models: { ...state.models, currentModelId: choice.value } };
      }
    }
    if (choice.effort) {
      const value = antigravityEffortValue(choice.effort, state);
      if (!value) throw new Error(`Antigravity does not offer ${choice.effort} effort for "${selected}".`);
      await set('thought_level', value);
    }
    const confirmed = currentModel(state);
    if (confirmed != null && confirmed !== choice.value) throw new Error('Antigravity ACP did not confirm the selected model.');
  },
});

export function openAntigravityAcp(invocation, options = {}) {
  return openAcpAgent(invocation, ANTIGRAVITY_PROFILE, options);
}
