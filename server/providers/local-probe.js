import { LOCAL_PROVIDER_TARGETS } from '../../src/lib/local-provider-targets.mjs';

const PROBE_TIMEOUT_MS = 1800;

/**
 * Ask each well-known local model server for its model list.
 * Always resolves: a server that is not running is `reachable: false`.
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<Array<{ id: string, reachable: boolean }>>}
 */
export async function probeLocalProviderTargets(fetchImpl = fetch) {
  return Promise.all(LOCAL_PROVIDER_TARGETS.map(async (target) => {
    try {
      const response = await fetchImpl(`${target.baseUrl}${target.modelsPath}`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        cache: 'no-store',
      });
      await response.body?.cancel().catch(() => {});
      return { id: target.id, reachable: response.ok };
    } catch {
      return { id: target.id, reachable: false };
    }
  }));
}
