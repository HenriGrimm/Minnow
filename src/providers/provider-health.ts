/**
 * Which providers the model picker could not reach on its last catalog load.
 * The picker lists them dimmed with what to do, instead of leaving them out
 * (usability review item 5: an unreachable provider was simply missing).
 */

import { isKnownLocalProviderId, isLocalProviderBaseUrl } from './provider-host';
import type { ProviderPublic } from './types';

export interface ProviderProblem {
  providerId: string;
  label: string;
  title: string;
  hint: string;
}

let problems: ProviderProblem[] = [];

/** Plain words for why a provider's catalog did not load. */
export function describeProviderProblem(provider: Pick<ProviderPublic, 'id' | 'label' | 'baseUrl'>, error: string): ProviderProblem {
  const local = isKnownLocalProviderId(provider.id) || isLocalProviderBaseUrl(provider.baseUrl ?? '');
  const label = provider.label || provider.id;
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|api key|invalid key|authentication/i.test(error)) {
    return { providerId: provider.id, label, title: `${label} needs a key`, hint: 'Add or update its API key in Providers, or pick another model.' };
  }
  if (local) {
    return { providerId: provider.id, label, title: `${label} isn't running`, hint: 'Start it, or pick another model.' };
  }
  return { providerId: provider.id, label, title: `Can't reach ${label}`, hint: 'Check your connection or its address in Providers, or pick another model.' };
}

/** Record the outcome of a picker catalog load. */
export function setProviderCatalogResults(results: ReadonlyArray<{ provider: ProviderPublic; models: unknown[]; error?: string }>): void {
  problems = results
    .filter((result) => result.error && result.models.length === 0)
    .map((result) => describeProviderProblem(result.provider, result.error!));
}

export function getUnreachableProviders(): readonly ProviderProblem[] {
  return problems;
}

export function resetProviderHealthForTests(): void {
  problems = [];
}
