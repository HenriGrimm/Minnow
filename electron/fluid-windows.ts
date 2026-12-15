/**
 * Fluid's own overlay windows (pill, region picker, region outline): frameless,
 * transparent, content-protected, and kept out of the source list. They load a
 * data-URL page and may never navigate anywhere else.
 */

import { BrowserWindow, type Rectangle } from 'electron';

import { htmlDataUrl } from './fluid-pages.js';

const owned = new Set<BrowserWindow>();

/** Media source ids of every live Fluid window, to hide them from the picker. */
export function fluidOwnedMediaSourceIds(): Set<string> {
  const ids = new Set<string>();
  for (const win of owned) {
    if (win.isDestroyed()) continue;
    try { ids.add(win.getMediaSourceId()); } catch { /* not realized yet */ }
  }
  return ids;
}

export interface FluidOverlayOptions {
  bounds: Rectangle;
  html: string;
  /** Takes keyboard focus (region picker) or never does (pill, outline). */
  focusable: boolean;
  /** Mouse passes through to whatever is underneath (outline). */
  clickThrough?: boolean;
  /** Called with the page URL each time its hash changes. */
  onHash?: (url: string) => void;
  title: string;
}

export function createFluidOverlayWindow(options: FluidOverlayOptions): BrowserWindow {
  const win = new BrowserWindow({
    ...options.bounds,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: options.focusable,
    enableLargerThanScreen: true,
    title: options.title,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  owned.add(win);
  win.once('closed', () => owned.delete(win));
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setContentProtection(true);
  if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (options.clickThrough) win.setIgnoreMouseEvents(true);
  win.setMenu(null);

  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event) => event.preventDefault());
  wc.on('will-redirect', (event) => event.preventDefault());
  if (options.onHash) {
    const onHash = options.onHash;
    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) onHash(url);
    });
  }
  void win.loadURL(htmlDataUrl(options.html)).catch(() => {});
  return win;
}

export function closeFluidWindow(win: BrowserWindow | null | undefined): void {
  if (!win || win.isDestroyed()) return;
  try { win.destroy(); } catch { /* already gone */ }
}
