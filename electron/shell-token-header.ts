/**
 * The shell's own page loads prove they hold the per-boot session token by
 * sending it, so the server injects it only into those (see
 * server/runtime/spa-auth-html.js). Scoped to top-level navigations of the
 * exact app origin in the shell's session: preview guests and the agent
 * browser use other partitions, and no other origin ever sees the header.
 */

import type { Session } from 'electron';

export const SHELL_TOKEN_HEADER = 'X-Minnow-Token';

/** Whether a request is a shell document navigation to the app itself. */
export function isShellDocumentRequest(details: { url: string; resourceType?: string }, appOrigin: string): boolean {
  if (details.resourceType !== 'mainFrame') return false;
  try {
    return new URL(details.url).origin === appOrigin;
  } catch {
    return false;
  }
}

/**
 * Add the token header to the shell's document requests in `ses`.
 * @param token read on every request, so a restarted dev server's new token is used
 */
export function installShellTokenHeader(ses: Session, baseUrl: string, token: () => string): void {
  const appOrigin = new URL(baseUrl).origin;
  ses.webRequest.onBeforeSendHeaders(
    { urls: [`${appOrigin}/*`], types: ['mainFrame'] },
    (details, callback) => {
      const value = isShellDocumentRequest(details, appOrigin) ? token() : '';
      if (!value) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      callback({ requestHeaders: { ...details.requestHeaders, [SHELL_TOKEN_HEADER]: value } });
    },
  );
}
