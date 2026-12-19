import { openAcpAgent } from './acp-agent.js';
import { isAgentCliSignedOutMessage } from './errors.js';

const CURSOR_SIGNED_OUT_MESSAGE = 'Cursor Agent is not signed in: authentication required. Sign in from Models → Subscriptions, then retry.';
import { cursorVariantParts } from '../../../src/models/cursor-variants.mjs';

const EFFORT_OPTION_IDS = new Set(['reasoning', 'effort', 'reasoning_effort', 'thought_level']);
const acpEffort = value => value === 'extra-high' ? 'xhigh' : value === 'none' ? 'off' : value;

/**
 * Cursor's parameterized picker reports the base model and its parameters
 * separately, while `--model` takes the CLI's combined slug
 * (`gpt-5.3-codex-high-fast` → `gpt-5.3-codex` + reasoning=high, fast=true).
 */
export function cursorAcpModelMatches(selected, result) {
  if (!selected) return true;
  const current = String(result?.models?.currentModelId ?? '').replace(/\[.*\]$/, '');
  if (selected === 'auto') return current === 'default';
  const parts = cursorVariantParts(selected);
  if (!parts || (current !== parts.baseId && `cursor-${current}` !== parts.baseId)) return false;
  const options = Array.isArray(result?.configOptions) ? result.configOptions : [];
  const value = id => options.find(option => option.id === id)?.currentValue;
  const effort = options.find(option => EFFORT_OPTION_IDS.has(option.id))?.currentValue;
  if (parts.effort && acpEffort(effort) !== parts.effort) return false;
  if (value('fast') != null && value('fast') !== String(parts.fast)) return false;
  if (parts.thinking && value('thinking') != null && value('thinking') !== 'true') return false;
  return true;
}

/** ACP extensions never gain a second execution/approval path around Minnow. */
export function cursorPermissionAllowed(params, names) {
  const call = params?.toolCall;
  const raw = call?.rawInput;
  // Cursor reports MCP calls as `${providerIdentifier}: ${toolName}`.
  if (raw?.providerIdentifier != null || raw?.serverName != null || raw?.toolName != null) {
    return (raw.providerIdentifier === 'minnow' || raw.serverName === 'minnow')
      && (raw.providerIdentifier == null || raw.providerIdentifier === 'minnow')
      && (raw.serverName == null || raw.serverName === 'minnow') && names.has(raw.toolName);
  }
  return [...names].some(name => [`mcp__minnow__${name}`, `minnow:${name}`, `minnow: ${name}`].includes(call?.title));
}

/** Cursor announces an MCP call before its arguments arrive, then names it in an update. */
export function cursorUnnamedMcpCall(update) {
  return update?.title === 'MCP: tool' && !update.rawInput?.toolName && !update.rawInput?.providerIdentifier && !update.rawInput?.serverName;
}

const CURSOR_PROFILE = Object.freeze({
  name: 'Cursor',
  // The variants picker collapses each model to one default variant and
  // reports e.g. reasoning=medium for `--model gpt-5.3-codex-low`; the
  // parameterized picker reports what `--model` actually selected.
  clientCapabilitiesMeta: { parameterizedModelPicker: true },
  async authenticate(rpc, { signal }) {
    await rpc.request('authenticate', { methodId: 'cursor_login' }, { signal }).catch(error => {
      // A refused login is not an ACP contract problem: replay would be refused too.
      throw Object.assign(isAgentCliSignedOutMessage(error.rpcMessage) ? new Error(CURSOR_SIGNED_OUT_MESSAGE) : error,
        { acpAuthenticateFailed: true });
    });
  },
  permissionAllowed: cursorPermissionAllowed,
  unnamedMcpCall: cursorUnnamedMcpCall,
  async prepareSession(_rpc, { result, invocation }) {
    if (!cursorAcpModelMatches(invocation.selectedModel, result)) {
      throw new Error('Cursor ACP did not confirm the selected model.');
    }
  },
});

export function openCursorAcp(invocation, options = {}) {
  return openAcpAgent(invocation, CURSOR_PROFILE, options);
}
