/**
 * Provider id, URL, and enum validation for ~/.minnow/providers.
 */

import { DEFAULT_CLI_CONCURRENCY } from './agent-cli-defaults.js';
import { normalizeProviderBaseUrl } from '../../src/lib/normalize-provider-base-url.mjs';

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const API_KINDS = new Set(['lm-studio-v0', 'openai-v1', 'anthropic-v1', 'agent-cli-v1']);
const AGENT_CLI_KINDS = new Set(['claude', 'codex', 'cursor', 'antigravity']);
const AUTH_STYLES = new Set(['bearer', 'api-key', 'x-api-key']);
const SAFE_PROVIDER_PATH_RE = /^\/[a-zA-Z0-9._~!$&'()*+,;=:@/-]*$/;

/**
 * @param {string} id
 * @returns {string}
 */
export function validateProviderId(id) {
  if (typeof id !== 'string' || !PROVIDER_ID_RE.test(id)) {
    throw new Error('Invalid provider id');
  }
  return id;
}

/**
 * Normalize base URL: origin plus optional pathname prefix (no trailing slash).
 * Given the provider's request paths, a trailing `/v1` they already add is dropped.
 * @param {string} raw
 * @param {ReadonlyArray<string | null | undefined>} [requestPaths]
 * @returns {string}
 */
export function validateBaseUrl(raw, requestPaths) {
  return normalizeProviderBaseUrl(raw, requestPaths);
}

/**
 * @param {string} apiKind
 * @returns {'lm-studio-v0' | 'openai-v1' | 'anthropic-v1' | 'agent-cli-v1'}
 */
export function validateApiKind(apiKind) {
  if (!API_KINDS.has(apiKind)) {
    throw new Error('Invalid apiKind');
  }
  return /** @type {'lm-studio-v0' | 'openai-v1' | 'anthropic-v1' | 'agent-cli-v1'} */ (apiKind);
}

/** @param {unknown} kind */
export function validateAgentCliKind(kind) {
  if (typeof kind !== 'string' || !AGENT_CLI_KINDS.has(kind)) {
    throw new Error('Invalid agent CLI kind');
  }
  return /** @type {'claude' | 'codex' | 'cursor' | 'antigravity'} */ (kind);
}

/**
 * Agent CLI profiles intentionally expose no arbitrary argv or permission mode.
 * @param {unknown} raw
 * @param {{ partial?: boolean }} [options]
 */
export function validateAgentCliProfile(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid agentCli settings');
  }
  const input = /** @type {Record<string, unknown>} */ (raw);
  const allowed = new Set([
    'kind',
    'binPath',
    'allowUtilityRoles',
    'maxConcurrent',
    'maxBudgetUsd',
    'contextWindowTokens',
    'sessionMode',
    'interactive',
    'nativeCodingTools',
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new Error(`Unsupported agentCli setting: ${key}`);
  }
  const out = {};
  if (input.nativeCodingTools !== undefined) {
    if (typeof input.nativeCodingTools !== 'boolean') throw new Error('Invalid agentCli nativeCodingTools');
    if (input.kind !== undefined && input.kind !== 'codex') throw new Error('agentCli nativeCodingTools is Codex-only');
    out.nativeCodingTools = input.nativeCodingTools;
  }
  if (!options.partial || input.kind !== undefined) {
    out.kind = validateAgentCliKind(input.kind);
  }
  if (input.binPath !== undefined) {
    if (input.binPath === null || input.binPath === '') {
      out.binPath = undefined;
    } else if (
      typeof input.binPath === 'string' &&
      input.binPath.trim() &&
      input.binPath.length <= 2048 &&
      !/[\0\r\n]/.test(input.binPath)
    ) {
      out.binPath = input.binPath.trim();
    } else {
      throw new Error('Invalid agentCli binPath');
    }
  }
  if (input.allowUtilityRoles !== undefined) {
    if (typeof input.allowUtilityRoles !== 'boolean') {
      throw new Error('Invalid agentCli allowUtilityRoles');
    }
    out.allowUtilityRoles = input.allowUtilityRoles;
  }
  if (input.interactive !== undefined) {
    if (typeof input.interactive !== 'boolean') throw new Error('Invalid agentCli interactive');
    out.interactive = input.interactive;
  }
  if (input.maxConcurrent !== undefined) {
    if (!Number.isInteger(input.maxConcurrent) || input.maxConcurrent < 1 || input.maxConcurrent > 16) {
      throw new Error('agentCli maxConcurrent must be an integer from 1 to 16');
    }
    out.maxConcurrent = input.maxConcurrent;
  }
  if (input.maxBudgetUsd !== undefined) {
    if (input.maxBudgetUsd === null) {
      out.maxBudgetUsd = undefined;
    } else if (
      typeof input.maxBudgetUsd === 'number' &&
      Number.isFinite(input.maxBudgetUsd) &&
      input.maxBudgetUsd > 0 &&
      input.maxBudgetUsd <= 10_000
    ) {
      out.maxBudgetUsd = input.maxBudgetUsd;
    } else {
      throw new Error('Invalid agentCli maxBudgetUsd');
    }
  }
  if (input.sessionMode !== undefined && !['auto', 'replay'].includes(input.sessionMode)) {
    throw new Error('agentCli sessionMode must be auto');
  }
  if (input.contextWindowTokens !== undefined) {
    if (input.contextWindowTokens === null) out.contextWindowTokens = undefined;
    else if (Number.isInteger(input.contextWindowTokens) && input.contextWindowTokens >= 1000 && input.contextWindowTokens <= 1_000_000) {
      out.contextWindowTokens = input.contextWindowTokens;
    } else throw new Error('agentCli contextWindowTokens must be an integer from 1000 to 1000000, or null for automatic');
  }
  if (!options.partial || input.sessionMode !== undefined) out.sessionMode = 'auto';
  if (!options.partial) {
    // Helper tasks (titles, summaries) are on unless the user turned them off.
    out.allowUtilityRoles = input.allowUtilityRoles !== false;
    out.maxConcurrent = input.maxConcurrent ?? DEFAULT_CLI_CONCURRENCY;
  }
  return out;
}

/**
 * @param {string | undefined} style
 * @returns {'bearer' | 'api-key' | 'x-api-key'}
 */
export function validateAuthStyle(style) {
  if (!style) return 'bearer';
  if (!AUTH_STYLES.has(style)) {
    throw new Error('Invalid authStyle');
  }
  return /** @type {'bearer' | 'api-key' | 'x-api-key'} */ (style);
}

/**
 * @param {string} pathnameSegment
 * @returns {boolean}
 */
export function isSafeProviderPathSegment(pathnameSegment) {
  return typeof pathnameSegment === 'string' && PROVIDER_ID_RE.test(pathnameSegment);
}

/**
 * Validate an upstream API path override (must start with /).
 * @param {string | undefined} raw
 * @param {string} fallback
 * @returns {string}
 */
export function validateProviderPath(raw, fallback) {
  const path = typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
  if (!path.startsWith('/')) {
    throw new Error('Provider paths must start with /');
  }
  if (!SAFE_PROVIDER_PATH_RE.test(path)) {
    throw new Error('Invalid provider path');
  }
  return path;
}

/**
 * @param {string | undefined} raw
 * @returns {string}
 */
export function validateMessagesPath(raw) {
  return validateProviderPath(raw, '/v1/messages');
}

/**
 * @param {unknown} raw
 * @returns {Record<string, 'lm-studio-v0' | 'openai-v1' | 'anthropic-v1' | 'agent-cli-v1'> | undefined}
 */
export function validateModelApiOverrides(raw) {
  if (raw === undefined) return undefined;
  if (raw === null) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid modelApiOverrides');
  }
  /** @type {Record<string, 'lm-studio-v0' | 'openai-v1' | 'anthropic-v1' | 'agent-cli-v1'>} */
  const out = {};
  for (const [modelId, apiKind] of Object.entries(raw)) {
    if (typeof modelId !== 'string' || !modelId.trim()) continue;
    out[modelId.trim()] = validateApiKind(String(apiKind));
  }
  return out;
}

/**
 * @param {unknown} raw
 * @returns {object | null}
 */
function normalizeModelRates(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputPer1M = Number(raw.inputPer1M);
  const outputPer1M = Number(raw.outputPer1M);
  if (!Number.isFinite(inputPer1M) || !Number.isFinite(outputPer1M)) return null;
  if (inputPer1M < 0 || outputPer1M < 0) return null;
  return { inputPer1M, outputPer1M };
}

/**
 * Validate optional pricing block on provider profile.
 * @param {unknown} raw
 * @returns {object | null | undefined} normalized object, null to clear, undefined to omit
 */
export function validateProviderPricing(raw) {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid pricing');
  }
  const out = {};
  if (typeof raw.currency === 'string' && raw.currency.trim()) {
    out.currency = raw.currency.trim().toUpperCase();
  }
  const defaultRates = normalizeModelRates(raw.default);
  if (defaultRates) out.default = defaultRates;
  if (raw.models && typeof raw.models === 'object') {
    const models = {};
    for (const [key, value] of Object.entries(raw.models)) {
      if (typeof key !== 'string' || !key.trim()) continue;
      const rates = normalizeModelRates(value);
      if (rates) models[key.trim()] = rates;
    }
    if (Object.keys(models).length > 0) out.models = models;
  }
  if (!out.default && !out.models) {
    throw new Error('pricing requires default or models rates');
  }
  return out;
}
