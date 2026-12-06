/**
 * OpenCode Zen path normalization for provider upstream URLs.
 *
 * Minnow speaks OpenAI chat/completions; Zen's gateway converts GPT models to the
 * Responses API internally. Keep the configured chat completions path — do not
 * reroute to /responses (that breaks when base URL is https://opencode.ai).
 * See https://opencode.ai/docs/zen/
 */

import { isOpenCodeProviderBaseUrl } from './models-dev-context.js';
import { providerSupportsChatTemplateKwargs } from './provider-host.js';

/**
 * Avoid stacking /v1 twice when a Zen or local OpenAI-compatible base URL includes it.
 * @param {string} baseUrl
 * @param {string} relativePath
 */
export function normalizeOpenCodeZenRelativePath(baseUrl, relativePath) {
  const base = typeof baseUrl === 'string' ? baseUrl.replace(/\/$/, '') : '';
  const path = typeof relativePath === 'string' ? relativePath : '';
  if (!base || !path) return path;
  if (base.endsWith('/v1') && path.startsWith('/v1/') &&
      (isOpenCodeProviderBaseUrl(base) || providerSupportsChatTemplateKwargs({ baseUrl: base }))) {
    return path.slice(3);
  }
  return path;
}

/**
 * Resolve upstream chat/completions URL (normalized for OpenCode Zen path quirks).
 * @param {string} baseUrl
 * @param {string} chatCompletionsPath
 */
export function resolveOpenCodeZenUpstreamUrl(baseUrl, chatCompletionsPath) {
  const base = baseUrl.replace(/\/$/, '');
  const chatPath = normalizeOpenCodeZenRelativePath(base, chatCompletionsPath);
  return `${base}${chatPath}`;
}
