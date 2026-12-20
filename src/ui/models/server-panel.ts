import { subscribeServeLog, type ServeRecord } from '../../models/api-client';
import { classifyLogLine, runtimeLogTail, toLogLines } from '../../models/serve-log';
import { isLiveServeStatus, isRetryableServeStatus, retryLabelForServe, serveStatusLabel } from '../../models/serve-status';
import { setStatus } from '../status';
import {
  copyField,
  copyText,
  el,
  formatCount,
  formatElapsed,
  icon,
  iconButton,
  textButton,
} from './dom';
import { showServeInInspector } from './inspector';
import { serveFailureBlock } from './serve-failure-view';
import {
  attentionServes,
  getInspectedServe,
  getModelsState,
  refreshModels,
  retryServe,
  runningServes,
  selectServe,
  subscribeModelsStore,
  unloadServe,
  type LoadProgress,
} from './store';
import type { ServeActivity } from '../../models/api-client';
import { serveActivityChipLabels } from '../../models/serve-activity-chips';
import { activityForLoadedServe } from '../../models/mlx-serve-activity';
import { mtplxHostLabel } from '../../models/mtplx-loaded-with';
import { runtimeDisplayName } from '../../models/runtime-names';
import {
  getInFlightPromptOverlay,
  subscribeInFlightPromptOverlay,
} from '../../models/in-flight-prompt';
import { usesGraphiteModels } from './graphite-chrome';
import { createRuntimeTelemetry } from './runtime-telemetry';

/** OpenAI-compatible surface llama-server exposes. */
const ENDPOINTS: Array<{ method: string; path: string; note: string }> = [
  { method: 'GET', path: '/v1/models', note: 'List loaded models' },
  { method: 'POST', path: '/v1/chat/completions', note: 'Chat, streaming or not' },
  { method: 'POST', path: '/v1/completions', note: 'Raw text completion' },
  { method: 'POST', path: '/v1/embeddings', note: 'Embeddings, when the model supports them' },
  { method: 'GET', path: '/health', note: 'Readiness probe' },
];

let storeUnsub: (() => void) | null = null;
let overlayUnsub: (() => void) | null = null;
let logSource: string | null = null;
/** Last `runId` we opened EventSource for — null until spawn assigns the log file. */
let logRunId: string | null = null;
let logUnsub: (() => void) | null = null;
let logBuffer = '';
let autoScroll = true;
let elapsedTimer: number | null = null;
let renderedHost: HTMLElement | null = null;
let structureKey = '';
let renderedLogBody: HTMLElement | null = null;
let renderedLogBuffer: string | null = null;
const telemetryByCard = new WeakMap<HTMLElement, ReturnType<typeof createRuntimeTelemetry>>();

function dedupeServes(serves: ServeRecord[]): ServeRecord[] {
  const seen = new Set<string>();
  const out: ServeRecord[] = [];
  for (const serve of serves) {
    if (seen.has(serve.id)) continue;
    seen.add(serve.id);
    out.push(serve);
  }
  return out;
}

function mount(): HTMLElement | null {
  return document.getElementById('modelsServerBody');
}

function isActive(): boolean {
  return Boolean(document.getElementById('modelsSection-server')?.classList.contains('is-active'));
}

/** Live row whose log the pane should follow (sticky selection, else newest). */
function preferredLogServe(serves: ServeRecord[]): ServeRecord | undefined {
  return serves.find((s) => s.id === logSource) ?? serves[0];
}

/** Follow the log of whichever serve is selected in the log header. */
function bindLogStream(serve: ServeRecord | null): void {
  const serveId = serve?.id ?? null;
  const runId = serve?.runId ?? null;
  const alreadyBound =
    logSource === serveId && logRunId === runId && (serveId === null || Boolean(logUnsub));
  if (alreadyBound) return;
  logUnsub?.();
  logUnsub = null;
  logBuffer = '';
  logSource = serveId;
  logRunId = runId;
  const sourceSelect = mount()?.querySelector<HTMLSelectElement>('.models-logs select');
  if (sourceSelect && serveId) sourceSelect.value = serveId;
  const snapshot = mount()?.querySelector<HTMLElement>('.models-runtime-snapshot__body');
  if (snapshot) paintRuntimeSnapshot(snapshot, serve);
  renderLogBody();
  if (!serveId) return;
  logUnsub = subscribeServeLog(serveId, (event) => {
    const text = (event.initial ? '' : logBuffer) + event.text;
    logBuffer = runtimeLogTail(text);
    renderLogBody(event.initial ? 0 : text.length - logBuffer.length);
  }, { tail: true });
}

function renderLogBody(trimmed = 0): void {
  const body = document.getElementById('modelsLogBody');
  if (!body) return;
  if (body === renderedLogBody && logBuffer === renderedLogBuffer) return;
  let scrollTop = body.scrollTop;
  const previousBuffer = renderedLogBuffer;
  const appending = body === renderedLogBody && previousBuffer !== null &&
    previousBuffer.length > trimmed && (!trimmed || previousBuffer[trimmed - 1] === '\n') &&
    logBuffer.startsWith(previousBuffer.slice(trimmed));
  let start = 0;
  if (appending) {
    if (trimmed) {
      const oldHeight = autoScroll ? 0 : body.scrollHeight;
      const dropped = previousBuffer.slice(0, trimmed).split('\n').length - 1;
      for (let i = 0; i < dropped; i++) body.firstElementChild?.remove();
      if (!autoScroll) scrollTop = Math.max(0, scrollTop - (oldHeight - body.scrollHeight));
    }
    start = previousBuffer.lastIndexOf('\n') + 1 - trimmed;
    // Only replace the unfinished line; completed lines keep their DOM and selection.
    body.lastElementChild?.remove();
  }
  renderedLogBody = body;
  renderedLogBuffer = logBuffer;
  const lines = toLogLines(logBuffer.slice(start));
  const fragment = document.createDocumentFragment();
  for (const line of lines) {
    fragment.appendChild(el('div', `models-log-line models-log-line--${classifyLogLine(line)}`, line));
  }
  if (!logBuffer) {
    fragment.replaceChildren();
    fragment.appendChild(el('div', 'models-log-empty', logSource
      ? 'Waiting for runtime output…'
      : 'Runtime output appears here when you load a model.'));
  }
  if (appending) body.appendChild(fragment);
  else body.replaceChildren(fragment);
  if (autoScroll) body.scrollTop = body.scrollHeight;
  else body.scrollTop = scrollTop;
}

function statusBar(serves: ServeRecord[]): HTMLElement {
  const running = serves.filter((s) => s.status === 'running');
  const starting = serves.filter((s) => s.status === 'starting');
  const unhealthy = serves.filter((s) => s.status === 'unhealthy');
  const crashed = getModelsState().serves.filter((s) => s.status === 'crashed');
  const isUp = running.length > 0 || unhealthy.length > 0;

  let tone: 'running' | 'starting' | 'unhealthy' | 'crashed' | 'stopped' = 'stopped';
  let label = 'Stopped';
  if (running.length) {
    tone = 'running';
    label = 'Healthy';
  } else if (starting.length || getModelsState().loads.some((load) => !load.error)) {
    tone = 'starting';
    label = 'Starting';
  } else if (unhealthy.length) {
    tone = 'unhealthy';
    label = 'Unhealthy';
  } else if (crashed.length) {
    tone = 'crashed';
    label = 'Crashed';
  }

  const bar = el('header', 'models-status-bar models-workspace-heading');
  bar.dataset.state = tone;
  const main = el('div', 'models-workspace-heading__main');
  main.append(
    el('p', 'models-workspace-heading__eyebrow', 'Local inference'),
    el('h2', 'models-workspace-heading__title', 'Local server'),
    el('p', 'models-workspace-heading__description', 'Manage the models serving your workspace.'),
  );
  const actions = el('div', 'models-workspace-heading__actions');
  if (isUp) {
    const stop = textButton('Stop all', () => {
      stop.disabled = true;
      void Promise.all([...running, ...unhealthy].map((s) => unloadServe(s.id)))
        .catch((err: unknown) => {
          setStatus('err', err instanceof Error ? err.message : 'Could not stop the server');
        })
        .finally(() => {
          stop.disabled = false;
        });
    });
    stop.prepend(icon('stop'));
    actions.appendChild(stop);
  }
  const state = el('div', 'models-status-bar__state');
  const labelEl = el('span', 'models-status-bar__label', label);
  labelEl.setAttribute('role', 'status');
  labelEl.prepend(el('span', `models-dot models-dot--${tone}`));
  state.appendChild(labelEl);
  state.appendChild(
      el(
        'p',
        'models-status-bar__hint',
        running.length ? `${running.length} ${running.length === 1 ? 'model' : 'models'} available for requests`
          : starting.length || getModelsState().loads.some((load) => !load.error) ? 'Preparing model weights and context'
          : unhealthy.length ? 'A runtime needs attention below'
          : crashed.length
          ? 'The runtime exited. Try again with the suggested settings, or load another model from My Models.'
          : 'Load a model to start serving.',
      ),
  );

  const loadBtn = textButton(
    'Load model',
    () => {
      void import('../models-page').then((m) => m.openModels('installed'));
    },
    'primary',
  );
  loadBtn.prepend(icon('plus-small'));
  actions.prepend(loadBtn);
  bar.append(main, actions, state);
  return bar;
}

function connectionServe(serves: ServeRecord[]): ServeRecord | undefined {
  const inspected = getInspectedServe();
  return serves.find((row) => row.id === inspected?.id && row.status === 'running')
    ?? serves.find((row) => row.status === 'running');
}

function connectionBlock(serves: ServeRecord[]): HTMLElement {
  const block = el('section', 'models-server-connection');
  block.setAttribute('aria-label', 'Server connection');
  const serve = connectionServe(serves);
  block.dataset.serveId = serve?.id ?? '';
  block.appendChild(el('h3', 'models-server-section-title', 'Connection'));
  if (serve) {
    const fields = el('dl', 'models-server-connection__fields');
    for (const [name, field] of [
      ['Base URL', copyField(`${serve.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1`, 'Copy server URL')],
      ['Model id', copyField(serve.modelLabel, 'Copy connection model identifier')],
      ['Endpoints', endpointsControl(serve.baseUrl.replace(/\/v1\/?$/, ''))],
    ] as const) {
      const cell = el('dd');
      cell.append(field);
      fields.append(el('dt', undefined, name), cell);
    }
    block.append(fields);
  } else {
    block.appendChild(el('p', 'models-server-connection__note', 'Connection details appear when a model is ready.'));
    block.appendChild(endpointsControl(null));
  }
  return block;
}

/** `CSS.escape` with a fallback — happy-dom and older runtimes may omit it. */
function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** "~12s left" for a predicted remainder. */
function formatEta(etaMs: number | null): string | null {
  if (etaMs == null || !Number.isFinite(etaMs) || etaMs <= 0) return null;
  const seconds = Math.round(etaMs / 1000);
  if (seconds < 1) return null;
  if (seconds < 60) return `~${seconds}s left`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `~${minutes}m ${rest}s left` : `~${minutes}m left`;
}

/** Spawning starts at a modelled 0. */
function shownLoadPercent(load: LoadProgress): number | null {
  return load.percent != null && load.percent > 0 ? Math.round(load.percent) : null;
}

function loadChipLabel(load: LoadProgress): string {
  if (load.error) return 'Failed';
  const percent = shownLoadPercent(load);
  return percent != null ? `Loading ${percent}%` : 'Loading';
}

function loadMetaText(load: LoadProgress): string {
  const parts = [load.phase, formatElapsed(load.startedAt)];
  const eta = formatEta(load.etaMs);
  if (eta) parts.push(eta);
  return parts.join(' · ');
}

/** Update percent / phase / bar on an existing loading card without replacing it. */
function applyLoadProgress(
  card: HTMLElement,
  load: LoadProgress,
  serve: ServeRecord | undefined,
): void {
  const label = card.querySelector('.models-loaded__state-label');
  if (label) {
    const next = loadChipLabel(load);
    if (label.textContent !== next) label.textContent = next;
  }

  const name = card.querySelector('.models-loaded__name');
  if (name && serve?.modelLabel && name.textContent !== serve.modelLabel) {
    name.textContent = serve.modelLabel;
  }

  const meta = card.querySelector('.models-loaded__meta');
  if (meta) {
    const next = loadMetaText(load);
    if (meta.textContent !== next) meta.textContent = next;
  }

  const fill = card.querySelector('.models-progress__fill') as HTMLElement | null;
  if (!fill) return;
  const percent = shownLoadPercent(load);
  if (percent != null) {
    fill.classList.remove('is-indeterminate');
    const progress = String(Math.min(100, percent) / 100);
    if (fill.style.getPropertyValue('--progress') !== progress) {
      fill.style.setProperty('--progress', progress);
    }
  } else if (!fill.classList.contains('is-indeterminate')) {
    fill.classList.add('is-indeterminate');
    fill.style.removeProperty('--progress');
  }
}

/** True when every in-flight load already has a card we can patch. */
function tryPatchInFlightLoads(
  host: HTMLElement,
  loads: LoadProgress[],
  serves: ServeRecord[],
): boolean {
  if (!loads.length || loads.some((entry) => entry.error)) return false;
  const list = host.querySelector('.models-loaded-list');
  if (!list) return false;
  const existing = list.querySelectorAll('.models-loaded.is-loading');
  if (existing.length !== loads.length) return false;
  for (const load of loads) {
    const card = list.querySelector(
      `.models-loaded.is-loading[data-serve-id="${cssEscape(load.serveId)}"]`,
    );
    if (!card) return false;
  }
  for (const load of loads) {
    const card = list.querySelector(
      `.models-loaded.is-loading[data-serve-id="${cssEscape(load.serveId)}"]`,
    ) as HTMLElement;
    applyLoadProgress(
      card,
      load,
      serves.find((row) => row.id === load.serveId),
    );
  }
  return true;
}

/** Local Server cards open the inspector by serve id. */
function makeServeCardSelectable(card: HTMLElement, serveId: string): void {
  card.classList.add('is-selectable');
  card.tabIndex = 0;
  card.querySelector('.models-loaded__actions')?.prepend(iconButton('settings-sliders', 'Inspect model runtime', () => showServeInInspector(serveId), 'models-runtime-inspect'));
  const select = (): void => {
    bindLogStream(getModelsState().serves.find((serve) => serve.id === serveId) ?? null);
    if (usesGraphiteModels()) selectServe(serveId);
    else showServeInInspector(serveId);
    render();
    renderLogBody();
  };
  if (getInspectedServe()?.id === serveId) card.classList.add('is-selected');
  card.addEventListener('click', (event) => {
    if ((event.target as HTMLElement).closest('button, a, input, select, details')) return;
    select();
  });
  card.addEventListener('keydown', (event) => {
    if (event.target !== card || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    select();
  });
}

function loadingCard(load: LoadProgress, serve: ServeRecord | undefined): HTMLElement {
  const card = el('article', 'models-loaded is-loading');
  card.dataset.serveId = load.serveId;

  const head = el('div', 'models-loaded__head');
  const stateChip = el('span', 'models-loaded__state');
  if (load.error) {
    stateChip.classList.add('is-error');
    stateChip.textContent = 'Failed';
  } else {
    const spinner = el('span', 'models-spinner');
    spinner.setAttribute('aria-hidden', 'true');
    stateChip.append(el('span', 'models-loaded__state-label', loadChipLabel(load)), spinner);
  }
  head.appendChild(stateChip);
  head.appendChild(el('span', 'models-loaded__name', serve?.modelLabel ?? 'Model'));

  const actions = el('div', 'models-loaded__actions');
  if (load.error) {
    if (serve && isRetryableServeStatus(serve.status)) {
      actions.appendChild(
        textButton(
          retryLabelForServe(serve),
          () => {
            void retryServe(serve).catch((err: unknown) => {
              setStatus('err', err instanceof Error ? err.message : 'Retry failed');
            });
          },
          'primary',
        ),
      );
    }
    actions.appendChild(
      textButton('Clear', () => {
        void unloadServe(load.serveId).catch((err: unknown) => {
          setStatus('err', err instanceof Error ? err.message : 'Clear failed');
        });
      }),
    );
  } else {
    actions.appendChild(
      textButton('Cancel', () => {
        void unloadServe(load.serveId).catch((err: unknown) => {
          setStatus('err', err instanceof Error ? err.message : 'Cancel failed');
        });
      }),
    );
  }
  head.appendChild(actions);
  card.appendChild(head);

  if (load.error) {
    const failure = serve ? serveFailureBlock(serve) : null;
    if (failure) card.appendChild(failure);
    else card.appendChild(el('p', 'models-loaded__meta', load.error));
  } else {
    card.appendChild(el('p', 'models-loaded__meta', loadMetaText(load)));
  }

  if (!load.error) {
    const track = el('div', 'models-progress');
    const fill = el('div', 'models-progress__fill');
    const percent = shownLoadPercent(load);
    if (percent != null) {
      fill.style.setProperty('--progress', String(Math.min(100, percent) / 100));
    } else {
      fill.classList.add('is-indeterminate');
    }
    track.appendChild(fill);
    card.appendChild(track);
  }
  makeServeCardSelectable(card, serve?.id ?? load.serveId);
  return card;
}

/** One chip per working slot, Ready when idle, plus queue depth when the host is deferring requests. */
function activityChips(activity: ServeActivity | undefined): HTMLElement[] {
  return serveActivityChipLabels(activity, getInFlightPromptOverlay()).map((label) => {
    const queued = /\bqueued$/i.test(label);
    const ready = /^Ready/i.test(label);
    const chipEl = el(
      'span',
      `models-loaded__state${queued ? ' is-queued' : ready ? ' is-ready' : ' is-busy'}`,
      label,
    );
    if (!queued && !ready) {
      chipEl.appendChild(el('span', 'models-spinner'));
    }
    return chipEl;
  });
}

function loadedCard(serve: ServeRecord): HTMLElement {
  const card = el('article', 'models-loaded');
  card.dataset.serveId = serve.id;
  const overlay = getInFlightPromptOverlay();
  const activity = activityForLoadedServe(
    serve,
    getModelsState().activity.get(serve.id),
    overlay,
  );

  const head = el('div', 'models-loaded__head');
  const dot = el('span', 'models-dot models-dot--running models-loaded__live-dot');
  dot.setAttribute('aria-hidden', 'true');
  head.append(dot);
  for (const chipEl of activityChips(activity)) head.appendChild(chipEl);
  head.appendChild(el('span', 'models-loaded__name', serve.modelLabel));

  const actions = el('div', 'models-loaded__actions');
  const copyId = iconButton('copy', 'Copy model identifier', (): void => {
    void copyText(serve.modelLabel, copyId);
  });
  const copyCurl = iconButton('code-simple', 'Copy a cURL request', (): void => {
    const curl = [
      `curl ${serve.baseUrl}/v1/chat/completions \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '{"model":"${serve.modelLabel}","messages":[{"role":"user","content":"Hello"}]}'`,
    ].join('\n');
    void copyText(curl, copyCurl);
  });
  actions.append(
    copyId,
    copyCurl,
    textButton(
      'Eject',
      () => {
        void unloadServe(serve.id).catch((err: unknown) => {
          setStatus('err', err instanceof Error ? err.message : 'Eject failed');
        });
      },
      'danger',
    ),
  );
  head.appendChild(actions);
  card.appendChild(head);

  card.appendChild(loadedFacts(serve));
  const telemetry = createRuntimeTelemetry();
  telemetryByCard.set(card, telemetry);
  telemetry.update(activity, overlay);
  card.append(telemetry.element);

  if (activity?.mtplx) {
    const details = el('details', 'models-advanced');
    details.append(el('summary', 'models-advanced__summary', 'MTPLX performance details'));
    details.append(el('pre', 'models-muted', performanceDetails(activity)));
    details.addEventListener('click', (event) => event.stopPropagation());
    card.append(details);
  }

  card.appendChild(copyField(serve.baseUrl, 'Copy base URL'));

  makeServeCardSelectable(card, serve.id);
  return card;
}

/** Static facts about the serve. Live figures belong to the telemetry block, not here. */
function loadedFacts(serve: ServeRecord): HTMLElement {
  const meta = el('div', 'models-loaded__facts');
  const runtime = runtimeDisplayName(serve.runtime);
  const facts = [serve.runtime === 'mtplx' && serve.mtplxVersion ? `${runtime} ${serve.mtplxVersion}` : runtime];
  if (serve.runtime === 'mtplx') facts.push(mtplxHostLabel(serve));
  const settings = serve.llamaSettings as
    | { ctx?: number; parallel?: number; spec_type?: string }
    | null;
  const context = serve.mtplxSettings?.context_window ?? settings?.ctx ?? serve.mlxSettings?.contextLength;
  if (context) facts.push(`${formatCount(context)} context`);
  if (serve.mtplxSettings?.depth) facts.push(`MTP depth ${serve.mtplxSettings.depth}`);
  if (settings?.parallel) facts.push(`${settings.parallel} parallel`);
  if (settings?.spec_type && settings.spec_type !== 'none') facts.push(settings.spec_type);
  facts.push(`port ${serve.port}`, `up ${formatElapsed(serve.startedAt)}`);
  meta.append(...facts.map((fact) => el('span', 'models-loaded__fact', fact)));
  return meta;
}

function performanceDetails(activity: ServeActivity): string {
  const metrics = activity.mtplx?.latest;
  return JSON.stringify({
    accepted_by_depth: metrics?.accepted_by_depth,
    drafted_by_depth: metrics?.drafted_by_depth,
    mean_accept_probability_by_depth: metrics?.mean_accept_probability_by_depth,
    memory_plan: activity.mtplx?.memoryPlan,
    session_bank: activity.mtplx?.sessionBank,
    warmup: activity.mtplx?.warmup,
    degradation: activity.mtplx?.degradation,
  }, null, 2);
}

/** Keep buttons, disclosures and busy spinners mounted through telemetry ticks. */
function patchLoadedCard(card: HTMLElement, serve: ServeRecord): void {
  const overlay = getInFlightPromptOverlay();
  const activity = activityForLoadedServe(serve, getModelsState().activity.get(serve.id), overlay);
  const head = card.querySelector('.models-loaded__head')!;
  const existing = Array.from(head.querySelectorAll<HTMLElement>('.models-loaded__state'));
  const next = activityChips(activity);
  next.forEach((chipEl, index) => {
    const current = existing[index];
    if (!current) head.insertBefore(chipEl, head.querySelector('.models-loaded__name'));
    else if (current.className !== chipEl.className) current.replaceWith(chipEl);
    else if (current.firstChild?.textContent !== chipEl.firstChild?.textContent) {
      current.firstChild!.textContent = chipEl.firstChild!.textContent;
    }
  });
  existing.slice(next.length).forEach((chipEl) => chipEl.remove());

  const facts = card.querySelector('.models-loaded__facts')!;
  const nextFacts = loadedFacts(serve);
  const factChips = Array.from(nextFacts.children);
  factChips.forEach((chipEl, index) => {
    const current = facts.children[index];
    if (!current) facts.appendChild(chipEl);
    else if (current.textContent !== chipEl.textContent) current.textContent = chipEl.textContent;
  });
  while (facts.children.length > factChips.length) facts.lastElementChild!.remove();
  const details = card.querySelector('details pre');
  const text = activity?.mtplx ? performanceDetails(activity) : '';
  if (details && details.textContent !== text) details.textContent = text;
  telemetryByCard.get(card)?.update(activity, overlay);
}

/** Crashed / unhealthy / error — distinct from Stopped (user eject) and load Failed. */
function attentionCard(serve: ServeRecord): HTMLElement {
  const card = el('article', `models-loaded is-${serve.status}`);
  card.dataset.serveId = serve.id;
  const head = el('div', 'models-loaded__head');
  const toneClass =
    serve.status === 'unhealthy'
      ? 'is-unhealthy'
      : serve.status === 'crashed'
        ? 'is-crashed'
        : 'is-error';
  head.appendChild(el('span', `models-loaded__state ${toneClass}`, serveStatusLabel(serve.status)));
  head.appendChild(el('span', 'models-loaded__name', serve.modelLabel));

  const actions = el('div', 'models-loaded__actions');
  if (isRetryableServeStatus(serve.status)) {
    actions.appendChild(
      textButton(
        retryLabelForServe(serve),
        () => {
          void retryServe(serve).catch((err: unknown) => {
            setStatus('err', err instanceof Error ? err.message : 'Retry failed');
          });
        },
        'primary',
      ),
    );
  }
  if (serve.status === 'error' || serve.status === 'crashed') {
    actions.appendChild(
      textButton('Clear', () => {
        void unloadServe(serve.id).catch((err: unknown) => {
          setStatus('err', err instanceof Error ? err.message : 'Clear failed');
        });
      }),
    );
  } else if (serve.status === 'unhealthy') {
    actions.appendChild(
      textButton(
        'Eject',
        () => {
          void unloadServe(serve.id).catch((err: unknown) => {
            setStatus('err', err instanceof Error ? err.message : 'Eject failed');
          });
        },
        'danger',
      ),
    );
  }
  head.appendChild(actions);
  card.appendChild(head);

  const failure = serveFailureBlock(serve);
  if (failure) {
    card.appendChild(failure);
  } else {
    const bits: string[] = [serve.runtime];
    if (serve.exitCode != null) bits.push(`exit ${serve.exitCode}`);
    if (serve.failure?.code && serve.failure.code !== 'unknown') bits.push(serve.failure.code);
    if (serve.error) bits.push(serve.error);
    card.appendChild(el('p', 'models-loaded__meta', bits.join(' · ')));
  }

  makeServeCardSelectable(card, serve.id);
  return card;
}

function endpointsControl(baseUrl: string | null): HTMLElement {
  const control = el('div', 'models-endpoints');
  const button = el('button', 'models-btn', 'Endpoints');
  button.type = 'button';
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', 'modelsEndpointsPopover');

  const popover = el('div', 'models-endpoints__popover');
  popover.id = 'modelsEndpointsPopover';
  popover.popover = 'auto';
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-label', 'Supported endpoints');
  button.popoverTargetElement = popover;

  const position = (): void => {
    const bounds = button.getBoundingClientRect();
    const width = popover.offsetWidth || Math.min(560, window.innerWidth - 16);
    const height = popover.offsetHeight;
    popover.style.left = `${Math.max(8, Math.min(bounds.right - width, window.innerWidth - width - 8))}px`;
    popover.style.top = `${Math.max(8, Math.min(bounds.bottom + 8, window.innerHeight - height - 8))}px`;
  };
  popover.addEventListener('beforetoggle', position);
  popover.addEventListener('toggle', () => {
    const open = popover.matches(':popover-open');
    button.setAttribute('aria-expanded', String(open));
    if (open) position();
  });

  const head = el('header', 'models-endpoints__head');
  head.append(
    el('h3', 'models-block__label', 'Supported endpoints'),
    el('span', 'models-endpoints__count', `${ENDPOINTS.length} routes`),
  );
  popover.appendChild(head);

  const list = el('div', 'models-endpoints__list');
  for (const endpoint of ENDPOINTS) {
    const row = el('div', 'models-endpoint');
    row.append(
      el('span', `models-endpoint__method models-endpoint__method--${endpoint.method.toLowerCase()}`, endpoint.method),
      el('span', 'models-endpoint__path', endpoint.path),
      el('span', 'models-endpoint__note', endpoint.note),
    );
    if (baseUrl) {
      row.appendChild(
        iconButton('copy', `Copy ${endpoint.path} URL`, () => {
          void copyText(`${baseUrl}${endpoint.path}`);
        }),
      );
    }
    list.appendChild(row);
  }
  popover.appendChild(list);
  control.append(button, popover);
  return control;
}

function paintRuntimeSnapshot(host: HTMLElement, serve: ServeRecord | null): void {
  if (!serve) {
    host.textContent = 'Select a loaded model to see its launch settings.';
    return;
  }
  const pairs: Array<[string, unknown]> = [
    ['Runtime', serve.runtime], ['Model', serve.modelLabel], ['Port', serve.port],
    ['Server owner', serve.runtime === 'mtplx' ? mtplxHostLabel(serve) : undefined], ['Runtime version', serve.mtplxVersion],
    ['Context', serve.llamaSettings?.ctx ?? serve.mlxSettings?.contextLength ?? serve.mtplxSettings?.context_window],
    ['Parallel slots', serve.llamaSettings?.parallel], ['GPU layers', serve.llamaSettings?.n_gpu_layers],
    ['Cache type', serve.llamaSettings?.cache_type], ['Flash attention', serve.llamaSettings?.flash_attn],
  ];
  host.textContent = pairs.flatMap(([label, value]) =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? [`${label}  ${value}`] : []).join('\n');
}

function logsBlock(serves: ServeRecord[]): HTMLElement {
  const block = el('section', 'models-logs');

  const head = el('header', 'models-logs__head');
  head.append(icon('square-terminal'), el('h3', 'models-server-section-title', 'Runtime log'));

  if (serves.length > 1) {
    const select = el('select', 'models-select') as HTMLSelectElement;
    select.setAttribute('aria-label', 'Log source');
    for (const serve of serves) {
      const option = el('option', undefined, serve.modelLabel) as HTMLOptionElement;
      option.value = serve.id;
      if (serve.id === logSource) option.selected = true;
      select.appendChild(option);
    }
    select.addEventListener('change', () => {
      bindLogStream(getModelsState().serves.find((s) => s.id === select.value) ?? null);
    });
    head.appendChild(select);
  }

  const controls = el('div', 'models-logs__controls');
  const scrollBtn = iconButton('angle-small-down', 'Follow new output', () => {
    autoScroll = !autoScroll;
    scrollBtn.classList.toggle('is-active', autoScroll);
    scrollBtn.setAttribute('aria-pressed', String(autoScroll));
    if (autoScroll) {
      renderLogBody();
      const body = document.getElementById('modelsLogBody');
      if (body) body.scrollTop = body.scrollHeight;
    }
  });
  scrollBtn.classList.toggle('is-active', autoScroll);
  scrollBtn.setAttribute('aria-pressed', String(autoScroll));
  const copy = iconButton('copy', 'Copy recent log', () => void copyText(logBuffer));
  const clear = iconButton('broom', 'Clear view', () => {
    logBuffer = '';
    renderLogBody();
  });
  copy.append(el('span', 'models-logs__control-label', 'Copy recent log'));
  clear.append(el('span', 'models-logs__control-label', 'Clear view'));
  controls.append(copy, clear, scrollBtn);
  head.appendChild(controls);
  block.appendChild(head);

  const body = el('pre', 'models-logs__body');
  body.id = 'modelsLogBody';
  body.setAttribute('role', 'log');
  body.setAttribute('aria-label', 'Runtime log output');
  body.tabIndex = 0;
  block.appendChild(body);
  const snapshot = el('details', 'models-runtime-snapshot');
  const snapshotBody = el('pre', 'models-runtime-snapshot__body');
  paintRuntimeSnapshot(snapshotBody, preferredLogServe(serves) ?? null);
  snapshot.append(el('summary', undefined, 'Runtime snapshot'), snapshotBody);
  block.append(snapshot);
  return block;
}

/** Redraw Local Server from store state. */
export function render(): void {
  const host = mount();
  if (!host) return;

  const state = getModelsState();
  host.classList.add('models-server');
  const nextKey = JSON.stringify({
    serves: state.serves.map((serve) => ({
      id: serve.id,
      status: serve.status,
      runtime: serve.runtime,
      ownership: serve.ownership,
      mtplxHost: serve.mtplxHost,
      mtplxVersion: serve.mtplxVersion,
      modelLabel: serve.modelLabel,
      modelPath: serve.modelPath,
      port: serve.port,
      baseUrl: serve.baseUrl,
      startedAt: serve.startedAt,
      llamaSettings: serve.llamaSettings,
      mlxSettings: serve.mlxSettings,
      mtplxSettings: serve.mtplxSettings,
      error: serve.error,
      exitCode: serve.exitCode,
      failure: serve.failure,
      performanceDetails: Boolean(state.activity.get(serve.id)?.mtplx),
    })),
    loads: state.loads.map((load) => [load.serveId, load.error]),
  });
  if (renderedHost === host && host.childElementCount && structureKey === nextKey) {
    tryPatchInFlightLoads(host, state.loads, state.serves);
    for (const serve of runningServes().filter((row) => row.status === 'running')) {
      const card = host.querySelector<HTMLElement>(`.models-loaded[data-serve-id="${cssEscape(serve.id)}"]`);
      if (card) patchLoadedCard(card, serve);
    }
    for (const card of host.querySelectorAll<HTMLElement>('.models-loaded[data-serve-id]')) {
      card.classList.toggle('is-selected', card.dataset.serveId === state.selectedServeId);
    }
    const connection = host.querySelector<HTMLElement>('.models-server-connection');
    if (connection && connection.dataset.serveId !== (connectionServe(runningServes())?.id ?? '')) {
      connection.replaceWith(connectionBlock(runningServes()));
    }
    bindLogStream(preferredLogServe(dedupeServes([...runningServes(), ...attentionServes()])) ?? null);
    return;
  }
  renderedHost = host;
  structureKey = nextKey;

  const serves = runningServes();
  const running = serves.filter((s) => s.status === 'running');
  const attention = attentionServes();
  const loadIds = new Set(state.loads.map((l) => l.serveId));
  const endpointsOpen = host.querySelector('.models-endpoints__popover:popover-open') != null;
  const snapshotOpen = host.querySelector<HTMLDetailsElement>('.models-runtime-snapshot')?.open ?? false;
  const focusedEndpoint = host.querySelector('.models-endpoints button:focus');
  const endpointFocus = focusedEndpoint?.getAttribute('aria-label') ?? focusedEndpoint?.textContent;

  const fragment = document.createDocumentFragment();
  fragment.appendChild(statusBar(serves));

  const dashboard = el('div', 'models-server-dashboard');
  const loadedBlock = el('section', 'models-block models-server-sessions');
  const sessionsHead = el('header', 'models-server-sessions__head');
  sessionsHead.append(
    el('h3', 'models-server-section-title', 'Sessions'),
    el('span', 'models-server-sessions__hint', 'Select a model to inspect its settings and log'),
  );
  loadedBlock.appendChild(sessionsHead);
  const list = el('div', 'models-loaded-list');

  for (const load of state.loads) {
    list.appendChild(loadingCard(load, state.serves.find((s) => s.id === load.serveId)));
  }
  for (const serve of running) {
    list.appendChild(loadedCard(serve));
  }
  for (const serve of attention) {
    if (serve.status === 'error' && loadIds.has(serve.id)) continue;
    if (
      serves.some(
        (s) => isLiveServeStatus(s.status) && s.modelPath === serve.modelPath && s.id !== serve.id,
      )
    ) {
      continue;
    }
    list.appendChild(attentionCard(serve));
  }

  if (!list.childElementCount) {
    const empty = el('div', 'models-server-stopped');
    empty.append(el('strong', undefined, 'No model is running on this device'), el('p', undefined, 'Load a local model to serve chats and OpenAI-compatible requests from Minnow.'));
    const actions = el('div', 'models-server-stopped__actions');
    actions.append(
      textButton('My models', () => void import('../models-page').then((m) => m.openModels('installed'))),
      textButton('Discover models', () => void import('../models-page').then((m) => m.openModels('recommend'))),
    );
    empty.append(actions);
    list.append(empty);
  }
  loadedBlock.appendChild(list);
  dashboard.append(loadedBlock, connectionBlock(serves));
  fragment.appendChild(dashboard);

  const logServes = dedupeServes([...serves, ...attention]);
  fragment.appendChild(logsBlock(logServes));

  host.replaceChildren(fragment);
  if (snapshotOpen) {
    const snapshot = host.querySelector<HTMLDetailsElement>('.models-runtime-snapshot');
    if (snapshot) snapshot.open = true;
  }
  if (endpointsOpen) {
    host.querySelector<HTMLElement>('.models-endpoints__popover')?.showPopover();
    if (endpointFocus) {
      const copyButton = Array.from(host.querySelectorAll<HTMLButtonElement>('.models-endpoints button'))
        .find((button) => (button.getAttribute('aria-label') ?? button.textContent) === endpointFocus);
      copyButton?.focus();
    }
  }

  bindLogStream(preferredLogServe(logServes) ?? null);
  renderLogBody();
}

/** Mount Local Server (idempotent). */
export function mountServerSection(): void {
  if (!storeUnsub) {
    storeUnsub = subscribeModelsStore(() => {
      if (isActive()) render();
    });
  }
  if (!overlayUnsub) {
    overlayUnsub = subscribeInFlightPromptOverlay(() => {
      if (isActive()) render();
    });
  }
  render();
  void refreshModels();

  if (elapsedTimer != null) window.clearInterval(elapsedTimer);
  elapsedTimer = window.setInterval(() => {
    if (!isActive()) return;
    if (!runningServes().length && !getModelsState().loads.length) return;
    render();
  }, 5_000);
}

/** Stop streaming when the app closes. */
export function teardownServerSection(): void {
  storeUnsub?.();
  storeUnsub = null;
  renderedHost = null;
  structureKey = '';
  renderedLogBody = null;
  renderedLogBuffer = null;
  logBuffer = '';
  document.getElementById('modelsLogBody')?.replaceChildren();
  mount()?.querySelector<HTMLElement>('.models-endpoints__popover:popover-open')?.hidePopover();
  logUnsub?.();
  logUnsub = null;
  logSource = null;
  logRunId = null;
  overlayUnsub?.();
  overlayUnsub = null;
  if (elapsedTimer != null) window.clearInterval(elapsedTimer);
  elapsedTimer = null;
}
