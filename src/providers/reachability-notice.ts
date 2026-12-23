/**
 * When an unreachable provider deserves an error card.
 *
 * A fresh home seeds LM Studio (enabled, and the default active provider) and
 * a disabled llama.cpp row. Nobody set those up, so a closed port there is not
 * news: Models → Providers still shows it. A card goes up only for a provider
 * the user relies on, and only once while it stays down.
 */

import { decodeModelSelectKey } from '../lib/model-select-key';
import {
  LLAMA_CPP_LOCAL_PROVIDER_ID,
  MLX_LM_LOCAL_PROVIDER_ID,
  SPLASH_LOCAL_PROVIDER_ID,
  type ProviderPublic,
} from './types';

const LM_STUDIO_LOCAL_PROVIDER_ID = 'lm-studio-local';
/** `LIBRARY_MODEL_PROVIDER_ID` in models/model-select-library (kept light here). */
const LIBRARY_MODEL_PROVIDER_ID = 'minnow-library';

/** Minnow writes these profiles itself when a local serve starts or stops. */
const MANAGED_LOCAL_PROVIDER_IDS: ReadonlySet<string> = new Set([
  LLAMA_CPP_LOCAL_PROVIDER_ID,
  MLX_LM_LOCAL_PROVIDER_ID,
  SPLASH_LOCAL_PROVIDER_ID,
]);

export type ReachabilityProvider = Pick<
  ProviderPublic,
  'id' | 'label' | 'createdAt' | 'updatedAt' | 'hasApiKey' | 'hasBearer'
>;

export interface ProviderRelianceContext {
  activeProviderId?: string | null;
  /** The user picked the active provider; the seeded default does not count. */
  activeProviderChosen?: boolean;
  /** Providers behind the chat's model, the top-bar pick and the default model. */
  selectedProviderIds: ReadonlySet<string>;
}

export interface ReachabilityResult {
  provider: ReachabilityProvider;
  error?: string;
}

/** True when the user added the provider or changed the one Minnow seeded. */
export function isUserConfiguredProvider(provider: ReachabilityProvider): boolean {
  // Serves rewrite these on every start and stop; edits there say nothing.
  if (MANAGED_LOCAL_PROVIDER_IDS.has(provider.id)) return false;
  if (provider.id !== LM_STUDIO_LOCAL_PROVIDER_ID) return true;
  // The seed writes createdAt === updatedAt; any saved edit moves updatedAt.
  // Secrets live in their own file, so a key counts on its own.
  return Boolean(
    provider.hasApiKey
    || provider.hasBearer
    || (provider.createdAt && provider.updatedAt && provider.createdAt !== provider.updatedAt),
  );
}

/** Active (by choice), behind a selected model, or added / edited by the user. */
export function isProviderReliedOn(
  provider: ReachabilityProvider,
  context: ProviderRelianceContext,
): boolean {
  if (context.selectedProviderIds.has(provider.id)) return true;
  if (context.activeProviderChosen && provider.id === context.activeProviderId) return true;
  return isUserConfiguredProvider(provider);
}

/** Provider ids behind model-select values (composite or My Models keys). */
export function providerIdsForModelSelectValues(
  values: Iterable<string | null | undefined>,
): Set<string> {
  const ids = new Set<string>();
  for (const raw of values) {
    const value = raw?.trim();
    if (!value) continue;
    const decoded = decodeModelSelectKey(value);
    if (!decoded?.providerId || !decoded.modelId) continue;
    if (decoded.providerId === LIBRARY_MODEL_PROVIDER_ID) {
      // My Models picks run on whichever local serve is up.
      for (const id of MANAGED_LOCAL_PROVIDER_IDS) ids.add(id);
    } else {
      ids.add(decoded.providerId);
    }
  }
  return ids;
}

/** Providers already reported, kept until each answers or leaves the list. */
const reported = new Set<string>();

/**
 * Providers to name in a new card, given one full catalog pass. A provider is
 * reported once per outage: it can be named again after it answers, is
 * disabled, or becomes one the user relies on while still down. While `held`
 * (first-run setup is open) nothing is reported, so the check after setup can.
 */
export function takeUnreachableProvidersToReport(
  results: readonly ReachabilityResult[],
  context: ProviderRelianceContext,
  held = false,
): ReachabilityProvider[] {
  const failing = new Set(results.filter((result) => result.error).map((result) => result.provider.id));
  for (const id of [...reported]) {
    if (!failing.has(id)) reported.delete(id);
  }
  if (held) return [];
  const fresh: ReachabilityProvider[] = [];
  for (const { provider, error } of results) {
    if (!error || reported.has(provider.id) || !isProviderReliedOn(provider, context)) continue;
    reported.add(provider.id);
    fresh.push(provider);
  }
  return fresh;
}

/** "Cannot reach LM Studio (local). Check Models → Providers." */
export function unreachableProvidersMessage(providers: readonly ReachabilityProvider[]): string {
  const labels = providers.map((provider) => provider.label?.trim() || provider.id);
  const named = labels.length <= 1
    ? labels[0] ?? 'a provider'
    : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
  return `Cannot reach ${named}. Check Models → Providers.`;
}

/** Test helper — forget every reported outage. */
export function resetProviderReachabilityNoticesForTests(): void {
  reported.clear();
}
