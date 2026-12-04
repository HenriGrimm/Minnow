import type { SamplerPreset } from '../../src/agents/sampler-types';

export function qwen4SamplerPreset(modelId: string, thinking: boolean): SamplerPreset;
export function applyQwen4SamplerDefaults(body: Record<string, unknown>, modelId: string, thinking: boolean, replaceBaseline?: boolean): void;
export function rewriteQwen4Completion(
  body: Record<string, unknown>,
  provider: { id?: string; baseUrl?: string; apiKind?: string },
  local: boolean,
  modelCapabilities?: { reasoningAllowedOptions?: readonly string[] } | null,
): boolean;
