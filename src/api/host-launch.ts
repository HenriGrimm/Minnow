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

const LAUNCH_HASH = /^#launch=([A-Za-z0-9_-]{43})$/;

/** `#launch=<ticket>` from the launch file, removed from the address bar at once. */
function takeLaunchTicket(): string {
  const match = LAUNCH_HASH.exec(window.location.hash);
  if (!match) return '';
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  return match[1];
}

/**
 * A launch link opened in a tab that already shows the sign-in screen only
 * changes the hash, which loads nothing. Boot the page again so the ticket is
 * traded like on a first load.
 */
export function reloadOnLaunchLink(): void {
  const onHashChange = (): void => {
    if (!LAUNCH_HASH.test(window.location.hash)) return;
    window.removeEventListener('hashchange', onHashChange);
    window.location.reload();
  };
  window.addEventListener('hashchange', onHashChange);
}

/** Another computer's Minnow, shown at this computer's address for it (server/computers/proxy.js). */
export function isComputerView(): boolean {
  return /^[0-9a-f]{24}\.minnow\.localhost$/.test(window.location.hostname);
}

/** A page served by this computer's own desktop listener. */
export function isLoopbackPage(): boolean {
  if (isComputerView()) return false;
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
