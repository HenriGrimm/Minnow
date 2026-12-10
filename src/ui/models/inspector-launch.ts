import type { LlamaServeSettings } from '../../models/api-client';
import { specNeedsDraftModel } from '../../models/spec-decode.mjs';
import { CONTEXT_LADDER, MAX_CONTEXT_TOKENS } from '../../models/launch-plan.mjs';

/**
 * A Load-tab draft is Auto plus the user's changes. There is no Manual mode: context, KV type and
 * GPU layers are pins (`ctx_pin`, `cache_type_pin`, `n_gpu_layers_pin`) that Auto plans around,
 * and every other field is passed through as set. An empty draft is pure Auto.
 */

/** Settings the old Manual mode owned. Auto plans them, so a draft never carries them. */
const PLANNED_KEYS = ['fit_mode', 'ctx', 'cache_type', 'n_gpu_layers'] as const;

/** Slider ceiling when the GGUF header did not say how long the model was trained for. */
const UNKNOWN_TRAIN_CTX_MAX = 262_144;

/** Slider floor. Same as the planner's lowest rung. */
export const CONTEXT_SLIDER_MIN = CONTEXT_LADDER[0];

/**
 * The context slider is logarithmic (4k, 16k, 64k, 256k and 1M sit evenly apart), so its input
 * holds a position in 0…CONTEXT_SLIDER_POSITIONS, not tokens. A linear 4k–1M track would put
 * everything a 24 GB card holds in its first tenth.
 */
export const CONTEXT_SLIDER_POSITIONS = 1000;

/** Slider ceiling: the model's trained context (up to the planner's 1M), else 262144. */
export function contextSliderMax(trainCtx?: number | null): number {
  const trained = Number(trainCtx) > 0 ? Math.trunc(Number(trainCtx)) : UNKNOWN_TRAIN_CTX_MAX;
  return Math.max(CONTEXT_SLIDER_MIN, Math.min(trained, MAX_CONTEXT_TOKENS));
}

/** Grid a context snaps to: 1k steps below 32k, 4k (Auto's own step) to 256k, 16k above. */
export function contextGridStep(tokens: number): number {
  if (tokens < 32_768) return 1024;
  if (tokens < 262_144) return 4096;
  return 16_384;
}

/** Snap a per-slot context onto the slider grid, within [CONTEXT_SLIDER_MIN, max]. */
export function snapCtxPerSlot(tokens: number, maxTokens: number): number {
  const max = Math.max(1, Math.trunc(Number(maxTokens) || 0));
  const min = Math.min(CONTEXT_SLIDER_MIN, max);
  if (!Number.isFinite(tokens)) return min;
  if (tokens <= min) return min;
  if (tokens >= max) return max;
  const step = contextGridStep(tokens);
  return Math.min(max, Math.max(min, Math.round(tokens / step) * step));
}

/** Slider position (0…CONTEXT_SLIDER_POSITIONS) of a context on a log track from min to max. */
export function contextToSliderPosition(tokens: number, min: number, max: number): number {
  if (!(max > min) || !(tokens > min)) return 0;
  if (tokens >= max) return CONTEXT_SLIDER_POSITIONS;
  return Math.round((Math.log(tokens / min) / Math.log(max / min)) * CONTEXT_SLIDER_POSITIONS);
}

/** Context at a slider position, snapped to the grid. */
export function sliderPositionToContext(position: number, min: number, max: number): number {
  if (!(max > min)) return max;
  const t = Math.max(0, Math.min(1, position / CONTEXT_SLIDER_POSITIONS));
  return snapCtxPerSlot(min * (max / min) ** t, max);
}

/** The next grid value up (`dir` 1) or down (-1) from a context: what an arrow key moves to. */
export function stepContext(tokens: number, dir: 1 | -1, min: number, max: number): number {
  const current = snapCtxPerSlot(tokens, max);
  const step = contextGridStep(dir > 0 ? current : current - 1);
  return Math.max(min, Math.min(max, snapCtxPerSlot(current + dir * step, max)));
}

/**
 * Tick values for a log track: powers of four from the floor (4k, 16k, 64k, 256k, 1M) and the
 * ceiling, which replaces the last power when the two would crowd each other.
 */
export function contextSliderTicks(min: number, max: number): number[] {
  const ticks: number[] = [];
  for (let n = min; n < max; n *= 4) ticks.push(n);
  if (ticks.length > 1 && max / ticks[ticks.length - 1] < 2) ticks.pop();
  ticks.push(max);
  return ticks;
}

/**
 * A draft saved by the old Manual mode, as Auto plus pins. The server migrates saved rows the
 * same way; this covers a draft still held in memory.
 */
export function migrateManualDraft(
  draft: LlamaServeSettings | undefined,
): LlamaServeSettings | undefined {
  if (!draft) return draft;
  const next: LlamaServeSettings = { ...draft };
  if (draft.fit_mode === 'manual') {
    if (Number(draft.ctx) > 0 && next.ctx_pin == null) next.ctx_pin = Number(draft.ctx);
    if (draft.cache_type && !next.cache_type_pin) next.cache_type_pin = draft.cache_type;
    const ngl = Number(draft.n_gpu_layers);
    if (Number.isInteger(ngl) && ngl >= 0 && ngl !== 999 && next.n_gpu_layers_pin == null) {
      next.n_gpu_layers_pin = ngl;
    }
  }
  for (const key of PLANNED_KEYS) delete next[key];
  return next;
}

/** Payload for `loadModel` and the preview: the draft without anything Auto plans itself. */
export function settingsForDraft(draft: LlamaServeSettings | undefined): LlamaServeSettings {
  const migrated = migrateManualDraft(draft);
  if (!migrated) return {};
  const out: LlamaServeSettings = {};
  for (const [key, value] of Object.entries(migrated)) {
    if (value === undefined || value === null || value === '') continue;
    (out as Record<string, unknown>)[key] = value;
  }
  // `spec_type` unset is Auto (MTP when the weights carry heads); 'none' is an explicit Off.
  if (out.spec_type == null || out.spec_type === 'none') {
    delete out.spec_draft_model;
    delete out.spec_draft_ngl;
    delete out.spec_draft_n_max;
    delete out.spec_draft_n_min;
    delete out.spec_draft_p_min;
  }
  return out;
}

/** Apply a change. `undefined` clears a field back to Auto. */
export function applyDraftPatch(
  draft: LlamaServeSettings | undefined,
  patch: LlamaServeSettings,
): LlamaServeSettings {
  const next: LlamaServeSettings = { ...(migrateManualDraft(draft) ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === null || value === '') {
      delete (next as Record<string, unknown>)[key];
    } else {
      (next as Record<string, unknown>)[key] = value;
    }
  }
  return next;
}

/** Fields the user changed from Auto, in the order the draft holds them. */
export function changedSettingKeys(draft: LlamaServeSettings | undefined): string[] {
  return Object.keys(settingsForDraft(draft));
}

/** Why this draft cannot be launched, or `null` when it can. */
export function launchValidationError(
  draft: LlamaServeSettings | undefined,
  mtpCapable: boolean | null = null,
): string | null {
  const specType = draft?.spec_type;
  if (!specType || specType === 'none') return null;

  if (specNeedsDraftModel(specType, draft?.spec_draft_model)) {
    return `${specType} drafts tokens with a second, smaller model. Choose a draft GGUF, or set speculative decoding to none.`;
  }

  if (specType === 'draft-mtp' && mtpCapable === false) {
    return 'These weights carry no multi-token-prediction heads, so draft-mtp cannot start. Use a draft model instead, or set speculative decoding to none.';
  }

  return null;
}
