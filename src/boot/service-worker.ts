/**
 * Shell service worker (public/sw.js): an offline fallback for index.html, which
 * matters to a phone's Home Screen app and a plain browser tab.
 *
 * The desktop shell loads Minnow from its own local server, so the worker buys
 * nothing there, and Chromium logs "An unknown error occurred when fetching the
 * script" for a registration it refuses even when the promise is caught. The
 * Vite dev server skips it too, so a cached index.html never outlives an edit.
 */

import { isMinnowElectronShell } from '../tools/minnow-shell';

export interface ServiceWorkerHost {
  secure: boolean;
  container: Pick<ServiceWorkerContainer, 'register' | 'getRegistrations'> | null;
  electron: boolean;
  dev: boolean;
}

function viteDevBuild(): boolean {
  try {
    return Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
  } catch {
    return false;
  }
}

function currentHost(): ServiceWorkerHost {
  return {
    secure: typeof window !== 'undefined' && window.isSecureContext,
    container: typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : null,
    electron: isMinnowElectronShell(),
    dev: viteDevBuild(),
  };
}

/** Register the worker where it helps; drop one an earlier build left in the desktop shell. */
export function registerShellServiceWorker(host: ServiceWorkerHost = currentHost()): void {
  const { container } = host;
  if (!host.secure || !container) return;
  if (host.electron || host.dev) {
    void container.getRegistrations()
      .then((registrations) => Promise.all(registrations.map((registration) => registration.unregister())))
      .catch(() => {});
    return;
  }
  container.register('sw.js').catch(() => {});
}
