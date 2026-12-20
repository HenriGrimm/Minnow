/**
 * Sidebar card for the local model the workspace is running (MIN-1289).
 *
 * Reads the same telemetry as Local Server through `runtime-readout`, so the
 * card and the page always agree: what the model is doing, how fast, how far
 * through the prompt, and how many slots are in use.
 */

import type { ServeActivity, ServeRecord } from '../models/api-client';
import { getInFlightPromptOverlay } from '../models/in-flight-prompt';
import {
  formatTokens,
  formatTokS,
  fullestSlot,
  occupancy,
  runtimeNow,
  type RuntimePhase,
} from '../models/runtime-readout';
import { runtimeDisplayName } from '../models/runtime-names';
import { createIcon } from '../ui/icon';

const SPARK_SLOTS = 32;
/** More slots than this collapse into one shared bar. */
const MAX_PIPS = 8;
const SVG_NS = 'http://www.w3.org/2000/svg';

/** `mtplx-inkling-2` reads as `inkling-2`; the runtime is already implied by the serve. */
export function stripRuntimePrefix(label: string, runtime: string): string {
  const prefix = `${runtime}-`;
  return label.toLowerCase().startsWith(prefix) && label.length > prefix.length ? label.slice(prefix.length) : label;
}

export interface LocalModelCard {
  element: HTMLButtonElement;
  /** Show a serve (running, starting or unhealthy), or hide the card. `others` counts further live serves. */
  setServe: (serve: ServeRecord | null, others?: number) => void;
  /** The server list could not be read. */
  setUnavailable: () => void;
  /** Live sample for any serve; ignored unless it is the one shown. */
  paint: (activity: ServeActivity) => void;
  /** Serve id whose activity the card wants, if any. */
  trackedServeId: () => string | undefined;
}

function span(className: string, text?: string): HTMLSpanElement {
  const node = document.createElement('span');
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function createLocalModelCard(onOpen: () => void): LocalModelCard {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'mn-graphite-local-model';
  card.hidden = true;

  const dot = span('mn-graphite-local-model__dot');
  dot.setAttribute('aria-hidden', 'true');
  const title = span('mn-graphite-local-model__title');
  const more = span('mn-graphite-local-model__more');
  more.hidden = true;
  const link = createIcon('chevronRight', { size: 12 });
  link.classList.add('mn-graphite-local-model__link');
  const head = span('mn-graphite-local-model__head');
  head.append(dot, title, more, link);

  const detail = span('mn-graphite-local-model__detail');
  const rate = span('mn-graphite-local-model__rate');
  rate.hidden = true;
  const meta = span('mn-graphite-local-model__meta');
  meta.append(detail, rate);

  const spark = document.createElementNS(SVG_NS, 'svg');
  spark.classList.add('mn-graphite-local-model__spark');
  spark.setAttribute('viewBox', `0 0 ${SPARK_SLOTS - 1} 16`);
  spark.setAttribute('preserveAspectRatio', 'none');
  spark.setAttribute('aria-hidden', 'true');
  const sparkArea = document.createElementNS(SVG_NS, 'path');
  sparkArea.classList.add('mn-graphite-local-model__spark-area');
  const sparkLine = document.createElementNS(SVG_NS, 'path');
  sparkLine.classList.add('mn-graphite-local-model__spark-line');
  sparkLine.setAttribute('vector-effect', 'non-scaling-stroke');
  spark.append(sparkArea, sparkLine);
  const progress = span('mn-graphite-local-model__progress');
  progress.setAttribute('aria-hidden', 'true');
  const meter = span('mn-graphite-local-model__meter');
  meter.append(spark, progress);

  const pips = span('mn-graphite-local-model__pips');
  pips.setAttribute('aria-hidden', 'true');
  const usage = span('mn-graphite-local-model__usage');
  const queuedEl = span('mn-graphite-local-model__queued');
  queuedEl.hidden = true;
  const context = span('mn-graphite-local-model__context');
  const slots = span('mn-graphite-local-model__slots');
  slots.hidden = true;
  slots.append(pips, usage, queuedEl, context);

  card.append(head, meta, meter, slots);
  card.addEventListener('click', onOpen);

  let serveId: string | undefined;
  let label = '';
  let runtime = '';
  let lastSample = 0;
  const samples: number[] = [];
  let shownPhase: RuntimePhase = 'idle';
  let heldRate: number | null = null;

  const setText = (node: Element, text: string): void => {
    if (node.textContent !== text) node.textContent = text;
  };

  const paintSpark = (): void => {
    // Newest sample sits at the right edge; with no samples the trace is a flat baseline.
    const peak = Math.max(1, ...samples) * 1.25;
    const start = samples.length > 1 ? SPARK_SLOTS - samples.length : 0;
    const values = samples.length > 1 ? samples : [samples[0] ?? 0, samples[0] ?? 0];
    const step = samples.length > 1 ? 1 : SPARK_SLOTS - 1;
    const d = values.map((value, index) =>
      `${index ? 'L' : 'M'}${start + index * step} ${(15 - value / peak * 12).toFixed(2)}`).join('');
    sparkLine.setAttribute('d', d);
    sparkArea.setAttribute('d', `${d}V16H${start}Z`);
  };

  const reset = (): void => {
    lastSample = 0;
    samples.length = 0;
    shownPhase = 'idle';
    heldRate = null;
    rate.hidden = true;
    slots.hidden = true;
    pips.replaceChildren();
    delete card.dataset.activity;
    delete card.dataset.progress;
    paintSpark();
  };

  const paintPips = (view: ReturnType<typeof occupancy>): void => {
    if (view?.kind !== 'slots') {
      pips.hidden = true;
      return;
    }
    pips.hidden = false;
    // Many slots read as one shared bar: busy share, not per-slot context.
    const items = view.total > MAX_PIPS
      ? [{ state: view.busy ? 'generating' : 'idle', fill: view.busy / view.total }]
      : view.slots.map((slot) => ({ state: slot.state, fill: slot.fill ?? (slot.state === 'idle' ? 0 : 1) }));
    while (pips.children.length > items.length) pips.lastElementChild!.remove();
    items.forEach((item, index) => {
      const pip = (pips.children[index] as HTMLElement | undefined) ?? pips.appendChild(span('mn-graphite-local-model__pip'));
      pip.dataset.state = item.state;
      pip.style.setProperty('--mn-local-model-fill', String(item.fill));
    });
  };

  const paintSlots = (activity: ServeActivity): string | null => {
    const view = occupancy(activity);
    if (!view || (view.kind === 'requests' && !view.active && !view.queued)) {
      slots.hidden = true;
      return null;
    }
    slots.hidden = false;
    paintPips(view);
    const queued = view.queued ? `${view.queued} queued` : '';
    let usageText: string;
    let contextText = '';
    if (view.kind === 'requests') {
      usageText = view.active ? `${view.active} active` : 'Idle';
    } else if (view.total === 1) {
      usageText = view.busy ? 'Slot busy' : 'Slot idle';
      const slot = view.slots[0];
      if (slot?.contextSize) contextText = `${formatTokens(slot.contextUsed ?? 0)} / ${formatTokens(slot.contextSize)}`;
    } else {
      usageText = `${view.busy}/${view.total} slots`;
      const fullest = fullestSlot(view);
      if (fullest?.contextSize && fullest.contextUsed) contextText = `${formatTokens(fullest.contextUsed)} / ${formatTokens(fullest.contextSize)}`;
    }
    setText(usage, usageText);
    setText(queuedEl, queued);
    queuedEl.hidden = !queued;
    if (queued) usageText = `${usageText}, ${queued}`;
    setText(context, contextText);
    context.hidden = !contextText;
    context.title = contextText ? (view.kind === 'slots' && view.total > 1 ? 'Fullest slot’s context in use' : 'Context in use') : '';
    const fullest = fullestSlot(view);
    slots.toggleAttribute('data-near-full', Boolean(fullest?.fill != null && fullest.fill >= 0.9));
    return [usageText, contextText && `context ${contextText}`].filter(Boolean).join(', ');
  };

  const describe = (state: string, extra: string | null): void => {
    card.setAttribute('aria-label', [label, runtime, state, extra, 'Open Local server'].filter(Boolean).join('. '));
  };

  return {
    element: card,
    trackedServeId: () => serveId,
    setServe(serve, others = 0) {
      card.hidden = !serve;
      more.hidden = !others;
      setText(more, others ? `+${others}` : '');
      more.title = others ? `${others} more ${others === 1 ? 'model' : 'models'} running` : '';
      if (!serve) {
        serveId = undefined;
        reset();
        return;
      }
      card.dataset.state = serve.status;
      label = serve.modelLabel || 'Local model';
      runtime = runtimeDisplayName(serve.runtime);
      setText(title, stripRuntimePrefix(label, serve.runtime));
      card.title = `${label} · ${runtime} · port ${serve.port}`;
      const running = serve.status === 'running';
      if (!running || serveId !== serve.id) {
        const state = running ? 'Ready' : serve.status === 'starting' ? 'Loading…' : 'Unhealthy';
        setText(detail, state);
        describe(state, null);
      }
      if (running && serveId === serve.id) return;
      serveId = running ? serve.id : undefined;
      reset();
    },
    setUnavailable() {
      serveId = undefined;
      reset();
      card.hidden = false;
      more.hidden = true;
      card.dataset.state = 'unavailable';
      card.removeAttribute('title');
      card.setAttribute('aria-label', 'Local server unavailable. Open Models');
      setText(title, 'Local server unavailable');
      setText(detail, 'Open Models');
    },
    paint(activity) {
      if (!serveId || activity.serveId !== serveId || activity.updatedAt <= lastSample) return;
      lastSample = activity.updatedAt;
      const now = runtimeNow(activity, getInFlightPromptOverlay());
      // Samples without a fresh rate keep the last one for the same phase, so the figure doesn't blink.
      if (now.phase !== shownPhase) heldRate = null;
      shownPhase = now.phase;
      if (now.rate != null) heldRate = now.rate;
      // The trace plots decode speed only; prompt rates run an order of magnitude higher.
      if (now.phase === 'idle') samples.push(0);
      else if (now.phase === 'generating' && heldRate != null) samples.push(heldRate);
      if (samples.length > SPARK_SLOTS) samples.shift();
      if (samples.every((sample) => sample === 0)) samples.length = 0;
      paintSpark();

      setText(detail, now.phase === 'idle' ? (activity.stale ? 'No response' : 'Ready') : now.label);
      card.toggleAttribute('data-stale', Boolean(activity.stale));
      if (now.phase === 'idle') {
        delete card.dataset.activity;
        delete card.dataset.progress;
      } else {
        card.dataset.activity = now.phase;
        if (now.phase === 'prompt' && now.progress != null) {
          card.dataset.progress = '';
          progress.style.setProperty('--mn-local-model-progress', String(now.progress));
        } else {
          delete card.dataset.progress;
        }
      }
      const shownRate = now.phase === 'idle' ? null : formatTokS(heldRate);
      rate.hidden = !shownRate;
      setText(rate, shownRate ?? '');
      rate.title = shownRate ? (now.phase === 'prompt' ? 'Prompt processing speed' : 'Generation speed') : '';
      const slotText = paintSlots(activity);
      describe([now.label, shownRate && `${shownRate} ${now.phase === 'prompt' ? 'prompt' : 'generation'}`].filter(Boolean).join(', '), slotText);
    },
  };
}
