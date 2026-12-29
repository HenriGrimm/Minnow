/**
 * One-click cloud provider presets for onboarding and Settings → Providers.
 * Base URLs are gateway origins only — `/v1/models` etc. come from getDefaultPaths(apiKind).
 */

import { PROVIDER_PRESETS, SETTINGS_LOCAL_PRESETS } from './preset-catalog.mjs';
import type { ApiKind, AuthStyle } from './types';

export { PROVIDER_PRESETS, SETTINGS_LOCAL_PRESETS };

export interface ProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  apiKind?: ApiKind;
  authStyle?: AuthStyle;
  /** Route Claude models to the messages path on mixed OpenAI gateways. */
  autoApi?: boolean;
  /** Short credential hint shown in onboarding and Settings. */
  authHint?: string;
}

/** Onboarding cloud step adds a manual "Custom" chip with no preset base URL. */
export const ONBOARDING_CLOUD_PRESETS: ProviderPreset[] = [
  ...PROVIDER_PRESETS,
  { id: 'custom', label: 'Custom', baseUrl: '' },
];

/** MIN-418 featured presets — browsable first in Settings → Providers. */
export const SETTINGS_FEATURED_PRESET_IDS: string[] = [
  'opencode-go',
  'opencode-zen',
  'anthropic',
  'deepseek',
  'github-copilot',
];

export function getProviderPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((preset) => preset.id === id);
}

/** Local server quick-add entries for Settings → Providers picker. */
export function listSettingsLocalPresets(): ProviderPreset[] {
  return [...SETTINGS_LOCAL_PRESETS];
}

/** Featured cloud presets for the Settings picker grid. */
export function listSettingsFeaturedPresets(): ProviderPreset[] {
  return SETTINGS_FEATURED_PRESET_IDS.map((id) => getProviderPreset(id)).filter(
    (preset): preset is ProviderPreset => preset !== undefined,
  );
}

/** Remaining cloud presets after featured entries. */
export function listSettingsMorePresets(): ProviderPreset[] {
  const featuredIds = new Set(SETTINGS_FEATURED_PRESET_IDS);
  return PROVIDER_PRESETS.filter((preset) => !featuredIds.has(preset.id));
}

/** Presets for Settings quick-add, featured entries first then the rest. */
export function listSettingsProviderPresets(): ProviderPreset[] {
  return [...listSettingsFeaturedPresets(), ...listSettingsMorePresets()];
}
