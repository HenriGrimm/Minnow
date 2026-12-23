export type EngineId = 'splash' | 'llama-cpp' | 'mlx-lm' | 'ollama' | 'lm-studio';
/** `auto` is a preference, never a running engine. */
export type EngineChoice = 'auto' | 'splash' | 'llama-cpp' | 'mlx-lm';
export const ENGINE_IDS: readonly EngineId[];
export const ENGINE_CHOICES: readonly EngineChoice[];
export const SPLASH_LOCAL_ID: 'splash-local';
export const LLAMA_CPP_LOCAL_ID: 'llama-cpp-local';
export const MLX_LM_LOCAL_ID: 'mlx-lm-local';
export const PROVIDER_ID_BY_ENGINE: Readonly<Record<'splash' | 'llama-cpp' | 'mlx-lm', string>>;
export const ENGINE_LABELS: Readonly<Record<EngineId, string>>;
export const LOCAL_SERVE_PROVIDER_IDS: readonly string[];
export function isLocalServeProviderId(id: unknown): boolean;
