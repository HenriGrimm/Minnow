/**
 * Per-skill enablement — ~/.minnow/skills.json when npm start,
 * else localStorage (`minnow.skills`).
 */

import { getSkills, patchSkills } from '../config/api-client';
import { showSettingsSaveFailed } from '../config/meta-block-save';
import { isServerStorageMode } from '../config/storage-mode';
import { setStatus } from '../ui/status';
import {
  CAVEMAN_INTENSITIES,
  DEFAULT_CAVEMAN_INTENSITY,
  type CavemanIntensity,
  isCavemanIntensity,
} from './caveman-client';
import type { PinnedSkillState } from './types';

export const SKILL_CONFIG_STORAGE_KEY = 'minnow.skills';

/** User defaults for the built-in caveman skill. */
export interface CavemanSkillSettings {
  pinByDefault: boolean;
  defaultIntensity: CavemanIntensity;
}

/** Persisted skill toggles; missing ids default to enabled. */
export interface SkillConfig {
  enabled: Record<string, boolean>;
  caveman?: CavemanSkillSettings;
}

let cachedConfig: SkillConfig | null = null;
let skillConfigLoaded = false;
/** After a failed server load, sync readers retry no sooner than this. */
let skillLoadRetryAt = 0;

export const DEFAULT_CAVEMAN_SETTINGS: CavemanSkillSettings = {
  pinByDefault: false,
  defaultIntensity: DEFAULT_CAVEMAN_INTENSITY,
};

/** Default: all skills enabled unless explicitly disabled. */
export function defaultSkillConfig(): SkillConfig {
  return { enabled: {}, caveman: { ...DEFAULT_CAVEMAN_SETTINGS } };
}

function normalizeCavemanSettings(raw: unknown): CavemanSkillSettings {
  const settings = { ...DEFAULT_CAVEMAN_SETTINGS };
  if (!raw || typeof raw !== 'object') return settings;

  const row = raw as Partial<CavemanSkillSettings>;
  if (typeof row.pinByDefault === 'boolean') {
    settings.pinByDefault = row.pinByDefault;
  }
  if (isCavemanIntensity(row.defaultIntensity)) {
    settings.defaultIntensity = row.defaultIntensity;
  }
  return settings;
}

/** Merge stored JSON with defaults. */
export function normalizeSkillConfig(raw: unknown): SkillConfig {
  const config = defaultSkillConfig();
  if (!raw || typeof raw !== 'object') return config;

  const stored = raw as { enabled?: unknown; caveman?: unknown };
  if (stored.enabled && typeof stored.enabled === 'object') {
    const enabledMap = stored.enabled as Record<string, unknown>;
    for (const [id, value] of Object.entries(enabledMap)) {
      if (typeof value === 'boolean' && /^[a-z0-9][a-z0-9-]*$/.test(id)) {
        config.enabled[id] = value;
      }
    }
  }

  config.caveman = normalizeCavemanSettings(stored.caveman);
  return config;
}

/** Load skill config from API or localStorage. */
export async function loadSkillConfigFromStorage(): Promise<SkillConfig> {
  if (isServerStorageMode()) {
    try {
      cachedConfig = normalizeSkillConfig(await getSkills());
      skillConfigLoaded = true;
      return cachedConfig;
    } catch {
      setStatus('err', 'Could not load skill settings from ~/.minnow');
      // Defaults stand in for display only: caching them would make the next
      // read look loaded, and the next load retries.
      cachedConfig = null;
      skillConfigLoaded = false;
      skillLoadRetryAt = Date.now() + 5000;
      return defaultSkillConfig();
    }
  }

  try {
    const raw = localStorage.getItem(SKILL_CONFIG_STORAGE_KEY);
    cachedConfig = raw
      ? normalizeSkillConfig(JSON.parse(raw) as unknown)
      : defaultSkillConfig();
  } catch {
    cachedConfig = defaultSkillConfig();
  }

  skillConfigLoaded = true;
  return cachedConfig;
}

/** Read config from memory (defaults if not loaded). */
export function getSkillConfig(): SkillConfig {
  if (cachedConfig) return cachedConfig;
  if (!skillConfigLoaded && Date.now() >= skillLoadRetryAt) {
    skillLoadRetryAt = Date.now() + 5000;
    void loadSkillConfigFromStorage();
  }
  return defaultSkillConfig();
}

type SkillConfigPatch = { enabled?: Record<string, boolean>; caveman?: CavemanSkillSettings };

function cloneSkillConfig(config: SkillConfig): SkillConfig {
  return { enabled: { ...config.enabled }, caveman: normalizeCavemanSettings(config.caveman) };
}

/**
 * Change some skill settings. On ~/.minnow only the changed fields are sent
 * (PATCH), so a stale or never-loaded copy cannot overwrite the rest; a
 * failed save puts the previous value back and says so.
 */
export function patchSkillConfig(patch: SkillConfigPatch): Promise<void> {
  const baseline = cachedConfig;
  const previous = cloneSkillConfig(baseline ?? defaultSkillConfig());
  const next = cloneSkillConfig(previous);
  if (patch.enabled) Object.assign(next.enabled, patch.enabled);
  if (patch.caveman) next.caveman = normalizeCavemanSettings(patch.caveman);

  if (isServerStorageMode()) {
    if (baseline) cachedConfig = next;
    return patchSkills(patch).then((saved) => {
      if (!baseline || cachedConfig === next) {
        cachedConfig = normalizeSkillConfig(saved);
        skillConfigLoaded = true;
      }
    }, () => {
      if (cachedConfig === next) cachedConfig = previous;
      showSettingsSaveFailed('skill settings');
    });
  }

  cachedConfig = next;
  try {
    localStorage.setItem(SKILL_CONFIG_STORAGE_KEY, JSON.stringify(next));
  } catch {}
  return Promise.resolve();
}

/** Persist skill config (merged into the stored file; never removes other keys). */
export function saveSkillConfig(config: SkillConfig): void {
  void patchSkillConfig({ enabled: { ...config.enabled }, caveman: normalizeCavemanSettings(config.caveman) });
}

/** True when a skill is enabled (default enabled). */
export function isSkillEnabled(id: string): boolean {
  const value = getSkillConfig().enabled[id];
  return value !== false;
}

/** Set enabled flag and persist. */
export function setSkillEnabled(id: string, enabled: boolean): void {
  void patchSkillConfig({ enabled: { [id]: enabled } });
}

/** Read caveman-specific settings with defaults. */
export function getCavemanSettings(): CavemanSkillSettings {
  return normalizeCavemanSettings(getSkillConfig().caveman);
}

/** Update caveman settings and persist. */
export function saveCavemanSettings(settings: Partial<CavemanSkillSettings>): void {
  void patchSkillConfig({ caveman: normalizeCavemanSettings({ ...getCavemanSettings(), ...settings }) });
}

/** All valid caveman intensity labels (settings UI). */
export function listCavemanIntensityOptions(): readonly CavemanIntensity[] {
  return CAVEMAN_INTENSITIES;
}

/** Apply default caveman pin when settings request it on new chats. */
export function buildDefaultPinnedSkillForNewChat(): PinnedSkillState | null {
  const caveman = getCavemanSettings();
  if (!caveman.pinByDefault || !isSkillEnabled('caveman')) {
    return null;
  }
  return {
    id: 'caveman',
    intensity: caveman.defaultIntensity,
  };
}
