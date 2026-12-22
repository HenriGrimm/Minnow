const PROPS_TIMEOUT_MS = 5_000;

/** Effort levels Minnow's composer can display, keyed by llama-server's names. */
const REASONING_EFFORT_LEVELS = new Map([
  ['minimal', 'minimal'],
  ['low', 'low'],
  ['medium', 'medium'],
  ['high', 'high'],
  ['xhigh', 'xhigh'],
  ['extra_high', 'xhigh'],
  ['extra high', 'xhigh'],
  ['max', 'max'],
]);
const COMPOSER_LEVEL_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * llama-server `/props` reports the chat template's selectable reasoning
 * effort levels (`chat_template_caps.reasoning_effort_levels`); `/v1/models`
 * never includes them. Build the catalog-shaped `reasoning` block Minnow's
 * model picker and composer read.
 *
 * `off` is always offered: llama-server accepts `enable_thinking: false` /
 * `reasoning_effort: "none"`, and a zero reasoning budget closes templates that
 * ignore `enable_thinking`.
 *
 * @param {unknown} json
 * @returns {{ allowed_options: string[], default: string } | undefined}
 */
export function reasoningFromLlamaProps(json) {
  if (!json || typeof json !== 'object') return undefined;
  const caps = /** @type {Record<string, unknown>} */ (json).chat_template_caps;
  if (!caps || typeof caps !== 'object') return undefined;
  const rawLevels = /** @type {Record<string, unknown>} */ (caps).reasoning_effort_levels;
  if (!Array.isArray(rawLevels)) return undefined;

  const levels = new Set();
  for (const value of rawLevels) {
    if (typeof value !== 'string') continue;
    const normalized = REASONING_EFFORT_LEVELS.get(value.trim().toLowerCase());
    if (normalized) levels.add(normalized);
  }
  const ordered = COMPOSER_LEVEL_ORDER.filter((level) => levels.has(level));
  if (ordered.length === 0) return undefined;

  const fallback = ordered.includes('high')
    ? 'high'
    : ordered.includes('medium')
      ? 'medium'
      : ordered[ordered.length - 1];
  return {
    allowed_options: ['off', ...ordered],
    default: fallback,
  };
}

/**
 * @param {unknown} json
 * @returns {boolean | undefined}
 */
export function visionFromLlamaProps(json) {
  if (!json || typeof json !== 'object') return undefined;
  const modalities = /** @type {Record<string, unknown>} */ (json).modalities;
  if (!modalities || typeof modalities !== 'object') return undefined;
  const vision = /** @type {Record<string, unknown>} */ (modalities).vision;
  return typeof vision === 'boolean' ? vision : undefined;
}

/**
 * @param {unknown} value
 * @returns {number | undefined}
 */
function positiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined;
}

/**
 * @param {unknown} json
 * @returns {number | undefined}
 */
export function contextLengthFromLlamaProps(json) {
  if (!json || typeof json !== 'object') return undefined;
  const root = /** @type {Record<string, unknown>} */ (json);

  const defaults = root.default_generation_settings;
  if (defaults && typeof defaults === 'object') {
    const perSlot = positiveInt(/** @type {Record<string, unknown>} */ (defaults).n_ctx);
    if (perSlot !== undefined) return perSlot;
  }

  const total = positiveInt(root.n_ctx);
  if (total === undefined) return undefined;
  const slots = positiveInt(root.total_slots) ?? 1;
  return Math.floor(total / slots) || undefined;
}

/**
 * @param {string} baseUrl
 * @param {Record<string, string>} headers
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<unknown>}
 */
async function fetchLlamaProps(baseUrl, headers, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROPS_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${baseUrl}/props`, {
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {string} baseUrl
 * @param {Record<string, string>} headers
 * @param {{ data: Array<{ id: string, catalogVision?: boolean, [key: string]: unknown }> }} normalized
 * @param {{ fetchImpl?: typeof fetch }} [options]
 */
export async function enrichLlamaCppModelsFromProps(
  baseUrl,
  headers,
  normalized,
  options = {},
) {
  if (!normalized?.data?.length) return normalized;

  const props = await fetchLlamaProps(baseUrl, headers, options.fetchImpl ?? fetch);
  if (props === null) return normalized;

  const vision = visionFromLlamaProps(props);
  const contextLength = contextLengthFromLlamaProps(props);
  const reasoning = reasoningFromLlamaProps(props);
  if (vision === undefined && contextLength === undefined && reasoning === undefined) {
    return normalized;
  }

  return {
    data: normalized.data.map((row) => {
      const next = { ...row };
      if (vision !== undefined && next.catalogVision === undefined) {
        next.catalogVision = vision;
      }
      if (contextLength !== undefined) {
        next.loaded_context_length = contextLength;
      }
      const existingReasoning =
        next.reasoning && typeof next.reasoning === 'object' ? next.reasoning : null;
      if (
        reasoning !== undefined &&
        !(Array.isArray(existingReasoning?.allowed_options) && existingReasoning.allowed_options.length > 0)
      ) {
        next.reasoning = {
          allowed_options: [...reasoning.allowed_options],
          default: reasoning.default,
        };
      }
      return next;
    }),
  };
}
