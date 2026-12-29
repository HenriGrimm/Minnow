import { getUpdaterApi, watchUpdaterStatus, type MinnowUpdaterStatus } from '../electron/updater-client';
import {
  checkAgentCliUpdates, installAgentCliUpdate,
  type AgentCliKind, type AgentCliUpdateCheck,
} from '../models/agent-clis';
import {
  checkEngineUpdates, ENGINE_UPDATE_KINDS, installEngineUpdate,
  type EngineUpdateKind, type EngineUpdateCheck,
} from '../models/engine-updates';
import { notifyEnginesChanged } from '../models/engines';
import { notifyLlamaEngineChanged } from '../models/api-client';
import { invalidateProviderCache } from '../providers/store';

type ComponentKind = AgentCliKind | EngineUpdateKind;
const POLL_MS = 5 * 60_000;
const RETRY_MS = 60_000;

export function createUpdateCenter() {
  const listeners = new Set<() => void>();
  const state = {
    app: null as MinnowUpdaterStatus | null,
    appError: '',
    appChecking: false,
    restarting: false,
    cli: null as AgentCliUpdateCheck | null,
    engineCheck: null as EngineUpdateCheck | null,
    engineError: '',
    checking: false,
    cliError: '',
    restricted: false,
    cliInstalling: [] as AgentCliKind[],
    operations: new Map<ComponentKind, { state: 'running' | 'done' | 'error'; message: string }>(),
  };
  /** Components Update all has not reached yet. They install one at a time. */
  const waiting = new Set<ComponentKind>();
  let lastAttempt = 0;
  let checkWork: Promise<void> | undefined;
  let stop: (() => void) | undefined;
  const publish = () => { for (const listener of listeners) listener(); };
  const updateApp = (status: MinnowUpdaterStatus) => { state.app = status; publish(); };

  function checkComponents(force = false): Promise<void> {
    if (checkWork) return checkWork;
    if (!force && (state.restricted || Date.now() - lastAttempt < (state.cliError || state.engineError || isInstalling() ? RETRY_MS : POLL_MS))) {
      return Promise.resolve();
    }
    lastAttempt = Date.now();
    state.checking = true;
    publish();
    checkWork = Promise.all([
      checkAgentCliUpdates(force).then(result => {
        state.cli = result;
        state.cliInstalling = result?.installing ?? [];
        state.restricted = !result;
        state.cliError = '';
      }).catch(() => {
        state.cliError = 'Could not check CLI updates. Try again when you are online.';
      }),
      checkEngineUpdates(force).then(result => {
        state.engineCheck = result;
        for (const row of result?.engines ?? []) {
          const op = state.operations.get(row.kind);
          if ((op?.state === 'error' && row.state === 'current') || (op?.state === 'done' && row.state === 'available')) {
            state.operations.delete(row.kind);
          }
        }
        state.engineError = '';
      }).catch(() => {
        state.engineError = 'Could not check engine updates. Try again when you are online.';
      }),
    ]).then(() => undefined).finally(() => {
      state.checking = false;
      checkWork = undefined;
      publish();
    });
    return checkWork;
  }

  async function check() {
    const api = getUpdaterApi();
    const app = state.app;
    const canCheck = api && !state.appChecking && !state.restarting
      && (!app || (app.supported && !['checking', 'downloading', 'ready'].includes(app.state)));
    if (!canCheck) return checkComponents(true);
    state.appChecking = true;
    state.appError = '';
    publish();
    await Promise.all([checkComponents(true), api.checkNow().then(status => {
      if (status) updateApp(status);
    }).catch(() => { state.appError = 'Could not check for a Minnow update.'; }).finally(() => {
      state.appChecking = false;
      publish();
    })]);
  }

  async function restart() {
    if (state.restarting || state.app?.state !== 'ready' || isInstalling()) return;
    state.restarting = true;
    state.appError = '';
    publish();
    try {
      if (!await getUpdaterApi()?.restart()) throw new Error();
    } catch {
      state.restarting = false;
      state.appError = 'Could not restart Minnow. Try again.';
      publish();
    }
  }

  function component(kind: ComponentKind) {
    return state.engineCheck?.engines?.find(row => row.kind === kind) ?? state.cli?.items.find(row => row.kind === kind);
  }

  function installing(kind: ComponentKind) {
    return state.operations.get(kind)?.state === 'running'
      || [...state.cliInstalling, ...(state.engineCheck?.installing ?? [])].includes(kind);
  }

  async function updateComponent(kind: ComponentKind) {
    if (state.restarting || installing(kind) || waiting.has(kind)) return;
    const engine = ENGINE_UPDATE_KINDS.has(kind);
    const item = component(kind);
    if (!item || item.state === 'current' || (engine && item.state !== 'available') || state.restricted) return;
    state.operations.set(kind, { state: 'running', message: 'Updating…' });
    publish();
    try {
      const { installedVersion } = await (engine ? installEngineUpdate(kind as EngineUpdateKind) : installAgentCliUpdate(kind as Exclude<ComponentKind, EngineUpdateKind>));
      if (kind === 'llama-cpp') notifyLlamaEngineChanged();
      if (engine) notifyEnginesChanged();
      invalidateProviderCache();
      // Show the installed version immediately; then verify against the feed.
      const unchanged = installedVersion === item.installedVersion && item.state === 'available';
      const next = component(kind);
      if (next && installedVersion) {
        next.installedVersion = installedVersion;
        if (installedVersion === next.latestVersion) next.state = 'current';
      }
      state.operations.set(kind, {
        state: 'done',
        message: unchanged && !engine
          ? 'The installed version did not change. Your CLI may follow a different release channel.'
          : `Installed version ${installedVersion}.`,
      });
      await checkWork;
      await checkComponents(true);
    } catch (error) {
      state.operations.set(kind, { state: 'error', message: error instanceof Error ? error.message : 'Update failed. Try again.' });
    }
    publish();
  }

  /** Engines and CLIs with an update to install now. Minnow itself updates on restart. */
  function updatableComponents(): ComponentKind[] {
    if (state.restricted) return [];
    return [...(state.engineCheck?.engines ?? []), ...cliItemsInUse()]
      .filter(row => row.state === 'available' && !installing(row.kind) && !waiting.has(row.kind))
      .map(row => row.kind);
  }

  /** Two package managers writing at once can fail, so these run in turn; one failure does not stop the rest. */
  async function updateAll() {
    if (state.restarting || waiting.size) return;
    const kinds = updatableComponents();
    for (const kind of kinds) waiting.add(kind);
    publish();
    for (const kind of kinds) {
      waiting.delete(kind);
      await updateComponent(kind);
    }
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (!stop) {
      const poll = () => { if (!document.hidden) void checkComponents(); };
      const unwatch = watchUpdaterStatus(updateApp);
      const timer = window.setInterval(poll, RETRY_MS);
      const initial = window.setTimeout(poll, 2_000);
      const online = () => { if (!document.hidden) void checkComponents(true); };
      window.addEventListener('focus', poll);
      window.addEventListener('online', online);
      document.addEventListener('visibilitychange', poll);
      stop = () => {
        unwatch();
        window.clearTimeout(initial);
        window.clearInterval(timer);
        window.removeEventListener('focus', poll);
        window.removeEventListener('online', online);
        document.removeEventListener('visibilitychange', poll);
      };
    }
    listener();
    return () => {
      if (!listeners.delete(listener)) return;
      if (listeners.size === 0) { stop?.(); stop = undefined; }
    };
  }

  function pendingUpdates() {
    return [
      ...(state.app && ['ready', 'downloading'].includes(state.app.state) ? [`Minnow:${state.app.pendingVersion}`] : []),
      ...(state.engineCheck?.engines ?? []).filter(row => row.state === 'available').map(row => `${row.kind}:${row.latestVersion}`),
      // Only CLIs in use count: one the user never turned on is not news.
      ...cliItemsInUse().filter(row => row.state === 'available').map(row => `${row.kind}:${row.latestVersion}`),
    ];
  }

  function cliItemsInUse() {
    return (state.cli?.items ?? []).filter(row => row.enabled !== false);
  }

  function isInstalling() {
    return waiting.size > 0 || state.cliInstalling.length > 0 || Boolean(state.engineCheck?.installing?.length)
      || Array.from(state.operations.values()).some(operation => operation.state === 'running');
  }

  return { state, subscribe, check, checkComponents, restart, updateComponent, updateAll, updatableComponents, waiting: (kind: ComponentKind) => waiting.has(kind), installing, pendingUpdates, cliItemsInUse, isInstalling };
}

export const updateCenter = createUpdateCenter();
export type UpdateCenter = ReturnType<typeof createUpdateCenter>;
