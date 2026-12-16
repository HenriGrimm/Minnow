/**
 * Shared model override for short utility generations.
 *
 * When unset, each caller keeps its existing fallback (composer, top bar, or
 * editor/chat binding). The override is shared by title generation, prompt and
 * issue expansion, suggested chat follow-ups, and git commit message generation.
 */

import { detectConfigServer, isConfigServerMode, getStorageMode, onConfigServerDetected } from './storage-mode';
import { saveMetaBlockPatch } from './meta-block-save';
import { defaultUtilityModel } from '../models/utility-default';

export interface UtilityModelConfig {
  modelId: string;
  providerId: string;
  followups?: 'chat' | 'utility' | 'off';
}

const STORAGE_KEY = 'minnow.utilityModelMeta';

export const DEFAULT_UTILITY_MODEL_CONFIG: UtilityModelConfig = {
  modelId: '',
  providerId: '',
};

let cached: UtilityModelConfig | null = null;

export function parseUtilityModelBlock(raw: unknown): UtilityModelConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_UTILITY_MODEL_CONFIG };
  }
  const block = raw as Record<string, unknown>;
  return {
    modelId: typeof block.modelId === 'string' ? block.modelId : '',
    providerId: typeof block.providerId === 'string' ? block.providerId : '',
    ...(block.followups === 'utility' || block.followups === 'off' ? { followups: block.followups } : {}),
  };
}

function readLocal(): UtilityModelConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? parseUtilityModelBlock(JSON.parse(raw)) : { ...DEFAULT_UTILITY_MODEL_CONFIG };
  } catch {
    return { ...DEFAULT_UTILITY_MODEL_CONFIG };
  }
}

function writeLocal(config: UtilityModelConfig): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
  }
}

async function fetchFromServer(): Promise<UtilityModelConfig | null> {
  const res = await fetch('/api/config/meta', { cache: 'no-store' });
  if (!res.ok) return null;
  const meta = (await res.json()) as Record<string, unknown>;
  return parseUtilityModelBlock(meta.utilityModel);
}

export async function loadUtilityModelConfig(): Promise<UtilityModelConfig> {
  if (cached) return cached;
  await detectConfigServer();
  const storageMode = getStorageMode();
  const loaded = isConfigServerMode(storageMode) ? await fetchFromServer() : readLocal();
  // A failed server read shows the local copy without caching it.
  if (!loaded) return readLocal();
  cached = loaded;
  writeLocal(cached);
  return cached;
}

export function resetUtilityModelConfigCache(): void {
  cached = null;
}

export function setUtilityModelConfigForTests(config: UtilityModelConfig): void {
  cached = config;
}

export async function saveUtilityModelConfig(
  patch: Partial<UtilityModelConfig>,
): Promise<void> {
  const current = await loadUtilityModelConfig();
  const next: UtilityModelConfig = {
    modelId: patch.modelId !== undefined ? patch.modelId : current.modelId,
    providerId: patch.providerId !== undefined ? patch.providerId : current.providerId,
    followups: patch.followups ?? current.followups ?? 'chat',
  };
  const previous = cached;
  cached = next;
  writeLocal(next);
  await saveMetaBlockPatch('utilityModel', next, patch, {
    label: 'utility model settings',
    revert: () => {
      if (cached !== next) return;
      cached = previous;
      writeLocal(previous ?? current);
    },
  });
}

/**
 * The model a chore should use: the Settings override when it names one, else
 * (when the chat's provider is given) that paid provider's smallest model.
 * Null keeps each caller's own fallback, which is the chat's model.
 */
export function utilityModelOverride(
  config: UtilityModelConfig,
  chat?: { providerId?: string } | null,
): UtilityModelConfig | null {
  if (config.modelId.trim()) return { providerId: config.providerId.trim(), modelId: config.modelId.trim() };
  return chat?.providerId ? defaultUtilityModel(chat.providerId) : null;
}

// A value read from localStorage before ~/.minnow answered is reloaded from there.
onConfigServerDetected(() => {
  if (cached === null) return;
  cached = null;
  void loadUtilityModelConfig().catch(() => undefined);
});
