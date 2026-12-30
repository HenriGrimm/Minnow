import http from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import connect from 'connect';
import sirv from 'sirv';
import { importServerModule } from './server-import.js';
import { listenLoopback, listenOnPreferredLoopback } from './loopback-listen.js';
import { resolveMinnowPort } from './minnow-port.js';

export interface InProcessServerHandle {
  url: string;
  close(): Promise<void>;
}

/** Register before listening so shutdown also owns sockets upgraded to WebSockets. */
export function createInProcessHttpServerCloser(server: http.Server): () => Promise<void> {
  const connections = new Set<Socket>();
  server.on('connection', (socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  return () => new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
    // closeAllConnections excludes upgraded sockets. Those keep server.close()
    // pending after the UI goes offline, preventing quitAndInstall from running.
    server.closeAllConnections();
    for (const socket of connections) socket.destroy();
  });
}

export interface HostOptions {
  /** `minnow serve`: answer the home network on one private address, never on a public one. */
  privateAddressOnly?: boolean;
  onStage?: (stage: string) => void;
}

/** The same socket serves the bundled desktop page and, only once ready,
 * the authenticated API. Never forward requests queued during startup. */
export async function startDesktopListener(appRoot: string, recoveryPort?: number) {
  const [{ tagServerIngress }, { createSpaAuthHtmlMiddleware, requestHoldsSessionToken }, { isHostAllowed }] = await Promise.all([
    importServerModule<{ tagServerIngress: (server: http.Server, kind: 'loopback') => void }>('network/ingress.js'),
    importServerModule<{
      createSpaAuthHtmlMiddleware: (options: { indexPath: string }) => connect.NextHandleFunction;
      requestHoldsSessionToken: (request: http.IncomingMessage) => boolean;
    }>('runtime/spa-auth-html.js'),
    importServerModule<{ isHostAllowed: (host: string, access: 'local') => boolean }>('network/access.js'),
  ]);
  const dist = path.join(appRoot, 'dist');
  const assets = sirv(dist, { dev: false, single: true });
  const page = createSpaAuthHtmlMiddleware({ indexPath: path.join(dist, 'index.html') });
  const early = connect();
  early.use((req, res, next) => {
    if (req.method === 'GET' && isHostAllowed(req.headers.host ?? '', 'local')) {
      const pathname = req.url?.split('?')[0];
      if (req.url === '/' && requestHoldsSessionToken(req)) return page(req, res, next);
      if (pathname?.startsWith('/assets/') || pathname?.startsWith('/logos/') || pathname === '/manifest.json') {
        return assets(req, res, next);
      }
    }
    res.writeHead(503, { 'Cache-Control': 'no-store' });
    res.end();
  });
  const server = http.createServer(early);
  tagServerIngress(server, 'loopback');
  const close = createInProcessHttpServerCloser(server);
  // Live documents can only reconnect to their original origin, even if the
  // first boot had to use an ephemeral port. Never fall back during recovery.
  const port = recoveryPort === undefined
    ? (await listenOnPreferredLoopback(server, resolveMinnowPort())).port
    : await listenLoopback(server, recoveryPort);
  return {
    server, close, assets, url: `http://127.0.0.1:${port}/`,
    activate(app: connect.Server) {
      server.off('request', early);
      server.on('request', app);
    },
  };
}

export async function startInProcessServer(options: HostOptions = {},
  listener?: Awaited<ReturnType<typeof startDesktopListener>>): Promise<InProcessServerHandle> {
  const [
    { applyMinnowMiddlewares },
    { resolveSafePath, runWithPathAccess },
    { attachMinnowWebSockets },
    { getRequestIngress, tagServerIngress },
    { configureRemoteIngress, applyRemoteConfigAtBoot, shutdownRemoteIngress },
    { createBundleAssetMiddleware },
    { flushDeviceActivity },
    { getAppRoot },
    { createSpaAuthHtmlMiddleware },
    { readConfigJson },
    { initNetworkAccess },
    { startIsolatedPreviewHost, stopIsolatedPreviewHost },
    { startSchedulerForHost, stopSchedulerForHost },
  ] = await Promise.all([
    importServerModule<{
      applyMinnowMiddlewares: (
        connectApp: connect.Server,
        deps: {
          resolveSafePath: (userPath: string, options?: { write?: boolean }) => string;
          runWithPathAccess: <T>(fn: () => Promise<T>) => Promise<T>;
        },
      ) => void;
    }>('runtime/middlewares.js'),
    importServerModule<{
      resolveSafePath: (userPath: string, options?: { write?: boolean }) => string;
      runWithPathAccess: <T>(fn: () => Promise<T>) => Promise<T>;
    }>('runtime/path-access.js'),
    importServerModule<{ attachMinnowWebSockets: (server: http.Server) => void }>('runtime/ws-attach.js'),
    importServerModule<{
      getRequestIngress: (req: http.IncomingMessage) => 'loopback' | 'lan' | 'tailnet' | 'funnel';
      tagServerIngress: (server: http.Server, kind: 'loopback') => http.Server;
    }>('network/ingress.js'),
    importServerModule<{
      configureRemoteIngress: (opts: { requestHandler: http.RequestListener; privateAddressOnly?: boolean }) => void;
      applyRemoteConfigAtBoot: () => Promise<void>;
      shutdownRemoteIngress: () => Promise<void>;
    }>('remote/ingress-manager.js'),
    importServerModule<{
      createBundleAssetMiddleware: (opts: { outDir: string; assetsOnly: boolean }) => connect.NextHandleFunction;
    }>('remote/bundle-assets.js'),
    importServerModule<{ flushDeviceActivity: () => void }>('auth/device-store.js'),
    importServerModule<{ getAppRoot: () => string }>('workspace/root.js'),
    importServerModule<{
      createSpaAuthHtmlMiddleware: (options: { indexPath: string }) => connect.HandleFunction;
    }>('runtime/spa-auth-html.js'),
    importServerModule<{ readConfigJson: (filename: string) => Promise<unknown> }>('config/store.js'),
    importServerModule<{
      initNetworkAccess: (configMeta: unknown) => void;
    }>('network/access.js'),
    importServerModule<{
      startIsolatedPreviewHost: () => Promise<void>;
      stopIsolatedPreviewHost: () => Promise<void>;
    }>('preview/isolated-host.js'),
    importServerModule<{
      startSchedulerForHost: (baseUrl: string) => Promise<void>;
      stopSchedulerForHost: () => Promise<void>;
    }>('scheduler/host.js'),
  ]);
  options.onStage?.('routes');

  const configMeta = (await readConfigJson('config.json')) ?? {};
  initNetworkAccess(configMeta);

  const connectApp = connect();
  await startIsolatedPreviewHost();

  applyMinnowMiddlewares(connectApp, { resolveSafePath, runWithPathAccess });

  const distDir = path.join(getAppRoot(), 'dist');

  connectApp.use(
    createSpaAuthHtmlMiddleware({
      indexPath: path.join(distDir, 'index.html'),
    }),
  );

  const remoteAssets = createBundleAssetMiddleware({ outDir: distDir, assetsOnly: true });
  connectApp.use((req, res, next) => {
    if (getRequestIngress(req) === 'loopback') return next();
    return remoteAssets(req, res, next);
  });
  connectApp.use(
    listener?.assets ?? sirv(distDir, {
      single: true,
      dev: false,
    }),
  );

  const server = listener?.server ?? http.createServer(connectApp);
  // The desktop window's listener is loopback-only; phones arrive on the
  // separate home-network and tailnet listeners (server/remote/).
  if (!listener) tagServerIngress(server, 'loopback');
  const closeHttpServer = listener?.close ?? createInProcessHttpServerCloser(server);
  attachMinnowWebSockets(server);
  listener?.activate(connectApp);

  const preferredPort = resolveMinnowPort();
  // Prefer 9473 so Chromium localStorage (FOUC cache) keeps the same origin across launches.
  const bound = listener ? null : await listenOnPreferredLoopback(server, preferredPort);
  options.onStage?.('listening');
  const url = listener?.url ?? `http://127.0.0.1:${bound!.port}/`;
  if (bound?.ephemeral) {
    console.warn(
      `Minnow preferred port ${preferredPort} was busy; backend using ephemeral ${bound.port}`,
    );
  }
  console.log(`Minnow desktop backend: ${url}`);
  configureRemoteIngress({
    requestHandler: connectApp as unknown as http.RequestListener,
    privateAddressOnly: options.privateAddressOnly,
  });
  try {
    await applyRemoteConfigAtBoot();
  } catch (err) {
    console.warn('[remote] could not start remote access:', err);
  }
  options.onStage?.('remote');

  // A scheduled run is a child process that calls back into this server, so the
  // loop starts only once it is listening. A scheduler that cannot start must
  // not take the whole app down with it.
  try {
    await startSchedulerForHost(url);
  } catch (err) {
    console.warn('[scheduler] could not start; scheduled jobs will not run:', err);
  }

  return {
    url,
    async close(): Promise<void> {
      await stopSchedulerForHost();
      flushDeviceActivity();
      try {
        await shutdownRemoteIngress();
      } finally {
        try { await closeHttpServer(); }
        finally { await stopIsolatedPreviewHost(); }
      }
    },
  };
}
