/**
 * Global thinking default in ~/.minnow/config.json (`thinking` block).
 */

import {
  clampThinkingBudgetTokens,
  normalizeThinkingGlobalDefault,
  type ThinkingGlobalDefault,
} from '../agents/thinking-types';
import { detectConfigServer, readConfigMeta, isServerStorageMode, onConfigServerDetected } from './storage-mode';
import { saveMetaBlockPatch } from './meta-block-save';

export interface ThinkingGlobalMeta {
  defaultMode: ThinkingGlobalDefault;
  /** Global thinking budget; null = off (inherit layers resolve to off). */
  thinkingBudgetTokens: number | null;
}

export const DEFAULT_THINKING_GLOBAL: ThinkingGlobalMeta = {
  defaultMode: 'on',
  thinkingBudgetTokens: null,
};

const THINKING_META_STORAGE_KEY = 'minnow.thinkingMeta';

let cachedThinking: ThinkingGlobalMeta | null = null;

function parseThinkingBlock(raw: unknown): ThinkingGlobalMeta {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_THINKING_GLOBAL };
  }
  const block = raw as Record<string, unknown>;
  const budgetRaw = block.thinkingBudgetTokens;
  const thinkingBudgetTokens =
    budgetRaw === null || budgetRaw === undefined
      ? null
      : clampThinkingBudgetTokens(budgetRaw);
  return {
    defaultMode: normalizeThinkingGlobalDefault(block.defaultMode, 'on'),
    thinkingBudgetTokens,
  };
}

function readLocalThinkingMeta(): ThinkingGlobalMeta {
  try {
    const raw = localStorage.getItem(THINKING_META_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_THINKING_GLOBAL };
    return parseThinkingBlock(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_THINKING_GLOBAL };
  }
}

function writeLocalThinkingMeta(config: ThinkingGlobalMeta): void {
  localStorage.setItem(THINKING_META_STORAGE_KEY, JSON.stringify(config));
}

async function fetchThinkingFromServer(): Promise<ThinkingGlobalMeta | null> {
  const meta = await readConfigMeta();
  return meta ? parseThinkingBlock(meta.thinking) : null;
}

/** Load global thinking meta (cached until reset). */
export async function loadThinkingMeta(): Promise<ThinkingGlobalMeta> {
  if (cachedThinking) return cachedThinking;
  await detectConfigServer();
  const serverUp = isServerStorageMode();
  const loaded = serverUp ? await fetchThinkingFromServer() : readLocalThinkingMeta();
  // A failed server read shows the local copy without caching it.
  if (!loaded) return readLocalThinkingMeta();
  cachedThinking = loaded;
  writeLocalThinkingMeta(cachedThinking);
  return cachedThinking;
}

export function getThinkingMetaSync(): ThinkingGlobalMeta {
  return cachedThinking ?? readLocalThinkingMeta();
}

export function resetThinkingMetaCache(): void {
  cachedThinking = null;
}

export function setThinkingMetaForTests(config: ThinkingGlobalMeta): void {
  cachedThinking = config;
}

/** Persist partial global thinking via PUT /api/config/meta. */
export async function saveThinkingMeta(
  patch: Partial<ThinkingGlobalMeta>,
): Promise<ThinkingGlobalMeta> {
  const current = await loadThinkingMeta();
  const merged: ThinkingGlobalMeta = {
    defaultMode: patch.defaultMode
      ? normalizeThinkingGlobalDefault(patch.defaultMode, current.defaultMode)
      : current.defaultMode,
    thinkingBudgetTokens:
      patch.thinkingBudgetTokens !== undefined
        ? patch.thinkingBudgetTokens === null
          ? null
          : clampThinkingBudgetTokens(patch.thinkingBudgetTokens)
        : current.thinkingBudgetTokens,
  };
  const previous = cachedThinking;
  cachedThinking = merged;
  writeLocalThinkingMeta(merged);
  await saveMetaBlockPatch('thinking', merged, patch, {
    label: 'thinking settings',
    revert: () => {
      if (cachedThinking !== merged) return;
      cachedThinking = previous;
      writeLocalThinkingMeta(previous ?? current);
    },
  });
  return merged;
}

// A value read from localStorage before ~/.minnow answered is reloaded from there.
onConfigServerDetected(() => {
  if (cachedThinking === null) return;
  cachedThinking = null;
  void loadThinkingMeta().catch(() => undefined);
});
