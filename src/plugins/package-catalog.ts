/**
 * One GET /api/plugins/packages per polling cycle. The UI runtime's watcher and
 * the Settings page each poll the catalog every 3 s, on timers that are out of
 * phase. A caller joins a read in flight, or reuses one that finished less
 * than REUSE_MS ago. With a 3 s period and a 2 s window one poller always
 * lands inside the other's window, so a cycle makes one request. A caller
 * that must see the result of its own action asks for a fresh read.
 */
const TIMEOUT_MS = 10_000;
const REUSE_MS = 2_000;
let inflight: Promise<unknown> | undefined;
let recent: { at: number; read: Promise<unknown> } | undefined;

function start(): Promise<unknown> {
  const promise = (async () => {
    const response = await fetch('/api/plugins/packages', { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const message = (body as { error?: string } | null)?.error;
      throw new Error(message ?? `Plugin request failed (${response.status})`);
    }
    return body;
  })();
  const clear = () => { if (inflight === promise) inflight = undefined; };
  promise.then(() => {
    clear();
    recent = { at: Date.now(), read: promise };
  }, clear);
  return inflight = promise;
}

function reusable(): Promise<unknown> | undefined {
  if (inflight) return inflight;
  if (recent && Date.now() - recent.at < REUSE_MS) return recent.read;
  return undefined;
}

/** Test helper: forget the last read. */
export function resetPluginCatalogForTests(): void {
  inflight = undefined;
  recent = undefined;
}

/**
 * Read the catalog. Joins a read in flight or one under REUSE_MS old unless
 * `fresh` is set, which the caller needs when the answer must postdate
 * something it just did. `signal` only detaches this caller; it never cancels
 * the shared read.
 */
export function loadPluginCatalog<T = unknown>(options: { signal?: AbortSignal; fresh?: boolean } = {}): Promise<T> {
  const { signal, fresh } = options;
  const shared = ((fresh ? undefined : reusable()) ?? start()) as Promise<T>;
  if (!signal) return shared;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    shared.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
