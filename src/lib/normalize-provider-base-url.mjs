/**
 * Normalize provider base URL: trim, drop trailing slash, preserve pathname prefix.
 * Gateway prefixes (e.g. OpenCode `/zen`, OpenRouter `/api`) live on baseUrl, not path fields.
 *
 * With `requestPaths`, a redundant trailing `/v1` is dropped too (see
 * stripRedundantV1BaseUrl).
 *
 * @param {string} raw
 * @param {ReadonlyArray<string | null | undefined>} [requestPaths]
 * @returns {string}
 */
export function normalizeProviderBaseUrl(raw, requestPaths) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('baseUrl is required');
  }
  const trimmed = raw.trim().replace(/\/+$/, '');
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error('Invalid baseUrl');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('baseUrl must use http or https');
  }
  const pathname = u.pathname.replace(/\/+$/, '');
  const normalized = !pathname || pathname === '/' ? u.origin : `${u.origin}${pathname}`;
  return requestPaths ? stripRedundantV1BaseUrl(normalized, requestPaths) : normalized;
}

/**
 * True when every request path a provider appends starts with `/v1/` (the
 * OpenAI and Anthropic defaults). Empty paths are ignored; with none set the
 * answer is false, so nothing is stripped on a guess.
 *
 * @param {ReadonlyArray<string | null | undefined>} requestPaths
 * @returns {boolean}
 */
export function requestPathsStartWithV1(requestPaths) {
  const paths = (Array.isArray(requestPaths) ? requestPaths : [])
    .filter((path) => typeof path === 'string' && path.trim())
    .map((path) => path.trim());
  return paths.length > 0 && paths.every((path) => path.startsWith('/v1/'));
}

/**
 * Drop a trailing `/v1` from a base URL whose request paths already start with
 * `/v1/`. LM Studio, Ollama, vLLM and most SDK docs show `http://host:port/v1`
 * as the base URL, but Minnow appends `/v1/...` itself, so keeping it requests
 * `/v1/v1/chat/completions` and 404s. Base URLs for other paths (LM Studio's
 * `/api/v0/...`, custom gateway paths) and anything unparseable come back
 * unchanged.
 *
 * @param {string} baseUrl
 * @param {ReadonlyArray<string | null | undefined>} requestPaths
 * @returns {string}
 */
export function stripRedundantV1BaseUrl(baseUrl, requestPaths) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim() || !requestPathsStartWithV1(requestPaths)) {
    return baseUrl;
  }
  let u;
  try {
    u = new URL(baseUrl.trim());
  } catch {
    return baseUrl;
  }
  const pathname = u.pathname.replace(/\/+$/, '');
  if (!pathname.endsWith('/v1')) return baseUrl;
  const prefix = pathname.slice(0, -'/v1'.length);
  return prefix ? `${u.origin}${prefix}` : u.origin;
}

/**
 * True when an upstream URL repeats the `/v1` segment — the signature of a
 * base URL that ends in `/v1` on a provider whose paths add it again.
 *
 * @param {string} url
 * @returns {boolean}
 */
export function hasDoubledV1Segment(url) {
  return typeof url === 'string' && /\/v1\/v1(?:\/|$|\?)/.test(url);
}
