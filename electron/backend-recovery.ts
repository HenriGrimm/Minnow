import type { Session } from 'electron';
import type { DesktopBackend } from './backend-process.js';

/** Keep the old origin blocked until its new owner is verified. Chromium
 * remembers a failed module import for the document lifetime, so hold static
 * assets during recovery. Never queue an API request or a socket handshake. */
export function blockBackendRequests(session: Session, base: string) {
  const socketBase = base.replace(/^http:/, 'ws:');
  const assets: Array<(result: { cancel: boolean }) => void> = [];
  let waiting = true;
  session.webRequest.onBeforeRequest((request, done) => {
    if (waiting && request.method === 'GET' && request.url.startsWith(base + 'assets/')) {
      assets.push(done);
      return;
    }
    done({ cancel: request.url.startsWith(base) || request.url.startsWith(socketBase) });
  });
  return (recovered: boolean) => {
    waiting = false;
    if (recovered) session.webRequest.onBeforeRequest(null);
    for (const done of assets.splice(0)) done({ cancel: !recovered });
  };
}

/** Restore a reference for each live owner, including app windows sharing
 * a Code workspace. Callers keep new opens blocked throughout this step. */
export async function restoreBackendClaims<Owner>(
  backend: DesktopBackend,
  base: string,
  owners: ReadonlyMap<Owner, string>,
  request: (method: 'POST' | 'DELETE', folder: string) => Promise<void>,
): Promise<void> {
  const endpoint = await backend.ready;
  if (endpoint.url !== base || !backend.endpoint()) throw new Error('Desktop origin unavailable');
  const restored = new Map(owners);
  await Promise.all([...restored.values()].map(folder => request('POST', folder)));
  // Another window can close while its neighbour's release is in flight.
  for (;;) {
    const closed = [...restored].filter(([owner]) => !owners.has(owner));
    if (!closed.length) break;
    await Promise.all(closed.map(([owner, folder]) => {
      restored.delete(owner);
      return request('DELETE', folder);
    }));
  }
  if (!backend.endpoint()) throw new Error('Backend stopped during recovery');
}

/** As in the dev supervisor, bound restarts across short-lived successes. */
export function allowBackendRestart(attempts: number[], now = Date.now()): boolean {
  while (attempts.length && now - attempts[0]! > 10 * 60_000) attempts.shift();
  if (attempts.length >= 3) return false;
  attempts.push(now);
  return true;
}
