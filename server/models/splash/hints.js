/**
 * What to expect from Splash before it is installed.
 *
 * A model whose header has the shape of one the pinned release suggests is
 * *expected* to work. The answer only drives what Discover shows. The installed
 * runtime's own check always replaces it, before any weights are downloaded.
 */

import fs from 'node:fs';

let table = null;
function readTable() {
  table ??= JSON.parse(fs.readFileSync(new URL('./preinstall-families.json', import.meta.url), 'utf8'));
  return table;
}

/** Architecture facts of a Transformers config.json, nested text model or not. */
export function configShape(config) {
  const text = config?.text_config && typeof config.text_config === 'object' ? config.text_config : config;
  return {
    architecture: String(text?.model_type ?? config?.model_type ?? ''),
    layers: Number(text?.num_hidden_layers) || null,
    hidden: Number(text?.hidden_size) || null,
  };
}

/** @param {{ arch?: string, nLayers?: number, nEmbd?: number } | null | undefined} meta */
export function ggufShape(meta) {
  return {
    architecture: String(meta?.arch ?? ''),
    layers: Number(meta?.nLayers) || null,
    hidden: Number(meta?.nEmbd) || null,
  };
}

/**
 * @param {'gguf' | 'mlx'} format
 * @param {{ architecture: string, layers: number | null, hidden: number | null }} shape
 * @returns {{ family: string, draftRepo: string, vision: boolean } | null}
 */
export function expectedSplashFamily(format, shape) {
  if (!shape.architecture || !shape.layers || !shape.hidden) return null;
  for (const [family, entry] of Object.entries(readTable().families)) {
    // A GGUF counts a multi-token-prediction block as a layer when the conversion kept it.
    if (entry.shapes.some((known) => known.format === format && known.architecture === shape.architecture
      && Math.abs(known.layers - shape.layers) <= (format === 'gguf' ? 1 : 0) && known.hidden === shape.hidden)) {
      return { family, draftRepo: entry.draftRepo, vision: entry.vision };
    }
  }
  return null;
}
