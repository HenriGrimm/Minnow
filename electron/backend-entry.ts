import './json-runtime.js';
import { importServerModule } from './server-import.js';
import { recordFailure, startBackendHost, stopBackendHost } from './backend-host.js';
import { BACKEND_HOME_IN_USE_EXIT } from './backend-process.js';

const parent = process.parentPort;
if (!parent) throw new Error('The desktop backend requires an Electron parent process.');

let stopping = false;
let maintenance: (() => void) | undefined;
let stopPowerWatch: (() => void) | undefined;
const startup = start();

parent.on('message', ({ data }) => {
  if (data?.type === 'shell-visible' && !stopping) {
    const run = maintenance;
    maintenance = undefined;
    run?.();
    return;
  }
  if (data?.type !== 'shutdown' || stopping) return;
  stopping = true;
  maintenance = undefined;
  stopPowerWatch?.();
  void startup.then(stopBackendHost).then(
    () => process.exit(0),
    error => {
      recordFailure('backend-shutdown-failed', error);
      process.exit(1);
    },
  );
});
void startup.catch(error => {
  recordFailure('backend-startup-failed', error);
  // The shell tells the person to close the other Minnow instead of reporting a crash.
  process.exit((error as { code?: string } | null)?.code === 'home_in_use' ? BACKEND_HOME_IN_USE_EXIT : 1);
});

async function start(): Promise<void> {
  const [appRoot, mode, recoveryPort] = process.argv.slice(2);
  if (!appRoot || (mode !== 'packaged' && mode !== 'unpackaged')) {
    throw new Error('Missing desktop backend app root.');
  }
  const host = await startBackendHost(appRoot, {
    packaged: mode === 'packaged',
    cancelled: () => stopping,
    startup: {
      resumeDesktopSession: recoveryPort !== undefined,
      recoveryPort: recoveryPort === undefined ? undefined : Number(recoveryPort),
      onShell: endpoint => parent!.postMessage({ type: 'shell', ...endpoint }),
      onStage: stage => parent!.postMessage({ type: 'startup', stage }),
      deferMaintenance: run => { if (!stopping) maintenance = run; },
    },
  });
  if (!host || stopping) return;
  parent!.postMessage({ type: 'ready', url: host.url, token: host.token });
  const { watchPowerDemand } = await importServerModule<{
    watchPowerDemand: (notify: (demand: { chatRunning: boolean; stayAwake: boolean }) => void) => () => void;
  }>('runtime/power-demand.js');
  if (!stopping) stopPowerWatch = watchPowerDemand(demand => parent!.postMessage({ type: 'power', ...demand }));
}
