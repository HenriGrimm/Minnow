/**
 * What a local serve is doing, in words and figures.
 *
 * I/O-free and DOM-free so the sidebar model card (MIN-1289) and Local Server
 * (MIN-1291) read the same telemetry the same way. llama.cpp reports slots,
 * MTPLX reports requests, and mlx-lm reports only what Minnow's own stream sees.
 */

import type { ServeActivity, ServeActivitySlot } from './api-client';
import { overlayMatchesActivity, type InFlightPromptOverlay } from './in-flight-prompt';
import { localModelPhase, type LocalModelPhase } from './local-model-phase';

export type RuntimePhase = LocalModelPhase['phase'];

/** `18.4K`, `920`, `1.2M`. */
export function formatTokens(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}K`;
  return String(Math.round(value));
}

/** `44.8 tok/s`; whole numbers from 100 up, where a decimal is noise (`1,240 tok/s`). */
export function formatTokS(value: number | null | undefined): string | null {
  if (value == null || !Number.isFinite(value) || value <= 0) return null;
  return value >= 100 ? `${Math.round(value).toLocaleString('en-US')} tok/s` : `${value.toFixed(1)} tok/s`;
}

const positiveRate = (value: number | null | undefined): number | null =>
  value != null && Number.isFinite(value) && value > 0 ? value : null;

export interface RuntimeNow {
  phase: RuntimePhase;
  label: string;
  /** Current phase rate in tokens per second; null when idle or unknown. */
  rate: number | null;
  /** Work done in this phase, e.g. `2.6K tokens` or `18.4K of 46.1K`. */
  detail: string | null;
  progress: number | null;
}

/** What the serve is doing right now, in words. */
export function runtimeNow(activity: ServeActivity | undefined, overlay: InFlightPromptOverlay | null = null): RuntimeNow {
  if (!activity) return { phase: 'idle', label: 'Ready', rate: null, detail: null, progress: null };
  const { phase, rate, progress } = localModelPhase(activity, overlay);
  if (phase === 'idle') {
    return { phase, label: activity.stale ? 'No response from server' : 'Ready', rate: null, detail: null, progress: null };
  }
  const live = activity.mtplx?.live;
  if (phase === 'prompt') {
    const percent = progress == null ? null : Math.min(99, Math.floor(progress * 100));
    let detail: string | null = null;
    if (live?.promptDone != null && live.promptTotal) detail = `${formatTokens(live.promptDone)} of ${formatTokens(live.promptTotal)}`;
    else if (overlay && overlayMatchesActivity(activity, overlay) && overlay.total > 0) detail = `${formatTokens(overlay.processed)} of ${formatTokens(overlay.total)}`;
    else {
      const processed = activity.slots.find((slot) => slot.state === 'prompt')?.promptProcessed;
      if (processed) detail = `${formatTokens(processed)} tokens`;
    }
    return { phase, label: percent == null ? 'Reading prompt' : `Reading prompt ${percent}%`, rate: positiveRate(rate), detail, progress };
  }
  const decoded = live?.completionTokens
    ?? activity.slots.filter((slot) => slot.state === 'generating').reduce((sum, slot) => sum + slot.decoded, 0);
  return { phase, label: 'Generating', rate: positiveRate(rate), detail: decoded ? `${formatTokens(decoded)} tokens` : null, progress: null };
}

export interface SlotView {
  id: number;
  state: ServeActivitySlot['state'];
  /** `Generating`, `Reading prompt`, `Idle`. */
  label: string;
  /** `612 out`, `8.1K read`, `9.1K cached`; null when there is nothing to say. */
  work: string | null;
  rate: number | null;
  contextUsed: number | null;
  contextSize: number | null;
  /** Context fill 0–1 when both figures are known. */
  fill: number | null;
}

export type Occupancy =
  | { kind: 'slots'; total: number; busy: number; queued: number; slots: SlotView[]; summary: string }
  | { kind: 'requests'; active: number; queued: number; summary: string };

function queuedText(queued: number): string | null {
  return queued > 0 ? `${queued} queued` : null;
}

function slotView(slot: ServeActivitySlot): SlotView {
  const contextSize = slot.contextSize && slot.contextSize > 0 ? slot.contextSize : null;
  const contextUsed = slot.contextUsed != null && slot.contextUsed >= 0 ? slot.contextUsed : null;
  const fill = contextSize && contextUsed != null ? Math.max(0, Math.min(1, contextUsed / contextSize)) : null;
  if (slot.state === 'generating') {
    return {
      id: slot.id, state: slot.state, label: 'Generating',
      work: slot.decoded > 0 ? `${formatTokens(slot.decoded)} out` : null,
      rate: positiveRate(slot.tokensPerSecond), contextUsed, contextSize, fill,
    };
  }
  if (slot.state === 'prompt') {
    return {
      id: slot.id, state: slot.state, label: 'Reading prompt',
      work: slot.promptProcessed > 0 ? `${formatTokens(slot.promptProcessed)} read` : null,
      rate: positiveRate(slot.promptTokensPerSecond), contextUsed, contextSize, fill,
    };
  }
  return {
    id: slot.id, state: slot.state, label: 'Idle',
    work: contextUsed ? `${formatTokens(contextUsed)} cached` : null,
    rate: null, contextUsed, contextSize, fill,
  };
}

/**
 * How much of the serve is in use. llama.cpp (and the synthesized mlx-lm slot)
 * report slots; MTPLX reports active and queued requests.
 */
export function occupancy(activity: ServeActivity | undefined): Occupancy | null {
  if (!activity?.available) return null;
  const queued = Math.max(0, Math.trunc(activity.queued ?? 0));
  if (activity.mtplx) {
    const active = Math.max(0, activity.mtplx.activeRequests);
    const parts = [active ? `${active} ${active === 1 ? 'request' : 'requests'} active` : 'No requests', queuedText(queued)];
    return { kind: 'requests', active, queued, summary: parts.filter(Boolean).join(' · ') };
  }
  if (!activity.slots.length) return null;
  const slots = activity.slots.map(slotView);
  const busy = slots.filter((slot) => slot.state !== 'idle').length;
  const total = slots.length;
  const head = total === 1 ? (busy ? 'Slot busy' : 'Slot idle') : `${busy} of ${total} slots busy`;
  return { kind: 'slots', total, busy, queued, slots, summary: [head, queuedText(queued)].filter(Boolean).join(' · ') };
}

/** Context held by the fullest slot — the one closest to running out. */
export function fullestSlot(view: Occupancy | null): SlotView | null {
  if (view?.kind !== 'slots') return null;
  return view.slots.reduce<SlotView | null>((best, slot) =>
    slot.fill != null && (best?.fill == null || slot.fill > best.fill) ? slot : best, null);
}

export interface RuntimeFigure {
  label: string;
  value: string;
  /** Secondary text beside the value, e.g. `12K cached`. */
  note?: string;
}

const dash = '—';

/** Both runtimes count cached tokens in the prompt total shown here. */
function requestTokenFigures(
  total: number | null | undefined,
  cached: number | null | undefined,
  output: number | undefined,
  evaluated?: number | null,
): RuntimeFigure[] {
  const figures: RuntimeFigure[] = [];
  if (total != null) {
    figures.push({
      label: 'Prompt tokens',
      value: formatTokens(total),
      note: cached ? `${formatTokens(cached)} cached` : undefined,
    });
  } else if (evaluated != null) {
    figures.push({ label: 'Prompt tokens', value: formatTokens(evaluated), note: 'evaluated' });
  } else if (cached != null) {
    figures.push({ label: 'From cache', value: formatTokens(cached) });
  }
  if (output != null) figures.push({ label: 'Output tokens', value: formatTokens(output) });

  const rate = cacheHitRate(cached, total);
  if (rate) figures.push({ label: 'Cache hit rate', value: rate });
  return figures;
}

function cacheHitRate(cached: number | null | undefined, total: number | null | undefined): string | null {
  if (cached == null || total == null || !Number.isSafeInteger(cached) || !Number.isSafeInteger(total)
    || total <= 0 || cached < 0 || cached > total) return null;
  const percent = Math.round((cached / total) * 1000) / 10;
  // Keep a partial hit distinguishable from an exact miss or full reuse.
  return percent === 100 && cached < total ? '>99.9%'
    : percent === 0 && cached > 0 ? '<0.1%' : `${percent}%`;
}

/** The most recently finished request, or null before the first one. */
export function lastRequestFigures(activity: ServeActivity | undefined): { finishedAt: number | null; figures: RuntimeFigure[] } | null {
  if (!activity?.available) return null;
  if (activity.mtplx) {
    const latest = activity.mtplx.latest;
    if (!latest) return null;
    const figures: RuntimeFigure[] = [
      { label: 'Prompt', value: formatTokS(latest.prefill_tok_s) ?? dash },
      { label: 'Generation', value: formatTokS(latest.decode_tok_s) ?? dash },
      { label: 'First token', value: latest.ttft_s != null && Number.isFinite(latest.ttft_s) ? `${latest.ttft_s.toFixed(2)} s` : dash },
      ...requestTokenFigures(latest.prompt_tokens, latest.cached_tokens, latest.completion_tokens),
    ];
    return { finishedAt: null, figures };
  }
  const last = activity.lastRequest;
  if (!last) return null;
  const total = last.promptTokens != null && last.cachedTokens != null ? last.promptTokens + last.cachedTokens : null;
  return {
    finishedAt: last.finishedAt,
    figures: [
      { label: 'Prompt', value: formatTokS(last.promptTokS) ?? dash },
      { label: 'Generation', value: formatTokS(last.decodeTokS) ?? dash },
      ...requestTokenFigures(total, last.cachedTokens, last.outputTokens, last.promptTokens),
    ],
  };
}

/** Averages and totals since the runtime loaded; null when the runtime cannot say. */
export function sinceLoadFigures(activity: ServeActivity | undefined): RuntimeFigure[] | null {
  if (!activity?.available) return null;
  const figures: RuntimeFigure[] = [];
  const { totals, cacheTotals } = activity;
  if (activity.mtplx) {
    const completed = Number(activity.mtplx.requestsCompleted);
    if (Number.isFinite(completed) && completed >= 0) {
      figures.push({ label: 'Requests', value: completed.toLocaleString('en-US') });
    }
  } else if (totals && (totals.promptTokens > 0 || totals.generatedTokens > 0)) {
    figures.push(
      { label: 'Prompt', value: formatTokS(totals.promptSeconds > 0 ? totals.promptTokens / totals.promptSeconds : null) ?? dash, note: 'average' },
      { label: 'Generation', value: formatTokS(totals.generatedSeconds > 0 ? totals.generatedTokens / totals.generatedSeconds : null) ?? dash, note: 'average' },
      { label: 'Prompt tokens', value: formatTokens(totals.promptTokens), note: 'evaluated' },
      { label: 'Output tokens', value: formatTokens(totals.generatedTokens) },
    );
  }
  if (cacheTotals) {
    const rate = cacheHitRate(cacheTotals.cachedTokens, cacheTotals.promptTokens);
    const count = cacheTotals.requests?.toLocaleString('en-US');
    const note = cacheTotals.source === 'sampled' ? `${count} sampled`
      : count ? `${count} ${cacheTotals.requests === 1 ? 'request' : 'requests'}` : 'all prompts';
    if (rate) figures.push({ label: 'Cache hit rate', value: rate, note });
  }
  if (totals && totals.draftTokens > 0) {
    figures.push({ label: 'Draft acceptance', value: `${Math.round((totals.acceptedTokens / totals.draftTokens) * 100)}%` });
  }
  return figures.length ? figures : null;
}
