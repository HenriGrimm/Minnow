/**
 * Short-lived provider model catalogs for chat admission and preparation.
 *
 * Every send inspected its model against the provider's live catalog, so a
 * remote provider added a /models round trip (about half a second) before the
 * send was accepted, and preparation paid it again before the first request.
 * Only complete answers are kept, and provider writes drop the entry, so a
 * sign-in, a new key or a changed base URL is seen on the next send. A model
 * missing from a cached list is looked up fresh (inspectAgentModel), so a model
 * downloaded seconds ago is not refused.
 *
 * Kept free of static imports so providers/store.js can invalidate it without
 * an import cycle through proxy.js.
 */

export const PROVIDER_CATALOG_TTL_MS = 60_000;

/**
 * llama-server answers with whatever model it has loaded, whichever one was
 * asked for. Restarted with another model, it would answer under the old name
 * until the list expired, so its list (a local, cheap read) only covers one send.
 */
export const LLAMA_CPP_CATALOG_TTL_MS = 2_000;

function rowsOf(value) {
  return Array.isArray(value) ? value : value?.data ?? [];
}

function lifetime(entry) {
  return rowsOf(entry.value).some(row => row?.owned_by === 'llamacpp') ? LLAMA_CPP_CATALOG_TTL_MS : PROVIDER_CATALOG_TTL_MS;
}

/** @type {Map<string, { at: number, promise: Promise<unknown>, value?: unknown }>} */
const catalogs = new Map();

/** A catalog that reports an unreachable or signed-out provider is not kept. */
function complete(value) {
  if (Array.isArray(value)) return true;
  return Boolean(value) && typeof value === 'object' && !value.error && !value.unreachable && Array.isArray(value.data);
}

/**
 * @param {string} providerId
 * @param {{ refresh?: boolean, now?: number, read?: (id: string) => Promise<unknown> }} [options]
 */
export async function cachedProviderModels(providerId, options = {}) {
  const now = options.now ?? Date.now();
  const cached = catalogs.get(providerId);
  if (!options.refresh && cached && now - cached.at < lifetime(cached)) return cached.promise;
  const read = options.read ?? (async id => (await import('./proxy.js')).proxyModels(id));
  const promise = Promise.resolve().then(() => read(providerId));
  const entry = { at: now, promise };
  catalogs.set(providerId, entry);
  const drop = () => { if (catalogs.get(providerId) === entry) catalogs.delete(providerId); };
  promise.then(value => { if (complete(value)) entry.value = value; else drop(); }, drop);
  return promise;
}

/** The last complete catalog, however old, without asking the provider. */
export function peekProviderModels(providerId) {
  return rowsOf(catalogs.get(providerId)?.value);
}

/** Drop one provider's catalog (or all) after its configuration or credentials change. */
export function invalidateProviderCatalog(providerId) {
  if (providerId === undefined) catalogs.clear();
  else catalogs.delete(providerId);
}
