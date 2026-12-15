/**
 * What a Fluid recording costs a model, priced the way the context ring prices
 * everything else: images by pixel count (`estimateImageUrlTokens` in
 * `server/runner/token-estimate-core.js`), text at 3.6 characters a token.
 */

export const FLUID_PIXELS_PER_TOKEN = 750;
export const FLUID_MIN_IMAGE_TOKENS = 85;
const MAX_IMAGE_TOKENS = 16384;
const PROSE_CHARS_PER_TOKEN = 3.6;
/** The header line and the per-image labels, which the estimate does not render. */
const HEADER_TOKENS = 60;
const LABEL_TOKENS = 10;

/**
 * @param {number} width
 * @param {number} height
 */
export function fluidImageTokens(width, height) {
  const w = Math.max(0, Number(width) || 0);
  const h = Math.max(0, Number(height) || 0);
  return Math.min(MAX_IMAGE_TOKENS, Math.max(FLUID_MIN_IMAGE_TOKENS, Math.round((w * h) / FLUID_PIXELS_PER_TOKEN)));
}

/** @param {string} text */
export function fluidTextTokens(text) {
  return typeof text === 'string' && text ? Math.round(text.length / PROSE_CHARS_PER_TOKEN) : 0;
}

/**
 * @param {number} durationMs
 * @param {number} width
 * @param {number} height
 */
export function fluidVideoEquivalentTokens(durationMs, width, height) {
  const w = Math.max(1, Number(width) || 1);
  const h = Math.max(1, Number(height) || 1);
  const scale = Math.min(1, 1280 / Math.max(w, h));
  const frames = Math.max(1, Math.ceil(Math.max(0, Number(durationMs) || 0) / 1000));
  return frames * fluidImageTokens(Math.round(w * scale), Math.round(h * scale));
}

/**
 * @param {import('./fluid-storyboard.mjs').FluidStoryboard} storyboard
 * @param {{ vision: boolean }} options
 */
export function estimateStoryboardTokens(storyboard, { vision }) {
  let keyframes = 0;
  let motion = 0;
  let text = HEADER_TOKENS;
  for (const item of storyboard?.items ?? []) {
    if (item.type === 'keyframe') {
      text += LABEL_TOKENS;
      if (vision) keyframes += fluidImageTokens(item.w, item.h);
    } else if (item.type === 'motion') {
      text += LABEL_TOKENS + 2 * item.tiles.length;
      if (vision) motion += fluidImageTokens(item.w, item.h);
    } else if (item.type === 'speech') {
      text += LABEL_TOKENS + fluidTextTokens(item.text);
    } else if (item.type === 'event') {
      text += 3 + fluidTextTokens(item.text);
    }
  }
  return { keyframes, motion, text, total: keyframes + motion + text };
}
