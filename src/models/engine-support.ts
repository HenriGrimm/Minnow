import type { EngineId } from './engine-ids.mjs';
import type { LibraryModel } from './library';

/** Engines that could run a model's format. The server says which of them do (engines.ts). */
export function enginesForModel(m: LibraryModel): EngineId[] {
  if (m.incomplete) return [];
  if (m.source === 'ollama') return ['ollama'];
  if (!m.servable) return [];
  if (m.format === 'GGUF') return ['llama-cpp', 'splash'];
  if (m.format === 'MLX') return ['mlx-lm', 'splash'];
  return [];
}

/** What runs the format everywhere, for a label shown before the server has answered. */
export function defaultEngineFor(m: LibraryModel): EngineId | null {
  return enginesForModel(m)[0] ?? null;
}
