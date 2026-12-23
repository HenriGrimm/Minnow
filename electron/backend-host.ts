/** Start and stop one Minnow host. Shared by the desktop's backend process and `minnow serve`. */

import { flushCrashLogSync, logCrash } from './crash-log.js';
import { importServerModule } from './server-import.js';
import { startInProcessServer, type HostOptions, type InProcessServerHandle } from './server-host.js';

export interface BackendHost {
  url: string;
  token: string;
}

let host: InProcessServerHandle | undefined;

export function recordFailure(kind: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  logCrash({ source: 'child', kind, message, stack: error instanceof Error ? error.stack : undefined });
  flushCrashLogSync();
  console.error('[backend]', kind, error);
}

/** Resolves to null when `cancelled` turned true before the server listened. */
export async function startBackendHost(appRoot: string, options: HostOptions & {
  packaged: boolean; cancelled?: () => boolean;
}): Promise<BackendHost | null> {
  const { setAppRoot } = await importServerModule<{
    setAppRoot: (dir: string, options: { packaged: boolean }) => void;
  }>('workspace/root.js');
  setAppRoot(appRoot, { packaged: options.packaged });
  const { bootstrapMinnowRuntime } = await importServerModule<{
    bootstrapMinnowRuntime: () => Promise<unknown>;
  }>('runtime/bootstrap.js');
  await bootstrapMinnowRuntime();
  const { getSessionToken } = await importServerModule<{ getSessionToken: () => string }>(
    'runtime/session-token.js',
  );
  const token = getSessionToken();
  if (options.cancelled?.()) return null;
  host = await startInProcessServer({ privateAddressOnly: options.privateAddressOnly });
  return { url: host.url, token };
}

export async function stopBackendHost(): Promise<void> {
  try {
    await settleCleanup([
      importServerModule<{ stopBackupScheduleLoop: () => void }>('backup/schedule.js')
        .then(mod => mod.stopBackupScheduleLoop()),
      host?.close() ?? Promise.resolve(),
    ]);
    await settleCleanup([
      importServerModule<{ shutdownAllModelServes: () => Promise<void> }>('models/index.js')
        .then(mod => mod.shutdownAllModelServes()),
      importServerModule<{ shutdownAgentBrowserService: () => Promise<void> }>('browser-agent-api.js')
        .then(mod => mod.shutdownAgentBrowserService()),
      importServerModule<{
        disposeCodexSessions: (filter: () => boolean, options: { reason: string }) => Promise<void>;
      }>('generations/codex-app-server/lifecycle.js')
        .then(mod => mod.disposeCodexSessions(() => true, { reason: 'Minnow closed while this turn was running.' })),
    ]);
    await settleCleanup([
      importServerModule<{ destroyAllPtySessions: () => void }>('terminal/pty-host.js')
        .then(mod => mod.destroyAllPtySessions()),
      importServerModule<{ deleteGenerationsForProviderShutdown: () => void }>('generations/store.js')
        .then(mod => mod.deleteGenerationsForProviderShutdown()),
      importServerModule<{ shutdownAllServers: () => Promise<void> }>('servers/index.js')
        .then(mod => mod.shutdownAllServers()),
      importServerModule<{ shutdownAllLsp: () => void }>('lsp/manager.js')
        .then(mod => mod.shutdownAllLsp()),
      importServerModule<{ reloadMcp: () => Promise<void> }>('mcp/registry.js')
        .then(mod => mod.reloadMcp()),
    ]);
  } finally {
    const { closeSessionsDb } = await importServerModule<{ closeSessionsDb: () => void }>(
      'config/sessions-db.js',
    );
    closeSessionsDb();
  }
}

async function settleCleanup(tasks: Promise<unknown>[]): Promise<void> {
  for (const result of await Promise.allSettled(tasks)) {
    if (result.status === 'rejected') recordFailure('backend-cleanup-failed', result.reason);
  }
}
