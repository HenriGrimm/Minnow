/**
 * A local dev server that is not running leaves an iframe blank or showing
 * the browser's own error page. Check first, so the preview can say
 * "Can't reach localhost:4317" and offer to start the server.
 */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** `localhost:4317` for an http(s) URL on this computer, else null. */
export function loopbackAddress(value?: string): { label: string; port: number } | null {
  if (!value) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!LOOPBACK.has(url.hostname.toLowerCase())) return null;
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  return { label: `${url.hostname}:${port}`, port };
}

/** False only when the server says nothing answers; true when it does or when it cannot tell. */
export async function localPreviewReachable(url: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (!loopbackAddress(url)) return true;
  try {
    const response = await fetchImpl(`/api/preview/reachable?url=${encodeURIComponent(url)}`, { cache: 'no-store' });
    if (!response.ok) return true;
    const body = await response.json() as { reachable?: boolean };
    return body.reachable !== false;
  } catch {
    return true;
  }
}
