import type { LlamaServeSettings, ServeRecord } from '../../models/api-client';
import { loadableLibrary, type LibraryModel } from '../../models/library';
import { encodeLibraryModelSelectKey } from '../../models/model-select-library';
import { runtimeDisplayName } from '../../models/runtime-names';
import { isLiveServeStatus, serveStatusLabel } from '../../models/serve-status';
import { iconHtml } from '../icon';
import { openModelLoadSettings } from '../model-select-picker';
import { el, formatBytes, formatContext } from './dom';
import { launchLibraryModel, libraryLaunchSettings } from './library-launch';
import {
  getModelsState, isDeletingModel, libraryModelForServe, refreshModels, serveForModel,
  subscribeModelsStore, unloadServe, watchPopoverServes,
} from './store';

function settingsLabel(model: LibraryModel, serve?: ServeRecord): string {
  if (model.format === 'MLX') {
    const ctx = serve?.mlxSettings?.contextLength ?? model.contextLength;
    return `MLX · Context ${ctx ? formatContext(ctx) : 'Auto'}`;
  }
  const settings: LlamaServeSettings = serve?.llamaSettings ?? libraryLaunchSettings(model);
  const ctx = settings.ctx ?? settings.ctx_pin;
  const gpu = settings.n_gpu_layers ?? settings.n_gpu_layers_pin;
  const kv = settings.cache_type ?? settings.cache_type_pin ?? settings.cache_type_k;
  return `Context ${ctx ? formatContext(ctx) : 'Auto'} · GPU layers ${gpu ?? 'Auto'} · KV ${kv ?? 'Auto'}`;
}

export function mountPopoverLibrary(panel: HTMLElement, close: () => void): () => void {
  const host = panel.querySelector<HTMLElement>('.models-system__library')!;
  const summary = panel.querySelector<HTMLElement>('.models-system__summary')!;
  const pending = new Map<string, string>();
  const errors = new Map<string, string>();
  let disposed = false;
  let lastKey = '';

  function render(): void {
    if (disposed) return;
    const { library, hardware, serves, scanning, error } = getModelsState();
    // The shared store also emits on every activity sample. Don't disrupt keyboard focus or scroll.
    const key = JSON.stringify([scanning, error, hardware?.backend, library.map(m => [m.id, isDeletingModel(m)]),
      serves.map(s => [s.id, s.status, s.baseUrl, s.error]), [...pending], [...errors]]);
    if (lastKey === key) return;
    lastKey = key;
    const focused = host.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.control : null;
    host.replaceChildren();
    if (scanning || error) {
      summary.textContent = scanning ? 'Checking local models…' : 'Local models unavailable';
      if (error) {
        const note = el('p', 'models-system__note', error);
        note.setAttribute('role', 'alert');
        const retry = el('button', 'models-system__manage', 'Try again');
        retry.type = 'button';
        retry.onclick = scan;
        host.append(note, retry);
      }
      return;
    }
    const live = serves.filter(s => isLiveServeStatus(s.status));
    const models = loadableLibrary(library, { backend: hardware?.backend });
    const active = new Set<string>();
    const loaded = live.filter(s => s.status === 'running').length;
    summary.textContent = live.length ? `${loaded} loaded · ${live.length} local server${live.length === 1 ? '' : 's'}` : 'No local servers running';

    function row(model?: LibraryModel, serve?: ServeRecord): void {
      const running = serve && isLiveServeStatus(serve.status);
      const id = model?.id ?? serve!.id;
      const name = model?.name ?? serve!.modelLabel;
      const item = el('div', 'models-system__model');
      const state = serve?.status ?? 'stopped';
      const status = state === 'running' ? 'Loaded' : state === 'stopped' ? 'Unloaded' : serveStatusLabel(state);
      const badge = el('span', 'models-system__status', status);
      badge.dataset.state = state;
      const meta = el('div', 'models-system__meta');
      meta.append(badge);
      if (model) meta.append(`${model.quant || model.format} · ${formatBytes(model.sizeBytes)}`);
      item.append(el('strong', '', name), meta);
      if (running) {
        const endpoint = serve.baseUrl || (serve.port ? `Port ${serve.port}` : '');
        item.append(el('span', 'models-system__endpoint', [runtimeDisplayName(serve.runtime), endpoint].filter(Boolean).join(' · ')));
      }
      if (model) {
        const settings = el('button', 'models-system__manage models-system__settings');
        settings.type = 'button';
        settings.dataset.control = 'settings:' + id;
        settings.setAttribute('aria-label', `Load settings for ${name}`);
        settings.innerHTML = iconHtml('appSettings', { size: 13 });
        settings.append('Load settings:', el('span', '', settingsLabel(model, running ? serve : undefined)));
        settings.onclick = () => {
          close();
          void openModelLoadSettings(encodeLibraryModelSelectKey(model.id));
        };
        item.append(settings);
      }
      const busy = pending.get(id);
      const action = running ? 'Unload' : serve ? 'Retry' : 'Load';
      const button = el('button', 'models-system__action', busy ?? (state === 'starting' ? 'Loading…' : action));
      button.type = 'button';
      button.dataset.control = 'action:' + id;
      button.setAttribute('aria-label', `${action} ${name}`);
      if (!running) button.dataset.load = '';
      button.disabled = !!busy || state === 'starting' || Boolean(model && (isDeletingModel(model) || (!running && model.incomplete)));
      button.onclick = async () => {
        if (pending.has(id)) return;
        pending.set(id, running ? 'Unloading…' : 'Loading…');
        errors.delete(id);
        render();
        try {
          if (running) await unloadServe(serve.id);
          else if (model) await launchLibraryModel(model);
        } catch (err) {
          errors.set(id, err instanceof Error ? err.message : `${action} failed`);
        } finally {
          pending.delete(id);
          render();
        }
      };
      item.append(button);
      const problem = errors.get(id) || serve?.error || (model?.incomplete && 'Download incomplete');
      if (problem) {
        const note = el('p', 'models-system__note', problem);
        note.setAttribute('role', 'alert');
        item.append(note);
      }
      host.append(item);
    }
    for (const serve of live) {
      const model = libraryModelForServe(serve);
      if (model) active.add(model.id);
      row(model, serve);
    }
    for (const model of models) {
      if (!active.has(model.id)) row(model, serveForModel(model));
    }
    if (!host.childElementCount) host.append(el('p', 'models-system__note', 'No local models yet. Open Manage models to download one.'));
    if (focused) [...host.querySelectorAll('button')].find(b => b.dataset.control === focused)?.focus({ preventScroll: true });
  }

  function scan(): void {
    void refreshModels({ transient: true }).then(render);
  }
  const unsubscribe = subscribeModelsStore(render);
  const stop = watchPopoverServes();
  scan();
  return () => {
    disposed = true;
    unsubscribe();
    stop();
  };
}
