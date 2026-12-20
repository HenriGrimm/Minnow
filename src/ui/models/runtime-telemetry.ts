import type { ServeActivity } from '../../models/api-client';
import type { InFlightPromptOverlay } from '../../models/in-flight-prompt';
import { formatTokS, runtimeNow, type RuntimePhase } from '../../models/runtime-readout';
import { el } from './dom';

export { runtimeNow, type RuntimeNow } from '../../models/runtime-readout';

const TRACE_SLOTS = 60;
const SVG_NS = 'http://www.w3.org/2000/svg';

/** Generation-speed samples per serve, kept across repaints and session switches. */
const historyByServe = new Map<string, { samples: number[]; lastSample?: number }>();

export function forgetRuntimeTrace(keep: ReadonlySet<string>): void {
  for (const id of historyByServe.keys()) if (!keep.has(id)) historyByServe.delete(id);
}

/** `12s ago`, `4m ago`, `2h ago`. */
export function formatAgo(at: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

export interface RuntimeTelemetry {
  element: HTMLElement;
  update: (activity: ServeActivity | undefined, overlay?: InFlightPromptOverlay | null) => void;
}

/**
 * The live gauge for one serve: what it is doing, how fast, and a generation-speed
 * trace. Prompt progress replaces the trace while a prompt total is known.
 */
export function createRuntimeTelemetry(serveId = ''): RuntimeTelemetry {
  const element = el('section', 'models-live');
  element.setAttribute('aria-label', 'Live activity');

  const now = el('div', 'models-live__now');
  const label = el('span', 'models-live__label');
  label.setAttribute('role', 'status');
  const rate = el('span', 'models-live__rate');
  const value = el('span', 'models-live__value');
  const unit = el('span', 'models-live__unit', 'tok/s');
  rate.append(value, unit);
  const detail = el('span', 'models-live__detail');
  now.append(label, rate, detail);

  const meter = el('div', 'models-live__meter');
  const trace = document.createElementNS(SVG_NS, 'svg');
  trace.classList.add('models-live__trace');
  trace.setAttribute('viewBox', `0 0 ${TRACE_SLOTS - 1} 40`);
  trace.setAttribute('preserveAspectRatio', 'none');
  trace.setAttribute('aria-hidden', 'true');
  const area = document.createElementNS(SVG_NS, 'path');
  area.classList.add('models-live__area');
  const line = document.createElementNS(SVG_NS, 'path');
  line.classList.add('models-live__line');
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  trace.append(area, line);
  const progress = el('div', 'models-live__progress');
  progress.setAttribute('aria-hidden', 'true');
  meter.append(trace, progress);

  const axis = el('div', 'models-live__axis');
  const axisLabel = el('span', undefined, 'Generation speed');
  const axisPeak = el('span', 'models-live__peak');
  axis.append(axisLabel, axisPeak);

  element.append(now, meter, axis);

  let trail = historyByServe.get(serveId);
  if (!trail) {
    trail = { samples: [] };
    if (serveId) historyByServe.set(serveId, trail);
  }
  const record = trail;
  const samples = record.samples;
  let shownPhase: RuntimePhase = 'idle';
  let heldRate: number | null = null;

  const paintTrace = (): void => {
    const peak = Math.max(1, ...samples) * 1.2;
    const start = samples.length > 1 ? TRACE_SLOTS - samples.length : 0;
    const values = samples.length > 1 ? samples : [samples[0] ?? 0, samples[0] ?? 0];
    const step = samples.length > 1 ? 1 : TRACE_SLOTS - 1;
    const d = values.map((sample, index) =>
      `${index ? 'L' : 'M'}${start + index * step} ${(39 - sample / peak * 34).toFixed(2)}`).join('');
    line.setAttribute('d', d);
    area.setAttribute('d', `${d}V40H${start}Z`);
    const max = samples.length ? Math.max(...samples) : 0;
    setText(axisPeak, max > 0 ? `peak ${formatTokS(max)}` : '');
  };

  const setText = (node: Element, text: string): void => {
    if (node.textContent !== text) node.textContent = text;
  };
  paintTrace();

  return {
    element,
    update(activity, overlay = null) {
      const state = runtimeNow(activity, overlay);
      // Hold the last rate within a phase so a sample without one doesn't blank the figure.
      if (state.phase !== shownPhase) heldRate = null;
      shownPhase = state.phase;
      if (state.rate != null) heldRate = state.rate;
      element.dataset.phase = state.phase;
      element.toggleAttribute('data-stale', Boolean(activity?.stale));
      setText(label, state.label);
      const shown = formatTokS(heldRate);
      setText(value, shown ? shown.replace(/ tok\/s$/, '') : '');
      rate.hidden = !shown;
      let detailText = state.detail ?? '';
      if (state.phase === 'idle' && !activity?.stale && activity?.lastRequest) {
        detailText = `Last request ${formatAgo(activity.lastRequest.finishedAt)}`;
      }
      setText(detail, detailText);
      detail.hidden = !detailText;
      if (state.progress != null) {
        element.dataset.progress = '';
        progress.style.setProperty('--models-live-progress', String(state.progress));
      } else {
        delete element.dataset.progress;
      }

      if (!activity || activity.updatedAt === record.lastSample) return;
      record.lastSample = activity.updatedAt;
      // The trace plots generation speed; prompt rates run far higher and would flatten it.
      if (state.phase === 'idle') samples.push(0);
      else if (state.phase === 'generating' && heldRate != null) samples.push(heldRate);
      while (samples.length > TRACE_SLOTS) samples.shift();
      if (samples.every((sample) => sample === 0)) samples.length = 0;
      paintTrace();
    },
  };
}
