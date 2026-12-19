import { openAcpAgent } from './acp-agent.js';
import { isAgentCliSignedOutMessage } from './errors.js';

export const ANTIGRAVITY_SIGNED_OUT_MESSAGE = 'Antigravity is not signed in: authentication required. Sign in from Models → Subscriptions, then retry.';

/** `agy models` slugs carry their effort (`gemini-4-neon-high`); ACP selects it as `thought_level`. */
const EFFORT_SUFFIX = /-(none|low|medium|high|xhigh|max)$/i;
const EFFORT_NAMES = Object.freeze({
  none: ['none', 'off'], low: ['low'], medium: ['medium'], high: ['high'],
  xhigh: ['xhigh', 'extra', 'extra-high', 'extra_high', 'extra high'], max: ['max', 'maximum'],
});
const EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
/** A tool agy registered directly: `name: "mcp_minnow_read_file"`, arguments in `rawInput`. */
const REGISTERED_TOOL = /^mcp_minnow_([A-Za-z0-9_.-]+)$/;

/**
 * True only for an exposed tool of the minnow MCP server. `name` is the tool agy
 * runs; `title` and `rawInput` can carry text the model wrote, so on their own
 * they prove nothing. agy 1.6 reports either of:
 * - `name: "mcp_minnow_<tool>"`, `title: "Run mcp_minnow_<tool>"`
 * - `name: "call_mcp_tool"`, `rawInput: { ServerName, ToolName, Arguments }`
 */
export function antigravityPermissionAllowed(params, names) {
  const call = params?.toolCall;
  if (call?.name === 'call_mcp_tool') return call.rawInput?.ServerName === 'minnow' && names.has(call.rawInput?.ToolName);
  const match = typeof call?.name === 'string' ? REGISTERED_TOOL.exec(call.name) : null;
  return Boolean(match && names.has(match[1]));
}

/** A first `tool_call` row with no title and no input names its tool in a later update. */
export function antigravityUnnamedMcpCall(update) {
  return update?.sessionUpdate === 'tool_call' && !update.title && !update.name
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

/** Pick the `thought_level` value Antigravity lists for an effort, or the nearest one (lower first). */
export function antigravityEffortValue(effort, result) {
  const option = (Array.isArray(result?.configOptions) ? result.configOptions : []).find(row => row?.id === 'thought_level');
  const valueOf = level => selectOptions(option).find(row => (EFFORT_NAMES[level] ?? [level])
    .some(name => same(row.value, name) || same(row.name, name)))?.value;
  const index = EFFORT_ORDER.indexOf(effort);
  const order = index < 0 ? [effort] : [...EFFORT_ORDER.slice(0, index + 1).reverse(), ...EFFORT_ORDER.slice(index + 1)];
  return order.map(valueOf).find(value => value != null) ?? null;
}

/**
 * `turnUsage` grows over a prompt; the growth since the last update is one model
 * request. `inputTokens` leaves out cached tokens and `outputTokens` includes thoughts.
 */
export function createAntigravityUsageReader() {
  let previous = {};
  return {
    reset() { previous = {}; },
    read(update) {
      const turn = update?._meta?.antigravity?.turnUsage;
      if (!turn || typeof turn !== 'object') return null;
      const since = key => Math.max(0, (Number(turn[key]) || 0) - (Number(previous[key]) || 0));
      const cached = since('cachedReadTokens');
      const usage = { input_tokens: since('inputTokens') + cached + since('cachedWriteTokens'), output_tokens: since('outputTokens'),
        cached_input_tokens: cached, reasoning_output_tokens: since('thoughtTokens') };
      previous = turn;
      return usage.input_tokens || usage.output_tokens ? usage : null;
    },
  };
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
    const setEffort = async effort => {
      const value = effort ? antigravityEffortValue(effort, state) : null;
      const option = state.configOptions?.find(row => row?.id === 'thought_level');
      if (value && option?.currentValue !== value) await set('thought_level', value);
    };
    if (!choice) { await setEffort(invocation.selectedEffort); return; }
    if (!choice.value) throw new Error(`Antigravity does not offer the model "${selected}" for this account. Refresh the model list in Models → Subscriptions.`);
    if (currentModel(state) !== choice.value) {
      if (choice.via === 'config') await set('model', choice.value);
      else {
        await rpc.request('session/set_model', { sessionId, modelId: choice.value }, { signal });
        state = { ...state, models: { ...state.models, currentModelId: choice.value } };
      }
    }
    await setEffort(invocation.selectedEffort || choice.effort);
    const confirmed = currentModel(state);
    if (confirmed != null && confirmed !== choice.value) throw new Error('Antigravity ACP did not confirm the selected model.');
  },
});

export function openAntigravityAcp(invocation, options = {}) {
  const usage = createAntigravityUsageReader();
  return openAcpAgent(invocation, { ...ANTIGRAVITY_PROFILE, startPrompt: usage.reset, usage: usage.read }, options);
}
