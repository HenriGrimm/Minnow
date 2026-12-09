import {
  previewModelLaunch,
  type LlamaLaunchPreview,
  type LlamaServeSettings,
} from '../../models/api-client';
import type { LibraryModel } from '../../models/library';

/**
 * Server plans for the Load tab. Every edit asks the server what a Load would launch right now,
 * against free VRAM it measured, so the Load tab shows the plan the Load button will run, not a
 * client-side guess. Answers are kept per model and draft; the last one stays on screen while the
 * next is on its way.
 */

export interface LaunchPreviewState {
  preview: LlamaLaunchPreview | null;
  /** The shown preview answers an older draft, or a newer one is on its way. */
  pending: boolean;
  error: string | null;
}

/** Re-ask after this long, so free VRAM another app took or gave back shows up. */
const FRESH_MS = 8_000;
const DEBOUNCE_MS = 140;

interface Entry {
  key: string;
  at: number;
  preview: LlamaLaunchPreview;
}

const latest = new Map<string, Entry>();
const errors = new Map<string, { key: string; at: number; message: string }>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const inflight = new Map<string, { key: string; controller: AbortController }>();
const listeners = new Set<(modelId: string) => void>();

function keyFor(settings: LlamaServeSettings): string {
  return JSON.stringify(settings, Object.keys(settings).sort());
}

/** Called when a preview for a model lands or fails. */
export function subscribeLaunchPreview(listener: (modelId: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(modelId: string): void {
  for (const listener of listeners) listener(modelId);
}

/** Forget every answer, e.g. after a load changed what is on the card. */
export function invalidateLaunchPreviews(): void {
  for (const entry of latest.values()) entry.at = 0;
}

/**
 * The current preview for this draft, asking the server when it has no fresh answer. A changed
 * draft keeps showing the previous answer, marked pending, until the new one lands.
 */
export function launchPreviewFor(
  model: LibraryModel,
  settings: LlamaServeSettings,
  hardware: Record<string, unknown> | undefined,
): LaunchPreviewState {
  const key = keyFor(settings);
  const entry = latest.get(model.id) ?? null;
  const fresh = entry != null && entry.key === key && Date.now() - entry.at < FRESH_MS;
  const running = inflight.get(model.id);
  const failed = errors.get(model.id);
  // A draft the server just refused is not asked again until it changes or goes stale.
  const refused = failed != null && failed.key === key && Date.now() - failed.at < FRESH_MS;
  if (!fresh && !refused && running?.key !== key) schedule(model, settings, key, hardware, entry == null);
  return {
    preview: entry?.preview ?? null,
    pending: !fresh && !refused,
    error: failed?.message ?? null,
  };
}

function schedule(
  model: LibraryModel,
  settings: LlamaServeSettings,
  key: string,
  hardware: Record<string, unknown> | undefined,
  immediate: boolean,
): void {
  const pending = timers.get(model.id);
  if (pending) clearTimeout(pending);
  timers.set(
    model.id,
    setTimeout(() => {
      timers.delete(model.id);
      void run(model, settings, key, hardware);
    }, immediate ? 0 : DEBOUNCE_MS),
  );
}

async function run(
  model: LibraryModel,
  settings: LlamaServeSettings,
  key: string,
  hardware: Record<string, unknown> | undefined,
): Promise<void> {
  if (!model.path) return;
  inflight.get(model.id)?.controller.abort();
  const controller = new AbortController();
  inflight.set(model.id, { key, controller });
  try {
    const preview = await previewModelLaunch(
      {
        modelPath: model.path,
        libraryId: model.id,
        modelLabel: model.name,
        quant: model.quant || undefined,
        paramsB: model.paramsB ?? undefined,
        isMoe: model.isMoe,
        weightsGb: model.sizeBytes / 1024 ** 3,
        // Without freeVramGb, so the server measures it.
        hardware: hardware ? { ...hardware, freeVramGb: undefined } : undefined,
        llama: settings,
      },
      controller.signal,
    );
    latest.set(model.id, { key, at: Date.now(), preview });
    errors.delete(model.id);
  } catch (err) {
    if (controller.signal.aborted) return;
    errors.set(model.id, { key, at: Date.now(), message: err instanceof Error ? err.message : String(err) });
  } finally {
    if (inflight.get(model.id)?.controller === controller) inflight.delete(model.id);
  }
  emit(model.id);
}
