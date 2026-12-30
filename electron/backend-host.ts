/** Start and stop one Minnow host. Shared by the desktop's backend process and `minnow serve`. */

import { flushCrashLogSync, logCrash } from './crash-log.js';
import { importServerModule } from './server-import.js';
import { startDesktopListener, startInProcessServer, type HostOptions, type InProcessServerHandle } from './server-host.js';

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

interface StartupHooks {
  resumeDesktopSession?: boolean;
  recoveryPort?: number;
  onShell?: (endpoint: BackendHost) => void;
  onStage?: (stage: string) => void;
  deferMaintenance?: (run: () => void) => void;
}

/** Resolves to null when `cancelled` turned true before the server listened. */
export async function startBackendHost(appRoot: string, options: HostOptions & {
  packaged: boolean; cancelled?: () => boolean;
  startup?: StartupHooks;
}): Promise<BackendHost | null> {
  const { setAppRoot } = await importServerModule<{
    setAppRoot: (dir: string, options: { packaged: boolean }) => void;
  }>('workspace/root.js');
  setAppRoot(appRoot, { packaged: options.packaged });
  const { getSessionToken } = await importServerModule<{ getSessionToken: () => string }>(
    'runtime/session-token.js',
  );
  let listener: Awaited<ReturnType<typeof startDesktopListener>> | undefined;
  try {
    if (options.startup?.onShell && !options.cancelled?.()) {
      // Main completed staged restore before forking us. Take the same
      // idempotent home lock as bootstrap before creating a session token.
      const { claimHostLock } = await importServerModule<{ claimHostLock(): Promise<void> }>('runtime/host-lock.js');
      await claimHostLock();
      listener = await startDesktopListener(appRoot, options.startup.recoveryPort);
      options.startup.onShell({ url: listener.url, token: getSessionToken() });
    }
    const { bootstrapMinnowRuntime } = await importServerModule<{
      bootstrapMinnowRuntime: (hooks?: StartupHooks) => Promise<unknown>;
    }>('runtime/bootstrap.js');
    options.startup?.onStage?.('bootstrap');
    await bootstrapMinnowRuntime(options.startup);
    if (options.cancelled?.()) return null;
    const token = getSessionToken();
    host = await startInProcessServer({
      privateAddressOnly: options.privateAddressOnly,
      onStage: options.startup?.onStage,
    }, listener);
    return { url: host.url, token };
  } finally {
    if (listener && !host) await listener.close();
  }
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
    const { closeSessionsDb } = await importServerModule<{ closeSessionsDb: (options: { cleanShutdown: boolean }) => void }>(
      'config/sessions-db.js',
    );
    closeSessionsDb({ cleanShutdown: Boolean(host) });
  }
}

async function settleCleanup(tasks: Promise<unknown>[]): Promise<void> {
  for (const result of await Promise.allSettled(tasks)) {
    if (result.status === 'rejected') recordFailure('backend-cleanup-failed', result.reason);
  }
}
