import type { SplashFacts } from './engines';

export type SplashPreset = 'balanced' | 'quality' | 'performance' | 'custom';
export type SplashKvFormat = 'bf16' | 'int8' | 'nvfp4' | 'q4_gs32_zpf16';

export interface SplashSettings {
  preset?: SplashPreset;
  context?: number;
  max_memory_gb?: number;
  kv_format?: SplashKvFormat;
  activations?: 'auto' | 'bf16';
  verify_rows?: 'auto' | 'all';
  concurrent?: number;
  prefix_cache?: 'shared' | 'chat' | 'off';
  ssd_cache_gb?: number | 'auto';
  neural_engine?: boolean;
  expert_memory?: 'auto' | 'off' | number;
  idle_minutes?: number;
  vision?: boolean;
}

export type ResolvedSplashSettings = Omit<SplashSettings, 'context'> & { context: number | null; exact_states?: boolean };

export interface SplashControls {
  kvFormats: SplashKvFormat[];
  neuralEngine: boolean;
  expertStreaming: boolean;
  recurrentState: boolean;
  vision: boolean;
  maxContext: number;
  nativeContext: number;
}

export const SPLASH_PRESETS: readonly SplashPreset[];
export const SPLASH_KV_FORMATS: readonly SplashKvFormat[];
export const PRESET_KEYS: readonly (keyof SplashSettings)[];
export const DEFAULT_IDLE_MINUTES: number;
export const AUTO_CONTEXT_TOKENS: number;
export function splashControls(facts: SplashFacts | null | undefined): SplashControls;
export function normalizeSplashSettings(raw: unknown): SplashSettings;
export function splashPreset(preset: string, family: string | undefined, facts: SplashFacts | null | undefined): Record<string, unknown>;
export function splashSamplingDefaults(family: string | undefined): Record<string, number>;
export function estimateSplashMemory(model: { weightBytes: number; assistantBytes: number; contextTokens: number; kvFormat?: string }): number;
export function resolveSplashSettings(input: {
  settings?: unknown; family?: string; facts?: SplashFacts | null; weightBytes?: number; assistantBytes?: number; budgetBytes?: number;
}): ResolvedSplashSettings;
export function buildSplashArgs(launch: Record<string, unknown>): string[];
