/**
 * Default model for chores (titles, follow-up suggestions, prompt and issue
 * expansion, commit messages) when Settings names no Utility model.
 *
 * On a paid provider, chores use that provider's smallest model when its
 * catalog has one, so a title does not cost a frontier-model call. On a local
 * provider, or when no small model is known, chores keep using the chat's own
 * model, as before (fix plan workstream 3).
 */

import { modelCache } from '../app-state';
import { decodeModelSelectKey } from '../lib/model-select-key';
import { LIBRARY_MODEL_PROVIDER_ID } from './model-select-library';
import { isKnownLocalProviderId, isLocalProviderBaseUrl } from '../providers/provider-host';
import { getCachedProviderList } from '../providers/store';

/** Families named by their makers as the small, fast tier, smallest first. */
const SMALL_FAMILIES = [/haiku/i, /\bnano\b|-nano\b/i, /\bmini\b|-mini\b/i, /flash-lite|flash-8b/i, /\bflash\b|-flash\b/i, /\blite\b|-lite\b/i, /\bsmall\b|-small\b/i];

export function isPaidProvider(providerId: string): boolean {
  const id = providerId.trim();
  if (!id || id === LIBRARY_MODEL_PROVIDER_ID || isKnownLocalProviderId(id)) return false;
  const provider = getCachedProviderList()?.providers.find((row) => row.id === id);
  if (!provider) return false;
  if (provider.apiKind === 'agent-cli-v1') return true;
  return !isLocalProviderBaseUrl(provider.baseUrl ?? '');
}

/** The smallest listed model a provider's catalog offers, or null. */
export function smallestCatalogModel(providerId: string, catalog: Iterable<[string, { alias_of?: string; type?: string }]> = modelCache): string | null {
  const ids: string[] = [];
  for (const [key, row] of catalog) {
    const decoded = decodeModelSelectKey(key);
    if (!decoded || decoded.providerId !== providerId || row.alias_of) continue;
    if (row.type && row.type !== 'llm' && row.type !== 'vlm') continue;
    ids.push(decoded.modelId);
  }
  for (const family of SMALL_FAMILIES) {
    const match = ids.find((id) => family.test(id));
    if (match) return match;
  }
  return null;
}

/** Utility binding to use when Settings names none, or null to keep the chat's model. */
export function defaultUtilityModel(chatProviderId: string | undefined): { providerId: string; modelId: string } | null {
  const providerId = chatProviderId?.trim() ?? '';
  if (!providerId || !isPaidProvider(providerId)) return null;
  const modelId = smallestCatalogModel(providerId);
  return modelId ? { providerId, modelId } : null;
}
