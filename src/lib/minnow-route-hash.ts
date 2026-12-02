/** Read a route hash without interpreting a link to another site as a Minnow route. */
export function minnowRouteHash(href: string): string | null {
  const raw = href.trim();
  if (raw.startsWith('#')) return raw;
  if (raw.startsWith('/#')) return raw.slice(1);
  if (!/^(?:https?:)?\/\//i.test(raw) || !raw.includes('#')) return null;
  try {
    const current = new URL(window.location.href);
    const url = new URL(raw, current);
    const loopback = (host: string): boolean => ['localhost', '127.0.0.1', '[::1]'].includes(host);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search) return null;
    // Copied links keep working across ports assigned by different local boots.
    if (url.origin !== current.origin && !(loopback(url.hostname) && loopback(current.hostname))) return null;
    return url.hash;
  } catch {
    return null;
  }
}
