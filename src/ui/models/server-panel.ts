import { subscribeServeLog, type ServeRecord } from '../../models/api-client';
import { classifyLogLine, runtimeLogTail, toLogLines } from '../../models/serve-log';
import { isLiveServeStatus, isRetryableServeStatus, retryLabelForServe, serveStatusLabel } from '../../models/serve-status';
import { setStatus } from '../status';
import {
  copyField,
  copyText,
  el,
  formatElapsed,
  formatParams,
  icon,
  iconButton,
  textButton,
} from './dom';
import { showServeInInspector } from './inspector';
import { serveFailureBlock } from './serve-failure-view';
import {
  attentionServes,
  getModelsState,
  libraryModelForServe,
  refreshModels,
  retryServe,
  runningServes,
  selectServe,
  subscribeModelsStore,
  unloadServe,
  type LoadProgress,
} from './store';
import type { ServeActivity } from '../../models/api-client';
import { activityForLoadedServe } from '../../models/mlx-serve-activity';
import { mtplxHostLabel } from '../../models/mtplx-loaded-with';
import { runtimeDisplayName } from '../../models/runtime-names';
import {
  formatTokens,
  formatTokS,
  lastRequestFigures,
  occupancy,
  runtimeNow,
  sinceLoadFigures,
  type Occupancy,
  type RuntimeFigure,
  type SlotView,
} from '../../models/runtime-readout';
import {
  getInFlightPromptOverlay,
  subscribeInFlightPromptOverlay,
} from '../../models/in-flight-prompt';
import { createRuntimeTelemetry, forgetRuntimeTrace, formatAgo } from './runtime-telemetry';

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
/** Live patchers for the mounted structure; rebuilt with it. */
let tabPatchers = new Map<string, () => void>();
let detailPatcher: (() => void) | null = null;

/** One row in the session strip: a load in progress, a live serve, or one that needs attention. */
type SessionEntry =
  | { kind: 'loading'; id: string; load: LoadProgress; serve: ServeRecord | undefined }
  | { kind: 'running'; id: string; serve: ServeRecord }
  | { kind: 'attention'; id: string; serve: ServeRecord };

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

function sessionEntries(): SessionEntry[] {
  const state = getModelsState();
  const serves = runningServes();
  const entries: SessionEntry[] = [];
  const loadIds = new Set(state.loads.map((load) => load.serveId));
  for (const load of state.loads) {
    entries.push({ kind: 'loading', id: load.serveId, load, serve: state.serves.find((s) => s.id === load.serveId) });
  }
  for (const serve of serves) {
    if (serve.status === 'running' && !loadIds.has(serve.id)) entries.push({ kind: 'running', id: serve.id, serve });
  }
  for (const serve of attentionServes()) {
    if (loadIds.has(serve.id)) continue;
    // A newer serve of the same model supersedes an old failure.
    if (serves.some((s) => isLiveServeStatus(s.status) && s.modelPath === serve.modelPath && s.id !== serve.id)) continue;
    entries.push({ kind: 'attention', id: serve.id, serve });
  }
  return entries;
}

/** Sticky selection, else the first live model, else whatever is first. */
function selectedEntry(entries: SessionEntry[]): SessionEntry | undefined {
  const selected = getModelsState().selectedServeId;
  return entries.find((entry) => entry.id === selected)
    ?? entries.find((entry) => entry.kind === 'running')
    ?? entries[0];
}

function activityFor(serve: ServeRecord): ServeActivity | undefined {
  return activityForLoadedServe(serve, getModelsState().activity.get(serve.id), getInFlightPromptOverlay());
}

/** The log the pane should follow: the sticky source, else the selected session, else the first. */
function preferredLogServe(serves: ServeRecord[], selectedId: string | undefined): ServeRecord | undefined {
  return serves.find((s) => s.id === logSource) ?? serves.find((s) => s.id === selectedId) ?? serves[0];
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

/** `47m 03s`, `3h 12m`, `2d 4h`: precise while short, coarse once a model has been up a while. */
export function formatUptime(sinceMs: number, now = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - sinceMs) / 60_000);
  if (minutes < 60) return formatElapsed(sinceMs);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function setText(node: Element | null | undefined, text: string): void {
  if (node && node.textContent !== text) node.textContent = text;
}

function reportError(fallback: string): (err: unknown) => void {
  return (err) => setStatus('err', err instanceof Error ? err.message : fallback);
}

/* ------------------------------------------------------------------ header */

function statusBar(entries: SessionEntry[]): HTMLElement {
  const crashed = getModelsState().serves.filter((s) => s.status === 'crashed');
  const running = entries.filter((entry) => entry.kind === 'running');
  const loading = entries.filter((entry) => entry.kind === 'loading' && !entry.load.error);
  const unhealthy = entries.filter((entry) => entry.kind === 'attention' && entry.serve.status === 'unhealthy');

  let tone: 'running' | 'starting' | 'unhealthy' | 'crashed' | 'stopped' = 'stopped';
  let label = 'Stopped';
  let hint = 'Load a model to serve chats and OpenAI-compatible requests.';
  if (running.length) {
    tone = 'running';
    label = 'Serving';
    hint = `${running.length} ${running.length === 1 ? 'model' : 'models'} ready for requests`;
    if (loading.length) hint += ` · ${loading.length} loading`;
  } else if (loading.length) {
    tone = 'starting';
    label = 'Starting';
    hint = 'Preparing model weights and context';
  } else if (unhealthy.length) {
    tone = 'unhealthy';
    label = 'Unhealthy';
    hint = 'A runtime needs attention';
  } else if (crashed.length) {
    tone = 'crashed';
    label = 'Crashed';
    hint = 'The runtime exited. Retry with the suggested settings, or load another model.';
  }

  const bar = el('header', 'models-status-bar models-server-head');
  bar.dataset.state = tone;
  const title = el('div', 'models-server-head__title');
  const state = el('span', 'models-status-bar__label', label);
  state.setAttribute('role', 'status');
  state.prepend(el('span', `models-dot models-dot--${tone}`));
  title.append(el('h2', 'models-server-head__name', 'Local server'), state);

  const actions = el('div', 'models-server-head__actions');
  const live = entries.flatMap((entry) => entry.kind !== 'loading' && isLiveServeStatus(entry.serve.status) ? [entry.serve] : []);
  if (live.length > 1) {
    const stop = textButton('Stop all', () => {
      stop.disabled = true;
      void Promise.all(live.map((s) => unloadServe(s.id)))
        .catch(reportError('Could not stop the server'))
        .finally(() => { stop.disabled = false; });
    });
    stop.prepend(icon('stop'));
    actions.append(stop);
  }
  const loadBtn = textButton('Load model', () => {
    void import('../models-page').then((m) => m.openModels('installed'));
  }, running.length ? undefined : 'primary');
  loadBtn.prepend(icon('plus-small'));
  actions.append(loadBtn);

  bar.append(title, el('p', 'models-status-bar__hint', hint), actions);
  return bar;
}

/* ------------------------------------------------------------ session strip */

function entryName(entry: SessionEntry): string {
  return entry.serve?.modelLabel ?? 'Model';
}

/** `Loading 42%`, `Crashed`, `44.8 tok/s`, `Reading prompt`, `Ready`. */
function entryStatus(entry: SessionEntry): { tone: string; text: string } {
  if (entry.kind === 'loading') {
    if (entry.load.error) return { tone: 'error', text: 'Failed' };
    const percent = shownLoadPercent(entry.load);
    return { tone: 'loading', text: percent == null ? 'Loading' : `Loading ${percent}%` };
  }
  if (entry.kind === 'attention') {
    return { tone: entry.serve.status === 'unhealthy' ? 'warning' : 'error', text: serveStatusLabel(entry.serve.status) };
  }
  const now = runtimeNow(activityFor(entry.serve), getInFlightPromptOverlay());
  if (now.phase === 'idle') return { tone: activityFor(entry.serve)?.stale ? 'warning' : 'ready', text: now.label === 'Ready' ? 'Ready' : 'No response' };
  if (now.phase === 'prompt') {
    // A bare rate here would read as generation speed; prompt rates run far higher.
    const percent = now.progress == null ? null : Math.min(99, Math.floor(now.progress * 100));
    return { tone: 'busy', text: percent == null ? 'Reading prompt' : `Prompt ${percent}%` };
  }
  return { tone: 'busy', text: formatTokS(now.rate) ?? 'Generating' };
}

function sessionStrip(entries: SessionEntry[], selected: SessionEntry | undefined): HTMLElement {
  const strip = el('div', 'models-server-tabs');
  strip.setAttribute('role', 'tablist');
  strip.setAttribute('aria-label', 'Loaded models');
  for (const entry of entries) {
    const tab = el('button', 'models-server-tab');
    tab.type = 'button';
    tab.dataset.serveId = entry.id;
    tab.id = `modelsServerTab-${entry.id}`;
    tab.setAttribute('role', 'tab');
    const isSelected = entry.id === selected?.id;
    tab.setAttribute('aria-selected', String(isSelected));
    tab.setAttribute('aria-controls', 'modelsServerSession');
    tab.tabIndex = isSelected ? 0 : -1;
    const dot = el('span', 'models-server-tab__dot');
    dot.setAttribute('aria-hidden', 'true');
    const status = el('span', 'models-server-tab__status');
    tab.append(dot, el('span', 'models-server-tab__name', entryName(entry)), status);
    const patch = (): void => {
      const next = entryStatus(entry);
      tab.dataset.tone = next.tone;
      setText(status, next.text);
    };
    patch();
    tabPatchers.set(entry.id, patch);
    tab.addEventListener('click', () => chooseSession(entry.id));
    strip.append(tab);
  }
  strip.addEventListener('keydown', (event) => {
    const tabs = Array.from(strip.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    const next = event.key === 'ArrowRight' ? tabs[(index + 1) % tabs.length]
      : event.key === 'ArrowLeft' ? tabs[(index - 1 + tabs.length) % tabs.length]
        : event.key === 'Home' ? tabs[0]
          : event.key === 'End' ? tabs.at(-1)
            : undefined;
    if (!next) return;
    event.preventDefault();
    chooseSession(next.dataset.serveId ?? '');
    mount()?.querySelector<HTMLElement>(`.models-server-tab[data-serve-id="${cssEscape(next.dataset.serveId ?? '')}"]`)?.focus();
  });
  return strip;
}

function chooseSession(serveId: string): void {
  if (!serveId) return;
  const serve = getModelsState().serves.find((row) => row.id === serveId);
  if (serve) bindLogStream(serve);
  selectServe(serveId);
  render();
}

/* --------------------------------------------------------- loading session */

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

function loadingBody(entry: Extract<SessionEntry, { kind: 'loading' }>): { element: HTMLElement; patch: () => void } {
  const { load, serve } = entry;
  const body = el('div', 'models-session__loading');
  if (load.error) {
    const failure = serve ? serveFailureBlock(serve) : null;
    body.append(failure ?? el('p', 'models-session__note', load.error));
    return { element: body, patch: () => {} };
  }
  const head = el('div', 'models-session__load-head');
  const spinner = el('span', 'models-spinner');
  spinner.setAttribute('aria-hidden', 'true');
  const label = el('span', 'models-session__load-label', loadChipLabel(load));
  label.setAttribute('role', 'status');
  const meta = el('span', 'models-session__load-meta', loadMetaText(load));
  head.append(spinner, label, meta);
  const track = el('div', 'models-progress');
  const fill = el('div', 'models-progress__fill');
  track.append(fill);
  body.append(head, track);
  const patch = (): void => {
    const current = getModelsState().loads.find((row) => row.serveId === load.serveId) ?? load;
    setText(label, loadChipLabel(current));
    setText(meta, loadMetaText(current));
    const percent = shownLoadPercent(current);
    if (percent != null) {
      fill.classList.remove('is-indeterminate');
      const progress = String(Math.min(100, percent) / 100);
      if (fill.style.getPropertyValue('--progress') !== progress) fill.style.setProperty('--progress', progress);
    } else if (!fill.classList.contains('is-indeterminate')) {
      fill.classList.add('is-indeterminate');
      fill.style.removeProperty('--progress');
    }
  };
  patch();
  return { element: body, patch };
}

/* ------------------------------------------------------------ live session */

function slotRow(): { element: HTMLElement; paint: (slot: SlotView) => void } {
  const row = el('li', 'models-slot');
  const id = el('span', 'models-slot__id');
  const state = el('span', 'models-slot__state');
  const work = el('span', 'models-slot__work');
  const bar = el('span', 'models-slot__bar');
  bar.setAttribute('aria-hidden', 'true');
  const context = el('span', 'models-slot__context');
  row.append(id, state, work, bar, context);
  return {
    element: row,
    paint(slot) {
      row.dataset.state = slot.state;
      setText(id, String(slot.id));
      setText(state, slot.label);
      const rate = slot.rate != null ? formatTokS(slot.rate) : null;
      setText(work, [slot.work, rate].filter(Boolean).join(' · '));
      bar.hidden = slot.fill == null;
      if (slot.fill != null) bar.style.setProperty('--models-slot-fill', String(slot.fill));
      // A nearly full slot is about to shift or truncate context; worth a glance.
      row.toggleAttribute('data-near-full', slot.fill != null && slot.fill >= 0.9);
      const ctx = slot.contextSize
        ? `${formatTokens(slot.contextUsed ?? 0)} / ${formatTokens(slot.contextSize)}`
        : '';
      setText(context, ctx);
      context.title = slot.contextSize ? 'Tokens held in this slot’s context' : '';
      row.setAttribute('aria-label', [`Slot ${slot.id}`, slot.label, slot.work, rate, ctx && `context ${ctx}`].filter(Boolean).join(', '));
    },
  };
}

function slotsSection(): { element: HTMLElement; update: (view: Occupancy | null) => void } {
  const section = el('section', 'models-slots');
  section.setAttribute('aria-label', 'Slots');
  const head = el('header', 'models-session__section-head');
  const title = el('h4', 'models-session__section-title', 'Slots');
  const summary = el('span', 'models-slots__summary');
  head.append(title, summary);
  const list = el('ol', 'models-slots__list');
  section.append(head, list);
  const rows: Array<ReturnType<typeof slotRow>> = [];
  return {
    element: section,
    update(view) {
      section.hidden = !view;
      if (!view) return;
      setText(title, view.kind === 'slots' ? 'Slots' : 'Requests');
      setText(summary, view.summary);
      summary.classList.toggle('is-queued', view.queued > 0);
      const slots = view.kind === 'slots' ? view.slots : [];
      while (rows.length > slots.length) rows.pop()!.element.remove();
      slots.forEach((slot, index) => {
        let row = rows[index];
        if (!row) {
          row = slotRow();
          rows.push(row);
          list.append(row.element);
        }
        row.paint(slot);
      });
      list.hidden = !slots.length;
    },
  };
}

function figureList(): { element: HTMLElement; paint: (figures: RuntimeFigure[]) => void } {
  const list = el('dl', 'models-figures');
  return {
    element: list,
    paint(figures) {
      while (list.children.length > figures.length) list.lastElementChild!.remove();
      figures.forEach((figure, index) => {
        let row = list.children[index] as HTMLElement | undefined;
        if (!row) {
          row = el('div', 'models-figure');
          const value = el('dd');
          value.append(el('span', 'models-figure__value'), el('span', 'models-figure__note'));
          row.append(el('dt'), value);
          list.append(row);
        }
        setText(row.querySelector('dt'), figure.label);
        setText(row.querySelector('.models-figure__value'), figure.value);
        const note = row.querySelector<HTMLElement>('.models-figure__note')!;
        setText(note, figure.note ?? '');
        note.hidden = !figure.note;
      });
    },
  };
}

function requestsSection(serve: ServeRecord): { element: HTMLElement; update: (activity: ServeActivity | undefined) => void } {
  const section = el('section', 'models-requests');
  section.setAttribute('aria-label', 'Request figures');

  const last = el('div', 'models-requests__group');
  const lastHead = el('header', 'models-session__section-head');
  const lastWhen = el('span', 'models-requests__when');
  lastHead.append(el('h4', 'models-session__section-title', 'Last request'), lastWhen);
  const lastFigures = figureList();
  last.append(lastHead, lastFigures.element);

  const since = el('div', 'models-requests__group');
  const sinceHead = el('header', 'models-session__section-head');
  sinceHead.append(el('h4', 'models-session__section-title', 'Since load'), el('span', 'models-requests__when', `up ${formatUptime(serve.startedAt)}`));
  const sinceFigures = figureList();
  since.append(sinceHead, sinceFigures.element);

  const note = el('p', 'models-session__note');
  section.append(last, since, note);

  return {
    element: section,
    update(activity) {
      const lastSet = lastRequestFigures(activity);
      const sinceSet = sinceLoadFigures(activity);
      last.hidden = !lastSet;
      if (lastSet) {
        lastFigures.paint(lastSet.figures);
        setText(lastWhen, lastSet.finishedAt ? formatAgo(lastSet.finishedAt) : '');
      }
      since.hidden = !sinceSet;
      if (sinceSet) {
        sinceFigures.paint(sinceSet);
        setText(sinceHead.lastElementChild, `up ${formatUptime(serve.startedAt)}`);
      }
      let message = '';
      // Runtimes started before Minnow passed `--metrics` have no counters to read.
      if (serve.runtime === 'llama-cpp' && activity?.available && activity.totals == null) {
        message = 'Reload this model to see queue depth and average speeds since load.';
      } else if (!lastSet && !sinceSet && activity?.available) {
        message = 'Request figures appear after the first request.';
      }
      setText(note, message);
      note.hidden = !message;
      section.hidden = !activity?.available || serve.runtime === 'mlx-lm';
    },
  };
}

function launchRows(serve: ServeRecord, activity: ServeActivity | undefined): Array<[string, string]> {
  const settings = (serve.llamaSettings ?? {}) as Record<string, unknown>;
  const rows: Array<[string, string]> = [];
  const add = (label: string, value: unknown): void => {
    if (typeof value === 'number' && Number.isFinite(value)) rows.push([label, value.toLocaleString('en-US')]);
    else if (typeof value === 'string' && value.trim()) rows.push([label, value]);
    else if (typeof value === 'boolean') rows.push([label, value ? 'On' : 'Off']);
  };
  const slots = activity?.slots ?? [];
  const perSlot = slots.find((slot) => slot.contextSize)?.contextSize ?? null;
  const contextSetting = serve.mtplxSettings?.context_window ?? (settings.ctx as number | undefined) ?? serve.mlxSettings?.contextLength;
  if (perSlot && slots.length > 1) add('Context per slot', perSlot);
  else add('Context', perSlot ?? contextSetting);
  if (serve.runtime === 'llama-cpp') add('Parallel slots', slots.length || (settings.parallel as number | undefined));
  add('GPU layers', settings.n_gpu_layers);
  const k = settings.cache_type_k ?? settings.cache_type;
  const v = settings.cache_type_v ?? settings.cache_type;
  if (k || v) add('KV cache', k === v ? k : `K ${k ?? 'f16'} · V ${v ?? 'f16'}`);
  add('Flash attention', settings.flash_attn);
  if (settings.spec_type && settings.spec_type !== 'none') add('Speculative', settings.spec_type);
  add('Batch', settings.batch_size && settings.ubatch_size ? `${settings.batch_size} / ${settings.ubatch_size}` : settings.batch_size);
  add('Threads', settings.threads);
  if (serve.mtplxSettings?.depth) add('MTP depth', serve.mtplxSettings.depth);
  if (serve.runtime === 'mtplx') add('Server', mtplxHostLabel(serve));
  // Identifiers, not quantities: no thousands separators.
  add('Port', String(serve.port));
  if (serve.pid != null) add('Process', String(serve.pid));
  return rows;
}

function launchSection(serve: ServeRecord): { element: HTMLElement; update: (activity: ServeActivity | undefined) => void } {
  const section = el('section', 'models-launch');
  section.setAttribute('aria-label', 'Launch settings');
  const head = el('header', 'models-session__section-head');
  head.append(
    el('h4', 'models-session__section-title', 'Launch settings'),
    iconButton('settings-sliders', 'Inspect launch settings', () => showServeInInspector(serve.id), 'models-launch__inspect'),
  );
  const list = el('dl', 'models-launch__list');
  const path = el('p', 'models-launch__path', serve.modelPath.split(/[\\/]/).filter(Boolean).at(-1) ?? serve.modelPath);
  path.title = serve.modelPath;
  section.append(head, list, path);
  let shown = '';
  return {
    element: section,
    update(activity) {
      const rows = launchRows(serve, activity);
      const key = JSON.stringify(rows);
      if (key === shown) return;
      shown = key;
      list.replaceChildren(...rows.flatMap(([label, value]) => [el('dt', undefined, label), el('dd', undefined, value)]));
    },
  };
}

function connectionSection(serve: ServeRecord): HTMLElement {
  const block = el('section', 'models-server-connection');
  block.setAttribute('aria-label', 'Connection');
  block.dataset.serveId = serve.id;
  const root = serve.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  const head = el('header', 'models-session__section-head');
  head.append(el('h4', 'models-session__section-title', 'Connection'));
  const fields = el('dl', 'models-server-connection__fields');
  for (const [name, field] of [
    ['Base URL', copyField(`${root}/v1`, 'Copy server URL')],
    ['Model id', copyField(serve.modelLabel, 'Copy connection model identifier')],
  ] as const) {
    const cell = el('dd');
    cell.append(field);
    fields.append(el('dt', undefined, name), cell);
  }
  const actions = el('div', 'models-server-connection__actions');
  const curl = textButton('Copy cURL', () => {
    void copyText([
      `curl ${root}/v1/chat/completions \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '{"model":"${serve.modelLabel}","messages":[{"role":"user","content":"Hello"}]}'`,
    ].join('\n'), curl);
  });
  curl.prepend(icon('code-simple'));
  actions.append(endpointsControl(root), curl);
  block.append(head, fields, actions);
  return block;
}

function identityFacts(serve: ServeRecord | undefined): string[] {
  if (!serve) return [];
  const facts = [serve.runtime === 'mtplx' && serve.mtplxVersion ? `MTPLX ${serve.mtplxVersion}` : runtimeDisplayName(serve.runtime)];
  const model = libraryModelForServe(serve);
  if (model?.quant) facts.push(model.quant);
  if (model?.paramsB) facts.push(formatParams(model.paramsB));
  if (model?.sizeBytes) facts.push(`${(model.sizeBytes / 1e9).toFixed(1)} GB`);
  return facts;
}

function sessionHead(entry: SessionEntry): { element: HTMLElement; patch: () => void } {
  const serve = entry.serve;
  const head = el('header', 'models-session__head');
  const identity = el('div', 'models-session__identity');
  const name = el('h3', 'models-session__name', entryName(entry));
  name.title = entryName(entry);
  const facts = el('p', 'models-session__facts');
  for (const fact of identityFacts(serve)) facts.append(el('span', undefined, fact));
  const uptime = el('span', 'models-session__uptime');
  if (entry.kind === 'running') facts.append(uptime);
  identity.append(name, facts);

  const actions = el('div', 'models-session__actions');
  if (entry.kind === 'running') {
    const copyId = iconButton('copy', 'Copy model identifier', () => void copyText(entry.serve.modelLabel, copyId));
    actions.append(
      copyId,
      textButton('Eject', () => void unloadServe(entry.serve.id).catch(reportError('Eject failed')), 'danger'),
    );
  } else if (entry.kind === 'loading') {
    if (entry.load.error && serve && isRetryableServeStatus(serve.status)) {
      actions.append(textButton(retryLabelForServe(serve), () => void retryServe(serve).catch(reportError('Retry failed')), 'primary'));
    }
    actions.append(textButton(entry.load.error ? 'Clear' : 'Cancel', () => {
      void unloadServe(entry.load.serveId).catch(reportError(entry.load.error ? 'Clear failed' : 'Cancel failed'));
    }));
  } else {
    if (isRetryableServeStatus(entry.serve.status)) {
      actions.append(textButton(retryLabelForServe(entry.serve), () => void retryServe(entry.serve).catch(reportError('Retry failed')), 'primary'));
    }
    actions.append(entry.serve.status === 'unhealthy'
      ? textButton('Eject', () => void unloadServe(entry.serve.id).catch(reportError('Eject failed')), 'danger')
      : textButton('Clear', () => void unloadServe(entry.serve.id).catch(reportError('Clear failed'))));
  }
  head.append(identity, actions);
  const patch = (): void => {
    if (entry.kind === 'running') setText(uptime, `up ${formatUptime(entry.serve.startedAt)}`);
  };
  patch();
  return { element: head, patch };
}

function sessionDetail(entry: SessionEntry, tabbed: boolean): HTMLElement {
  const section = el('section', 'models-session');
  section.id = 'modelsServerSession';
  section.dataset.serveId = entry.id;
  section.dataset.kind = entry.kind;
  if (tabbed) {
    section.setAttribute('role', 'tabpanel');
    section.setAttribute('aria-labelledby', `modelsServerTab-${entry.id}`);
  } else {
    section.setAttribute('aria-label', entryName(entry));
  }
  const head = sessionHead(entry);
  section.append(head.element);

  if (entry.kind === 'loading') {
    const body = loadingBody(entry);
    section.append(body.element);
    detailPatcher = () => { head.patch(); body.patch(); };
    return section;
  }
  if (entry.kind === 'attention') {
    const failure = serveFailureBlock(entry.serve);
    if (failure) section.append(failure);
    else {
      const bits: string[] = [runtimeDisplayName(entry.serve.runtime)];
      if (entry.serve.exitCode != null) bits.push(`exit ${entry.serve.exitCode}`);
      if (entry.serve.failure?.code && entry.serve.failure.code !== 'unknown') bits.push(entry.serve.failure.code);
      if (entry.serve.error) bits.push(entry.serve.error);
      section.append(el('p', 'models-session__note', bits.join(' · ')));
    }
    detailPatcher = head.patch;
    return section;
  }

  const serve = entry.serve;
  const grid = el('div', 'models-session__grid');
  const primary = el('div', 'models-session__primary');
  const live = createRuntimeTelemetry(serve.id);
  const slots = slotsSection();
  const requests = requestsSection(serve);
  primary.append(live.element, slots.element, requests.element);

  let details: HTMLElement | null = null;
  let detailsText: HTMLElement | null = null;
  const side = el('aside', 'models-session__side');
  const launch = launchSection(serve);
  side.append(connectionSection(serve), launch.element);
  if (getModelsState().activity.get(serve.id)?.mtplx) {
    details = el('details', 'models-advanced');
    details.append(el('summary', 'models-advanced__summary', 'MTPLX performance details'));
    detailsText = el('pre', 'models-muted');
    details.append(detailsText);
    side.append(details);
  }
  grid.append(primary, side);
  section.append(grid);

  detailPatcher = () => {
    const overlay = getInFlightPromptOverlay();
    const activity = activityForLoadedServe(serve, getModelsState().activity.get(serve.id), overlay);
    head.patch();
    live.update(activity, overlay);
    slots.update(occupancy(activity));
    requests.update(activity);
    launch.update(activity);
    if (detailsText && activity?.mtplx) setText(detailsText, performanceDetails(activity));
  };
  detailPatcher();
  return section;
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

/* ---------------------------------------------------------------- empty */

function emptySession(): HTMLElement {
  const empty = el('section', 'models-server-empty');
  empty.append(
    el('h3', 'models-server-empty__title', 'No model is running'),
    el('p', undefined, 'Load a local model to serve your chats and agents. It also answers OpenAI-compatible requests from other tools on this machine.'),
  );
  const actions = el('div', 'models-server-empty__actions');
  actions.append(
    textButton('My models', () => void import('../models-page').then((m) => m.openModels('installed')), 'primary'),
    textButton('Discover models', () => void import('../models-page').then((m) => m.openModels('recommend'))),
  );
  empty.append(actions);
  return empty;
}

/** `CSS.escape` with a fallback — happy-dom and older runtimes may omit it. */
function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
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
  controls.append(copy, clear, scrollBtn);
  head.appendChild(controls);
  block.appendChild(head);

  const body = el('pre', 'models-logs__body');
  body.id = 'modelsLogBody';
  body.setAttribute('role', 'log');
  body.setAttribute('aria-label', 'Runtime log output');
  body.tabIndex = 0;
  block.appendChild(body);
  return block;
}

/* ---------------------------------------------------------------- render */

function serveKey(serve: ServeRecord | undefined): unknown {
  if (!serve) return null;
  return [
    serve.id, serve.status, serve.runtime, serve.ownership, serve.mtplxHost, serve.mtplxVersion,
    serve.modelLabel, serve.modelPath, serve.port, serve.baseUrl, serve.startedAt, serve.pid,
    serve.llamaSettings, serve.mlxSettings, serve.mtplxSettings, serve.error, serve.exitCode, serve.failure,
  ];
}

/** Redraw Local Server from store state; live ticks patch the mounted nodes. */
export function render(): void {
  const host = mount();
  if (!host) return;

  const state = getModelsState();
  host.classList.add('models-server');
  const entries = sessionEntries();
  const selected = selectedEntry(entries);
  const logServes = dedupeServes([...runningServes(), ...attentionServes()]);
  const nextKey = JSON.stringify({
    entries: entries.map((entry) => [entry.kind, entry.id, entry.kind === 'loading' ? entry.load.error : null, serveKey(entry.serve)]),
    selected: selected?.id ?? null,
    performanceDetails: selected?.kind === 'running' && Boolean(state.activity.get(selected.id)?.mtplx),
    library: selected?.serve ? libraryModelForServe(selected.serve)?.id ?? null : null,
    logs: logServes.map((serve) => [serve.id, serve.modelLabel]),
  });

  if (renderedHost === host && host.childElementCount && structureKey === nextKey) {
    for (const patch of tabPatchers.values()) patch();
    detailPatcher?.();
    bindLogStream(preferredLogServe(logServes, selected?.id) ?? null);
    return;
  }
  renderedHost = host;
  structureKey = nextKey;
  tabPatchers = new Map();
  detailPatcher = null;
  forgetRuntimeTrace(new Set(state.serves.map((serve) => serve.id)));

  const endpointsOpen = host.querySelector('.models-endpoints__popover:popover-open') != null;
  const detailsOpen = host.querySelector<HTMLDetailsElement>('.models-session details')?.open ?? false;
  const focusedTab = (document.activeElement as HTMLElement | null)?.closest?.('.models-server-tab') as HTMLElement | null;
  const focusedTabId = host.contains(focusedTab) ? focusedTab?.dataset.serveId : undefined;

  const fragment = document.createDocumentFragment();
  fragment.appendChild(statusBar(entries));

  const main = el('div', 'models-server-main');
  if (entries.length > 1) main.append(sessionStrip(entries, selected));
  main.append(selected ? sessionDetail(selected, entries.length > 1) : emptySession());
  fragment.appendChild(main);
  fragment.appendChild(logsBlock(logServes));

  host.replaceChildren(fragment);
  if (detailsOpen) {
    const details = host.querySelector<HTMLDetailsElement>('.models-session details');
    if (details) details.open = true;
  }
  if (endpointsOpen) host.querySelector<HTMLElement>('.models-endpoints__popover')?.showPopover();
  if (focusedTabId) host.querySelector<HTMLElement>(`.models-server-tab[data-serve-id="${cssEscape(focusedTabId)}"]`)?.focus();

  bindLogStream(preferredLogServe(logServes, selected?.id) ?? null);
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
  tabPatchers = new Map();
  detailPatcher = null;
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
