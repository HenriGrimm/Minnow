/**
 * A frozen Fluid storyboard as provider content parts.
 *
 * One user message, parts in time order: a header, then keyframes, motion
 * sheets and text lines as they happened. Output depends only on the storyboard
 * and whether the model reads images, so the prompt prefix stays byte-stable
 * from turn to turn (`documentation/plans/fluid.md` § Later turns).
 */

import { formatFluidTime, formatTileTimes } from './fluid-storyboard.mjs';

/** @typedef {import('./fluid-storyboard.mjs').FluidStoryboard} FluidStoryboard */
/** @typedef {import('./fluid-render.mjs').FluidContentPart} FluidContentPart */

export const FLUID_PLACEHOLDER_PATTERN = /\[recording: ([^\]\n]{1,80}) · (\d+:\d{2})\]/;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** @param {{ label: string }} source @param {number} durationMs */
export function fluidPlaceholder(source, durationMs) {
  const label = String(source?.label ?? '').replace(/[\]\n\r·]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Screen';
  return `[recording: ${label} · ${formatFluidTime(durationMs, { tenths: false })}]`;
}

/** @param {FluidStoryboard} storyboard @param {{ vision: boolean }} options */
export function fluidHeader(storyboard, { vision }) {
  const { source, durationMs, motionMs } = storyboard;
  const keyframes = storyboard.items.filter(item => item.type === 'keyframe').length;
  const sheets = storyboard.items.filter(item => item.type === 'motion').length;
  const where = source.detail ? `${source.label} · ${source.detail}` : source.label;
  const moved = motionMs > 0 ? `the screen moved for ${(motionMs / 1000).toFixed(1)} s in total` : 'the screen did not move';
  let body;
  if (vision) {
    const images = sheets ? `${plural(keyframes, 'keyframe')} and ${plural(sheets, 'motion sheet')}` : plural(keyframes, 'keyframe');
    body = `${images}; ${moved}. Times are m:ss from the start. Call fluid_rewatch to look closer: zoom into part of a frame, or see a stretch frame by frame.`;
  } else {
    body = `${moved}. Times are m:ss from the start. This model cannot read images, so the recording's frames were not sent; the words and events below are what happened. Call fluid_events for the full event log.`;
  }
  return `Screen recording ${storyboard.clipId}, the user showing you something. ${where}, ${formatFluidTime(durationMs, { tenths: false })}, ${source.width}×${source.height}. ${body}`;
}

/** @param {FluidStoryboard} storyboard */
export function fluidTranscriptText(storyboard) {
  const lines = [];
  for (const item of storyboard?.items ?? []) {
    if (item.type === 'speech') lines.push(`${formatFluidTime(item.from)}–${formatFluidTime(item.to)} said: "${item.text}"`);
    else if (item.type === 'event') lines.push(`${formatFluidTime(item.t)} ${item.text}`);
  }
  return lines.join('\n');
}

/**
 * @param {FluidStoryboard} storyboard
 * @param {{ vision: boolean, loadAsset: (assetId: string) => string | null }} options
 * @returns {FluidContentPart[]}
 */
export function renderFluidParts(storyboard, { vision, loadAsset }) {
  /** @type {FluidContentPart[]} */
  const parts = [];
  let text = [fluidHeader(storyboard, { vision })];
  const flush = () => {
    if (text.length) parts.push({ type: 'text', text: text.join('\n') });
    text = [];
  };
  for (const item of storyboard.items) {
    if (item.type === 'speech') {
      text.push(`${formatFluidTime(item.from)}–${formatFluidTime(item.to)} said: "${item.text}"`);
    } else if (item.type === 'event') {
      text.push(`${formatFluidTime(item.t)} ${item.text}`);
    } else if (item.type === 'keyframe') {
      if (!vision) continue;
      const label = `keyframe ${formatFluidTime(item.t)} (${item.reasons.join(' + ') || 'frame'}${item.crop ? ', close-up of what changed' : ''})`;
      const url = loadAsset(item.asset);
      if (!url) { text.push(`${label}: image no longer available`); continue; }
      text.push(label);
      flush();
      parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
    } else if (item.type === 'motion') {
      const range = `${formatFluidTime(item.from)}–${formatFluidTime(item.to)}`;
      if (!vision) continue;
      const times = formatTileTimes(item.tiles).join(', ');
      const label = item.tiles.length === 1
        ? `motion ${range}, one frame at ${times}`
        : `motion ${range}, tiles 1–${item.tiles.length} (numbered in the corner) at ${times}`;
      const url = loadAsset(item.asset);
      if (!url) { text.push(`${label}: image no longer available`); continue; }
      text.push(label);
      flush();
      parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
    }
  }
  if (!vision) {
    const ranges = storyboard.items.filter(item => item.type === 'motion')
      .map(item => `${formatFluidTime(item.from)}–${formatFluidTime(item.to)}`);
    if (ranges.length) text.push(`The screen moved at ${ranges.join(', ')}.`);
  }
  if (storyboard.eventsTruncated > 0) text.push(`${plural(storyboard.eventsTruncated, 'more event')} not shown; fluid_events lists them.`);
  text.push(`${formatFluidTime(storyboard.durationMs)} end of recording ${storyboard.clipId}.`);
  flush();
  return parts;
}
