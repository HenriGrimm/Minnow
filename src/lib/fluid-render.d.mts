import type { FluidSourceInfo, FluidStoryboard } from './fluid-storyboard.mjs';

export type FluidContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail: 'auto' } };

export interface FluidRenderOptions {
  /** False drops every image and says so in the header. */
  vision: boolean;
  /** Data URL for an asset id, or null when it is gone from disk. */
  loadAsset: (assetId: string) => string | null;
}

/**
 * A storyboard as provider content parts in time order: a header, then
 * keyframes, motion sheets and text lines as they happened. Consecutive text
 * merges into one part. Byte-identical for the same storyboard and options.
 */
export declare function renderFluidParts(storyboard: FluidStoryboard, options: FluidRenderOptions): FluidContentPart[];

/** The header line alone (used by text-only paths and compaction). */
export declare function fluidHeader(storyboard: FluidStoryboard, options: { vision: boolean }): string;

/** The transcript and event lines as plain text, for compaction and search. */
export declare function fluidTranscriptText(storyboard: FluidStoryboard): string;

/** `[recording: Preview · 0:42]`, the text placeholder a user row keeps. */
export declare function fluidPlaceholder(source: Pick<FluidSourceInfo, 'label'>, durationMs: number): string;

/** Matches one placeholder; group 1 is the label, group 2 the duration. */
export declare const FLUID_PLACEHOLDER_PATTERN: RegExp;
