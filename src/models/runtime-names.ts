const RUNTIME_NAMES: Record<string, string> = { splash: 'Splash', 'llama-cpp': 'llama.cpp', 'mlx-lm': 'MLX', ollama: 'Ollama' };

/** `llama-cpp` → `llama.cpp`; unknown ids pass through. */
export function runtimeDisplayName(runtime: string): string {
  return RUNTIME_NAMES[runtime] ?? runtime;
}
