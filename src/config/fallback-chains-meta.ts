/**
 * Fallback chain settings from config.json meta.
 */

import { detectConfigServer, isConfigServerMode, isServerStorageMode, onConfigServerDetected } from './storage-mode';
import { saveMetaBlockPatch } from './meta-block-save';

/** Legacy coarse roles still accepted at API boundaries for backward compatibility. */
export type FallbackRole = 'default' | 'utility' | 'vision' | 'research';

/** Any routing row id or legacy role key used in config.json → fallbackChains.roles. */
export type FallbackChainKey = string;

export interface FallbackChainCandidate {
  providerId: string;
  modelId: string;
}

export interface FallbackChainsConfig {
  enabled: boolean;
  cooldownSeconds: number;
  maxChainLength: number;
  roles: Record<FallbackChainKey, FallbackChainCandidate[]>;
}

/** Map legacy role keys to Settings → Models routing row ids. */
export const LEGACY_FALLBACK_KEY_ALIASES: Record<string, string> = {
  default: 'main-chat',
  utility: 'chat-titles',
};

const STORAGE_KEY = 'minnow.fallbackChainsMeta';

/** Reserved config key for the last-resort global fallback chain. */
export const GLOBAL_FALLBACK_CHAIN_KEY = '_global';

export const DEFAULT_FALLBACK_CHAINS_CONFIG: FallbackChainsConfig = {
  enabled: false,
  cooldownSeconds: 60,
  maxChainLength: 4,
  roles: {
    [GLOBAL_FALLBACK_CHAIN_KEY]: [],
    default: [],
    utility: [],
    research: [],
    vision: [],
  },
};

const ROLE_KEYS: FallbackRole[] = ['default', 'utility', 'research', 'vision'];

let cached: FallbackChainsConfig | null = null;

function clampCooldown(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_FALLBACK_CHAINS_CONFIG.cooldownSeconds;
  return Math.min(3600, Math.max(10, Math.round(n)));
}

function clampMaxChainLength(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_FALLBACK_CHAINS_CONFIG.maxChainLength;
  return Math.min(8, Math.max(1, Math.round(n)));
}

function parseCandidate(raw: unknown): FallbackChainCandidate | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.providerId !== 'string' || !row.providerId.trim()) return null;
  return {
    providerId: row.providerId.trim(),
    modelId: typeof row.modelId === 'string' ? row.modelId : '',
  };
}

function parseRoles(raw: unknown): Record<FallbackChainKey, FallbackChainCandidate[]> {
  const roles: Record<FallbackChainKey, FallbackChainCandidate[]> = {
    ...DEFAULT_FALLBACK_CHAINS_CONFIG.roles,
  };
  if (!raw || typeof raw !== 'object') return roles;
  const block = raw as Record<string, unknown>;
  for (const [role, entries] of Object.entries(block)) {
    if (!Array.isArray(entries)) continue;
    roles[role] = entries
      .map((entry) => parseCandidate(entry))
      .filter((entry): entry is FallbackChainCandidate => entry !== null);
  }
  return roles;
}

/** Normalize a legacy role or routing row id to the canonical config key. */
export function normalizeFallbackChainKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return 'main-chat';
  return LEGACY_FALLBACK_KEY_ALIASES[trimmed] ?? trimmed;
}

/** Read the ordered global last-resort fallback chain. */
export function getGlobalFallbackCandidates(
  config: FallbackChainsConfig,
): FallbackChainCandidate[] {
  return getFallbackCandidatesForKey(config, GLOBAL_FALLBACK_CHAIN_KEY);
}

/** Read ordered fallback candidates for a routing row (includes legacy role aliases). */
export function getFallbackCandidatesForKey(
  config: FallbackChainsConfig,
  key: string,
): FallbackChainCandidate[] {
  const normalized = normalizeFallbackChainKey(key);
  const direct = config.roles[normalized];
  if (direct?.length) {
    return direct.map((candidate) => ({ ...candidate }));
  }
  const legacy = config.roles[key];
  if (legacy?.length && key !== normalized) {
    return legacy.map((candidate) => ({ ...candidate }));
  }
  for (const [legacyKey, mapped] of Object.entries(LEGACY_FALLBACK_KEY_ALIASES)) {
    if (mapped !== normalized) continue;
    const fromLegacy = config.roles[legacyKey];
    if (fromLegacy?.length) {
      return fromLegacy.map((candidate) => ({ ...candidate }));
    }
  }
  return [];
}

function parseFallbackChainsBlock(raw: unknown): FallbackChainsConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_FALLBACK_CHAINS_CONFIG };
  }
  const block = raw as Record<string, unknown>;
  return {
    enabled: block.enabled === true,
    cooldownSeconds: clampCooldown(block.cooldownSeconds),
    maxChainLength: clampMaxChainLength(block.maxChainLength),
    roles: parseRoles(block.roles),
  };
}

function readLocalConfig(): FallbackChainsConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_FALLBACK_CHAINS_CONFIG };
    return parseFallbackChainsBlock(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_FALLBACK_CHAINS_CONFIG };
  }
}

function writeLocalConfig(config: FallbackChainsConfig): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
}

async function fetchFromServer(): Promise<FallbackChainsConfig | null> {
  const res = await fetch('/api/config/meta', { cache: 'no-store' });
  if (!res.ok) return null;
  const meta = (await res.json()) as Record<string, unknown>;
  return parseFallbackChainsBlock(meta.fallbackChains);
}

/** Load fallback chain config (cached until reset). */
export async function loadFallbackChainsConfig(): Promise<FallbackChainsConfig> {
  if (cached) return cached;
  await detectConfigServer();
  const serverUp = isServerStorageMode();
  const loaded = serverUp ? await fetchFromServer() : readLocalConfig();
  // A failed server read shows the local copy without caching it.
  if (!loaded) return readLocalConfig();
  cached = loaded;
  writeLocalConfig(cached);
  return cached;
}

/** Clear cache (tests). */
export function resetFallbackChainsConfigCache(): void {
  cached = null;
}

/** Persist partial fallback chain config via PUT /api/config/meta. */
export async function saveFallbackChainsConfig(
  patch: Partial<FallbackChainsConfig>,
): Promise<void> {
  const current = await loadFallbackChainsConfig();
  const next: FallbackChainsConfig = {
    enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
    cooldownSeconds:
      patch.cooldownSeconds !== undefined
        ? clampCooldown(patch.cooldownSeconds)
        : current.cooldownSeconds,
    maxChainLength:
      patch.maxChainLength !== undefined
        ? clampMaxChainLength(patch.maxChainLength)
        : current.maxChainLength,
    roles: patch.roles ? { ...current.roles, ...patch.roles } : current.roles,
  };
  const previous = cached;
  cached = next;
  writeLocalConfig(next);
  await saveMetaBlockPatch('fallbackChains', next, patch, {
    label: 'fallback chain settings',
    revert: () => {
      if (cached !== next) return;
      cached = previous;
      writeLocalConfig(previous ?? current);
    },
  });
}

export { ROLE_KEYS as FALLBACK_ROLE_KEYS };

// A value read from localStorage before ~/.minnow answered is reloaded from there.
onConfigServerDetected(() => {
  if (cached === null) return;
  cached = null;
  void loadFallbackChainsConfig().catch(() => undefined);
});
