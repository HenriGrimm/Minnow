#!/usr/bin/env node

import { ensureElectronBuild, spawnElectronShell } from './spawn-electron.mjs';
import { waitForMinnowDev } from './wait-for-minnow-dev.mjs';
import { openBrowser } from './open-browser.mjs';
import { resolveMinnowPort } from '../server/constants/minnow-port.js';
import { readDevHostState } from '../server/runtime/dev-host-state.js';
import { readSessionTokenFile } from '../server/runtime/session-token.js';

/**
 * The server hands its session token only to page loads that already hold it,
 * so a browser tab needs a single-use launch file; a plain URL opens the
 * "Open Minnow from the app" screen.
 * @param {string} localUrl
 */
async function signedInBrowserUrl(localUrl) {
  try {
    const response = await fetch(new URL('/api/auth/host-launch/file', localUrl), {
      method: 'POST',
      headers: { 'X-Minnow-Token': readSessionTokenFile() },
      signal: AbortSignal.timeout(3_000),
    });
    const body = response.ok ? await response.json() : null;
    return typeof body?.url === 'string' ? body.url : localUrl;
  } catch {
    return localUrl;
  }
}

function readPortArg() {
  const idx = process.argv.indexOf('--port');
  if (idx !== -1 && process.argv[idx + 1]) {
    return Number(process.argv[idx + 1]);
  }
  return resolveMinnowPort();
}

const preferredPort = readPortArg();

try {
  console.log(`[electron] Waiting for Minnow dev server near port ${preferredPort}…`);
  const buildPromise = ensureElectronBuild();
  const { origin, port } = await waitForMinnowDev({
    preferredPort,
    logLabel: '[electron]',
  });
  await buildPromise;
  const devUrl = `${origin}/`;
  await spawnElectronShell({ port, devUrl, dev: true, foreground: false });
  console.log(`Minnow desktop: Electron shell launched (${devUrl}).`);
  console.log('Use MINNOW_BROWSER=1 to open the system browser instead.');
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[electron] Launch failed: ${message}`);
  const fallbackUrl =
    readDevHostState()?.localUrl ?? `http://localhost:${preferredPort}/`;
  console.warn(`[minnow] Opening system browser at ${fallbackUrl}`);
  openBrowser(await signedInBrowserUrl(fallbackUrl));
  process.exit(1);
}
