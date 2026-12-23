/** The name bar above another computer's Minnow. Pure strings, so it tests without a shell. */

export const COMPUTER_BAR_HEIGHT = 36;

export type ComputerWindowState = 'connecting' | 'online' | 'offline' | 'revoked' | 'incompatible' | 'removed';

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

/** How the window is connected, in the person's words. */
export function connectionLabel(state: ComputerWindowState, route: 'anywhere' | 'lan' | null): string {
  if (state === 'online') return route === 'lan' ? 'Connected over home Wi-Fi' : 'Connected through Anywhere';
  if (state === 'offline') return 'Not reachable. Reconnecting…';
  if (state === 'revoked') return 'Disconnected by the other computer';
  if (state === 'incompatible') return 'Update Minnow on the other computer';
  if (state === 'removed') return 'Removed from your computers';
  return 'Connecting…';
}

export function computerBarHtml(name: string, platform: NodeJS.Platform): string {
  const start = platform === 'darwin' ? 82 : 14;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(name)}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
:root{color-scheme:light dark}
body{margin:0;height:${COMPUTER_BAR_HEIGHT}px;box-sizing:border-box;padding:0 150px 0 ${start}px;display:flex;align-items:center;gap:10px;
font:12.5px/1 system-ui,sans-serif;background:light-dark(#f1f1f3,#0e0e10);color:light-dark(#18181b,#ececf0);-webkit-app-region:drag;user-select:none;overflow:hidden;white-space:nowrap}
#name{font-weight:600;overflow:hidden;text-overflow:ellipsis}
#dot{flex:none;width:8px;height:8px;border-radius:50%;background:light-dark(#a1a1aa,#71717a)}
#state{opacity:.75}
body[data-state=online] #dot{background:light-dark(#15803d,#4ade80)}
body[data-state=offline] #dot,body[data-state=incompatible] #dot{background:light-dark(#b45309,#fbbf24)}
body[data-state=revoked] #dot,body[data-state=removed] #dot{background:light-dark(#b91c1c,#f87171)}
</style></head><body data-state="connecting"><span id="dot"></span><span id="name">${escapeHtml(name)}</span><span id="state" role="status">Connecting…</span></body></html>`;
}

export type ComputerBarTheme = 'light' | 'dark';

/** Light or dark, judged from the colour the page below announces. The bar keeps its own palette. */
export function barThemeFor(pageColor: string | null | undefined, fallback: ComputerBarTheme): ComputerBarTheme {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(pageColor ?? '');
  if (!hex) return fallback;
  const [red, green, blue] = hex.slice(1, 4).map(part => Number.parseInt(part, 16));
  return red * 0.299 + green * 0.587 + blue * 0.114 > 128 ? 'light' : 'dark';
}

export function computerBarThemeUpdate(theme: ComputerBarTheme): string {
  return `document.documentElement.style.colorScheme=${JSON.stringify(theme)};void 0`;
}

/** Runs in the bar page. Values travel as JSON, never as markup. */
export function computerBarUpdate(name: string, state: ComputerWindowState, route: 'anywhere' | 'lan' | null): string {
  const values = JSON.stringify([name, state, connectionLabel(state, route)]);
  return `(()=>{const [n,s,l]=${values};document.title=n;document.body.dataset.state=s;document.getElementById('name').textContent=n;document.getElementById('state').textContent=l})()`;
}

const VIEW_HOST = /^([0-9a-f]{24})\.minnow\.localhost$/;

/** Accept only a single-use link into the local view of that same computer. */
export function parseComputerViewUrl(id: unknown, raw: unknown): URL | null {
  if (typeof id !== 'string' || typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' && VIEW_HOST.exec(url.hostname)?.[1] === id && url.pathname === '/__minnow/open' ? url : null;
  } catch { return null; }
}
