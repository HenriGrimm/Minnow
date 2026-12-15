/**
 * A desktop browser tab signs in to its own host without the server serving
 * the session token to every local page load (server/runtime/host-launch.js):
 * the launch file opens `/#launch=<ticket>`, the tab trades the ticket once,
 * and keeps the token for this tab only (sessionStorage), so reloads stay
 * signed in until the server restarts.
 */

const TAB_TOKEN_KEY = 'minnow.host.sessionToken';

function readTabToken(): string {
  try { return window.sessionStorage.getItem(TAB_TOKEN_KEY) ?? ''; } catch { return ''; }
}

function writeTabToken(token: string | null): void {
  try {
    if (token) window.sessionStorage.setItem(TAB_TOKEN_KEY, token);
    else window.sessionStorage.removeItem(TAB_TOKEN_KEY);
  } catch {}
}

/** `#launch=<ticket>` from the launch file, removed from the address bar at once. */
function takeLaunchTicket(): string {
  const match = /^#launch=([A-Za-z0-9_-]{43})$/.exec(window.location.hash);
  if (!match) return '';
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  return match[1];
}

/** A page served by this computer's own desktop listener. */
export function isLoopbackPage(): boolean {
  const host = window.location.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1' || host.endsWith('.localhost');
}

/**
 * Give this tab the host token from a launch ticket or an earlier trade in the
 * same tab. Returns whether the page now holds one.
 */
export async function adoptHostLaunchSession(): Promise<boolean> {
  if (window.__MINNOW_SESSION_TOKEN__) return true;
  const ticket = takeLaunchTicket();
  if (ticket) {
    try {
      const response = await fetch('/api/auth/host-launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket }),
      });
      const body = response.ok ? await response.json() as { token?: unknown } : null;
      if (typeof body?.token === 'string' && body.token) {
        window.__MINNOW_SESSION_TOKEN__ = body.token;
        writeTabToken(body.token);
        return true;
      }
    } catch {}
  }
  const saved = readTabToken();
  if (!saved) return false;
  // A server restart makes a new token; drop a stale one instead of booting into 401s.
  try {
    const response = await fetch('/api/config/ping', { headers: { 'X-Minnow-Token': saved } });
    if (response.ok) {
      window.__MINNOW_SESSION_TOKEN__ = saved;
      return true;
    }
    if (response.status === 401) writeTabToken(null);
  } catch {}
  return false;
}
