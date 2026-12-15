/**
 * System prompt settings (config.json meta + localStorage fallback).
 */

import { detectConfigServer, isServerStorageMode, onConfigServerDetected } from './storage-mode';
import { bumpPromptConfigEpoch } from '../chat/outbound-estimate-epochs';

export type PlanGranularity = 'large' | 'medium' | 'small';

/** Local-model appendix: `auto` adds it for local providers only. */
export type LocalModelGuidance = 'auto' | 'on' | 'off';

export function parseLocalModelGuidance(value: unknown): LocalModelGuidance {
  return value === 'on' || value === 'off' ? value : 'auto';
}

export interface PromptMetaSettings {
  activeInfoPresetId: string;
  planGranularity: PlanGranularity;
  flaticonIconGuidanceEnabled: boolean;
  localModelGuidance: LocalModelGuidance;
}

const PROMPT_META_STORAGE_KEY = 'minnow.promptMeta';

const DEFAULT_PROMPT_META: PromptMetaSettings = {
  activeInfoPresetId: 'general-assistant',
  planGranularity: 'medium',
  flaticonIconGuidanceEnabled: true,
  localModelGuidance: 'auto',
};

let cachedMeta: PromptMetaSettings | null = null;

function parsePlanGranularity(value: unknown): PlanGranularity {
  if (value === 'large' || value === 'small') return value;
  return 'medium';
}

function readLocalPromptMeta(): PromptMetaSettings {
  try {
    const raw = localStorage.getItem(PROMPT_META_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PROMPT_META };
    const parsed = JSON.parse(raw) as Partial<PromptMetaSettings>;
    return {
      activeInfoPresetId:
        typeof parsed.activeInfoPresetId === 'string'
          ? parsed.activeInfoPresetId
          : DEFAULT_PROMPT_META.activeInfoPresetId,
      planGranularity: parsePlanGranularity(parsed.planGranularity),
      flaticonIconGuidanceEnabled:
        typeof parsed.flaticonIconGuidanceEnabled === 'boolean'
          ? parsed.flaticonIconGuidanceEnabled
          : DEFAULT_PROMPT_META.flaticonIconGuidanceEnabled,
      localModelGuidance: parseLocalModelGuidance(parsed.localModelGuidance),
    };
  } catch {
    return { ...DEFAULT_PROMPT_META };
  }
}

function writeLocalPromptMeta(meta: PromptMetaSettings): void {
  localStorage.setItem(PROMPT_META_STORAGE_KEY, JSON.stringify(meta));
}

/** GET /api/config/meta and extract prompt-related keys; null when the read failed. */
async function fetchPromptMetaFromServer(): Promise<PromptMetaSettings | null> {
  const res = await fetch('/api/config/meta', { cache: 'no-store' });
  if (!res.ok) return null;
  const meta = (await res.json()) as Record<string, unknown>;
  const planning = meta.planning && typeof meta.planning === 'object'
    ? (meta.planning as Record<string, unknown>)
    : {};
  return {
    activeInfoPresetId:
      typeof meta.activeInfoPresetId === 'string'
        ? meta.activeInfoPresetId
        : DEFAULT_PROMPT_META.activeInfoPresetId,
    planGranularity: parsePlanGranularity(planning.granularity),
    flaticonIconGuidanceEnabled:
      typeof meta.flaticonIconGuidanceEnabled === 'boolean'
        ? meta.flaticonIconGuidanceEnabled
        : DEFAULT_PROMPT_META.flaticonIconGuidanceEnabled,
    localModelGuidance: parseLocalModelGuidance(meta.localModelGuidance),
  };
}

/** Load prompt meta (cached until reset). */
export async function loadPromptMetaSettings(): Promise<PromptMetaSettings> {
  if (cachedMeta) return cachedMeta;

  await detectConfigServer();
  const serverUp = isServerStorageMode();
  const loaded = serverUp ? await fetchPromptMetaFromServer() : readLocalPromptMeta();
  // A failed server read shows the local copy without caching it.
  if (!loaded) return readLocalPromptMeta();
  cachedMeta = loaded;
  return cachedMeta;
}

/** Synchronous read of last loaded or local fallback. */
export function getPromptMetaSettingsSync(): PromptMetaSettings {
  return cachedMeta ?? readLocalPromptMeta();
}

/**
 * The meta fields `partial` changed. The server merges config.json key by key,
 * so a page holding a stale or never-loaded copy cannot overwrite the others.
 */
export function promptMetaPatchBody(partial: Partial<PromptMetaSettings>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (partial.activeInfoPresetId !== undefined) body.activeInfoPresetId = partial.activeInfoPresetId;
  if (partial.flaticonIconGuidanceEnabled !== undefined) {
    body.flaticonIconGuidanceEnabled = partial.flaticonIconGuidanceEnabled;
  }
  if (partial.localModelGuidance !== undefined) body.localModelGuidance = partial.localModelGuidance;
  if (partial.planGranularity !== undefined) body.planning = { granularity: partial.planGranularity };
  return body;
}

/**
 * Persist prompt meta (server meta merge or localStorage). Sends only the
 * fields in `partial`; when the save fails the previous value comes back and
 * the error is thrown.
 */
export async function savePromptMetaSettings(
  partial: Partial<PromptMetaSettings>,
): Promise<PromptMetaSettings> {
  const current = await loadPromptMetaSettings();
  const next: PromptMetaSettings = { ...current, ...partial };
  const previous = cachedMeta;
  cachedMeta = next;
  writeLocalPromptMeta(next);
  bumpPromptConfigEpoch();
  const revert = (): void => {
    if (cachedMeta !== next) return;
    cachedMeta = previous;
    writeLocalPromptMeta(previous ?? current);
    bumpPromptConfigEpoch();
  };

  await detectConfigServer();
  const serverUp = isServerStorageMode();
  if (serverUp) {
    let res: Response;
    try {
      res = await fetch('/api/config/meta', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(promptMetaPatchBody(partial)),
      });
    } catch (err) {
      revert();
      throw err;
    }
    if (!res.ok) {
      revert();
      const err = await res.json().catch(() => ({}));
      throw new Error(
        err && typeof err === 'object' && 'error' in err
          ? String((err as { error: unknown }).error)
          : 'Failed to save prompt meta',
      );
    }
  }

  return next;
}

/** Clear cache (tests / reload). */
export function resetPromptMetaCache(): void {
  cachedMeta = null;
}

/** Override cache without persisting (tests). */
export function setPromptMetaCacheForTests(settings: PromptMetaSettings): void {
  cachedMeta = settings;
}

export { DEFAULT_PROMPT_META };

// A value read from localStorage before ~/.minnow answered is reloaded from there.
onConfigServerDetected(() => {
  if (cachedMeta === null) return;
  cachedMeta = null;
  void loadPromptMetaSettings().catch(() => undefined);
});
