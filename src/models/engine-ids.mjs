/** Engine identity shared by the browser and tool server. */
import { LLAMA_CPP_LOCAL_ID, MLX_LM_LOCAL_ID, SPLASH_LOCAL_ID } from './runtime-ids.mjs';
export { LLAMA_CPP_LOCAL_ID, MLX_LM_LOCAL_ID, SPLASH_LOCAL_ID };
export const ENGINE_IDS = Object.freeze(['splash', 'llama-cpp', 'mlx-lm', 'ollama', 'lm-studio']);
export const PROVIDER_ID_BY_ENGINE = Object.freeze({
  splash: SPLASH_LOCAL_ID,
  'llama-cpp': LLAMA_CPP_LOCAL_ID,
  'mlx-lm': MLX_LM_LOCAL_ID,
});
export const ENGINE_LABELS = Object.freeze({
  splash: 'Splash', 'llama-cpp': 'llama.cpp', 'mlx-lm': 'MLX',
  ollama: 'Ollama', 'lm-studio': 'LM Studio',
});
/** What a person can choose. Automatic picks per model, on the server (engine-resolver.js). */
export const ENGINE_CHOICES = Object.freeze(['auto', 'splash', 'llama-cpp', 'mlx-lm']);
export const LOCAL_SERVE_PROVIDER_IDS = Object.freeze(Object.values(PROVIDER_ID_BY_ENGINE));
export function isLocalServeProviderId(id) {
  return LOCAL_SERVE_PROVIDER_IDS.includes(id);
}
