/**
 * Provider detection for onboarding — silent check of common local backends.
 * The tool server does the probing; see src/lib/local-provider-targets.mjs.
 */

import { LOCAL_PROVIDER_TARGETS } from '../lib/local-provider-targets.mjs';

export interface ProviderProbeResult {
  id: string;
  label: string;
  baseUrl: string;
  apiKind: 'lm-studio-v0' | 'openai-v1';
  reachable: boolean;
}

async function fetchReachableIds(): Promise<Set<string>> {
  try {
    const response = await fetch('/api/providers/local-probe', { cache: 'no-store' });
    if (!response.ok) return new Set();
    const body = await response.json() as { results?: Array<{ id?: unknown; reachable?: unknown }> };
    return new Set((body.results ?? [])
      .filter((row) => row.reachable === true && typeof row.id === 'string')
      .map((row) => row.id as string));
  } catch {
    return new Set();
  }
}

/** Probe LM Studio, Ollama, and llama.cpp default ports in parallel. */
export async function probeLocalProviders(): Promise<ProviderProbeResult[]> {
  const reachable = await fetchReachableIds();
  return LOCAL_PROVIDER_TARGETS.map(({ id, label, baseUrl, apiKind }) => ({
    id, label, baseUrl, apiKind, reachable: reachable.has(id),
  }));
}

export function firstReachableProbe(results: ProviderProbeResult[]): ProviderProbeResult | null {
  return results.find((r) => r.reachable) ?? null;
}
