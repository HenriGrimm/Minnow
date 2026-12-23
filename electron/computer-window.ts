/**
 * One window per connected computer: a bar drawn here with its name and
 * connection, and below it that computer's Minnow. The page below comes from
 * another machine, so it gets no preload and keeps its data in its own partition.
 */

import { BrowserWindow, nativeTheme, shell, WebContentsView, type BrowserWindowConstructorOptions } from 'electron';
import {
  barThemeFor, COMPUTER_BAR_HEIGHT, computerBarHtml, computerBarThemeUpdate, computerBarUpdate, parseComputerViewUrl,
  type ComputerBarTheme, type ComputerWindowState,
} from './computer-window-pages.js';
import { htmlDataUrl } from './fluid-pages.js';
import { allowedExternalUrl } from './navigation-policy.js';
import { nextShellZoomPercent, shellZoomFactorFromPercent } from './shell-zoom.js';

interface ComputerRow { id: string; name: string; state: ComputerWindowState; route: 'anywhere' | 'lan' | null }
interface ComputerList { revision: number; computers: ComputerRow[] }
interface OpenComputer { id: string; name: string; url: string; hash?: string }

const ALLOWED_PERMISSIONS = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'media', 'notifications']);
const RETRY_MS = 5_000;

const windows = new Map<string, { win: BrowserWindow; view: WebContentsView; bar: WebContentsView; name: string }>();
let following = false;

const systemTheme = (): ComputerBarTheme => nativeTheme.shouldUseDarkColors ? 'dark' : 'light';

function overlayColors(theme: ComputerBarTheme): { color: string; symbolColor: string; height: number } {
  return theme === 'dark'
    ? { color: '#0e0e10', symbolColor: '#ececf0', height: COMPUTER_BAR_HEIGHT }
    : { color: '#f1f1f3', symbolColor: '#18181b', height: COMPUTER_BAR_HEIGHT };
}

function wireShortcuts(view: WebContentsView): void {
  const contents = view.webContents;
  let zoom = 100;
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const mod = process.platform === 'darwin' ? input.meta : input.control;
    const key = input.key.toLowerCase();
    if (key === 'f5' || (mod && key === 'r')) contents.reload();
    else if (mod && (key === '=' || key === '+')) zoom = nextShellZoomPercent(zoom, 'in');
    else if (mod && key === '-') zoom = nextShellZoomPercent(zoom, 'out');
    else if (mod && key === '0') zoom = 100;
    else return;
    event.preventDefault();
    contents.setZoomFactor(shellZoomFactorFromPercent(zoom));
  });
}

function wireNavigation(view: WebContentsView, origin: string): void {
  const contents = view.webContents;
  const outside = (event: { preventDefault: () => void }, target: string): void => {
    try { if (new URL(target).origin === origin) return; } catch { /* not an address */ }
    event.preventDefault();
    const external = allowedExternalUrl(target);
    if (external) void shell.openExternal(external).catch(() => {});
  };
  contents.on('will-navigate', outside);
  contents.on('will-redirect', outside);
  contents.setWindowOpenHandler(({ url }) => {
    outside({ preventDefault: () => {} }, url);
    return { action: 'deny' };
  });
  contents.session.setPermissionRequestHandler((_contents, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
}

/** Keep every bar's name and connection current while a window is open. */
async function followConnections(readComputers: (since: number) => Promise<ComputerList>): Promise<void> {
  if (following) return;
  following = true;
  let since = 0;
  while (windows.size) {
    try {
      const list = await readComputers(since);
      since = list.revision;
      for (const [id, entry] of windows) {
        const row = list.computers.find(computer => computer.id === id);
        if (row) entry.name = row.name;
        if (!entry.win.isDestroyed()) entry.win.setTitle(entry.name);
        await entry.bar.webContents.executeJavaScript(computerBarUpdate(entry.name, row?.state ?? 'removed', row?.route ?? null)).catch(() => {});
      }
    } catch {
      since = 0;
      await new Promise(resolve => setTimeout(resolve, RETRY_MS));
    }
  }
  following = false;
}

/** Open a computer, or bring its window forward and go to what was asked for. */
export function openComputerWindow(
  request: OpenComputer,
  options: { icon: string; readComputers: (since: number) => Promise<ComputerList> },
): { ok: true } | { ok: false; error: string } {
  const url = parseComputerViewUrl(request.id, request.url);
  if (!url) return { ok: false, error: 'That computer could not be opened.' };
  const existing = windows.get(request.id);
  if (existing && !existing.win.isDestroyed()) {
    if (existing.win.isMinimized()) existing.win.restore();
    existing.win.show();
    existing.win.focus();
    const live = (() => { try { return new URL(existing.view.webContents.getURL()).origin === url.origin; } catch { return false; } })();
    // Changing only the fragment keeps the page, and anything being typed in it.
    if (!live) void existing.view.webContents.loadURL(url.href).catch(() => {});
    else if (request.hash && /^#\/computer-launch\?k=[\w-]+$/.test(request.hash)) {
      void existing.view.webContents.executeJavaScript(`location.hash=${JSON.stringify(request.hash)}`).catch(() => {});
    }
    return { ok: true };
  }

  let theme = systemTheme();
  const frame: BrowserWindowConstructorOptions = process.platform === 'darwin'
    ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 17, y: 11 } }
    : { titleBarStyle: 'hidden', titleBarOverlay: overlayColors(theme) };
  const win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 480, minHeight: 360, title: request.name, icon: options.icon,
    backgroundColor: overlayColors(theme).color, ...frame,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const bar = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const view = new WebContentsView({ webPreferences: {
    partition: `persist:computer-${request.id}`, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
  } });
  win.contentView.addChildView(view);
  win.contentView.addChildView(bar);
  const layout = (): void => {
    const { width, height } = win.getContentBounds();
    bar.setBounds({ x: 0, y: 0, width, height: COMPUTER_BAR_HEIGHT });
    view.setBounds({ x: 0, y: COMPUTER_BAR_HEIGHT, width, height: Math.max(0, height - COMPUTER_BAR_HEIGHT) });
  };
  layout();
  win.on('resize', layout);
  const recolor = (): void => {
    if (win.isDestroyed()) return;
    if (process.platform !== 'darwin') win.setTitleBarOverlay(overlayColors(theme));
    void bar.webContents.executeJavaScript(computerBarThemeUpdate(theme)).catch(() => {});
  };
  // The bar belongs to the Minnow below it, which may not follow this system's theme.
  view.webContents.on('did-change-theme-color', (_event, color) => { theme = barThemeFor(color, systemTheme()); recolor(); });
  win.on('focus', () => view.webContents.focus());
  win.on('closed', () => {
    windows.delete(request.id);
    // Views are not destroyed with their window.
    view.webContents.close();
    bar.webContents.close();
  });
  bar.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  bar.webContents.on('will-navigate', event => event.preventDefault());
  wireNavigation(view, url.origin);
  wireShortcuts(view);
  view.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason !== 'clean-exit' && !win.isDestroyed()) view.webContents.reload();
  });
  windows.set(request.id, { win, view, bar, name: request.name });
  void bar.webContents.loadURL(htmlDataUrl(computerBarHtml(request.name, process.platform)))
    .then(() => { recolor(); return followConnections(options.readComputers); }, () => {});
  void view.webContents.loadURL(url.href).catch(() => {});
  return { ok: true };
}

export function closeComputerWindow(id: unknown): void {
  const entry = typeof id === 'string' ? windows.get(id) : undefined;
  if (entry && !entry.win.isDestroyed()) entry.win.close();
}
