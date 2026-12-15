import type { FluidStoryboard } from './fluid-storyboard.mjs';

/** Same proxy as `estimateImageUrlTokens` (server/runner/token-estimate-core.js). */
export declare const FLUID_PIXELS_PER_TOKEN: 750;
export declare const FLUID_MIN_IMAGE_TOKENS: 85;

/** Token cost of one image of this size, as the context ring prices it. */
export declare function fluidImageTokens(width: number, height: number): number;

/** Prose estimate (3.6 characters a token), as the context ring prices text. */
export declare function fluidTextTokens(text: string): number;

/** The same clip as 1 fps frames at 1280 px long edge: the comparison on the card. */
export declare function fluidVideoEquivalentTokens(durationMs: number, width: number, height: number): number;

/** What a frozen storyboard costs to send, split the way the card shows it. */
export declare function estimateStoryboardTokens(
  storyboard: FluidStoryboard,
  options: { vision: boolean },
): { keyframes: number; motion: number; text: number; total: number };
