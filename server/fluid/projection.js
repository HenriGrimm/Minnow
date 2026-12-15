/**
 * Fluid recordings in model requests.
 *
 * A user row that carries `fluid: [{ clipId, storyboard }]` is expanded here into
 * interleaved text and image parts from its frozen storyboard. Storyboards and
 * their images are immutable files, so the parts are byte-identical every turn
 * and the provider's prompt cache stays valid. Reads are synchronous because the
 * runner projects synchronously; a small cache keeps repeat turns off the disk.
 */

import fs from 'node:fs';

import { renderFluidParts, fluidTranscriptText, FLUID_PLACEHOLDER_PATTERN } from '../../src/lib/fluid-render.mjs';
import { FLUID_MAX_CLIPS_PER_MESSAGE, validateStoryboard } from '../../src/lib/fluid-storyboard.mjs';
import { estimateStoryboardTokens } from '../../src/lib/fluid-tokens.mjs';
import { assetPath, isAssetId, isClipId, isStoryboardHash, storyboardPath } from './paths.js';

const MAX_STORYBOARDS = 128;
const MAX_ASSET_BYTES = 96 * 1024 * 1024;

/** @type {Map<string, import('../../src/lib/fluid-storyboard.mjs').FluidStoryboard | null>} */
const storyboards = new Map();
/** @type {Map<string, string>} */
const assets = new Map();
let assetBytes = 0;

function touch(map, key, value) {
  map.delete(key);
  map.set(key, value);
}

/**
 * @param {string} clipId
 * @param {string} hash
 * @returns {import('../../src/lib/fluid-storyboard.mjs').FluidStoryboard | null}
 */
export function readStoryboardSync(clipId, hash) {
  if (!isClipId(clipId) || !isStoryboardHash(hash)) return null;
  const key = `${clipId}:${hash}`;
  if (storyboards.has(key)) {
    const cached = storyboards.get(key) ?? null;
    if (cached) touch(storyboards, key, cached);
    return cached;
  }
  let value = null;
  try {
    const result = validateStoryboard(JSON.parse(fs.readFileSync(storyboardPath(clipId, hash), 'utf8')));
    if (result.ok && result.value.clipId === clipId) value = result.value;
  } catch {
    value = null;
  }
  // A missing file is not cached: it may be written a moment later.
  if (value) {
    touch(storyboards, key, value);
    while (storyboards.size > MAX_STORYBOARDS) storyboards.delete(storyboards.keys().next().value);
  }
  return value;
}

/** @param {string} clipId @param {string} assetId */
export function readAssetDataUrlSync(clipId, assetId) {
  if (!isClipId(clipId) || !isAssetId(assetId)) return null;
  const key = `${clipId}:${assetId}`;
  const cached = assets.get(key);
  if (cached) {
    touch(assets, key, cached);
    return cached;
  }
  let bytes;
  try {
    bytes = fs.readFileSync(assetPath(clipId, assetId));
  } catch {
    return null;
  }
  if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  const url = `data:image/jpeg;base64,${bytes.toString('base64')}`;
  assets.set(key, url);
  assetBytes += url.length;
  while (assetBytes > MAX_ASSET_BYTES && assets.size > 1) {
    const [oldest, value] = assets.entries().next().value;
    assets.delete(oldest);
    assetBytes -= value.length;
  }
  return url;
}

/** Forget cached reads for a clip that was deleted. */
export function forgetFluidClip(clipId) {
  for (const map of [storyboards, assets]) {
    for (const key of [...map.keys()]) {
      if (!key.startsWith(`${clipId}:`)) continue;
      if (map === assets) assetBytes -= assets.get(key)?.length ?? 0;
      map.delete(key);
    }
  }
}

/**
 * The well-formed clip references on a row, at most three, no repeats.
 * @param {unknown} value
 * @returns {{ clipId: string, storyboard: string }[]}
 */
export function fluidRefsOf(value) {
  if (!Array.isArray(value)) return [];
  const refs = [];
  for (const ref of value) {
    if (refs.length >= FLUID_MAX_CLIPS_PER_MESSAGE) break;
    if (!ref || !isClipId(ref.clipId) || !isStoryboardHash(ref.storyboard)) continue;
    if (refs.some(seen => seen.clipId === ref.clipId)) continue;
    refs.push({ clipId: ref.clipId, storyboard: ref.storyboard });
  }
  return refs;
}

/** Text without its `[recording: …]` placeholder lines; the clip's own header replaces them. */
function withoutPlaceholders(text) {
  const pattern = new RegExp(`^\\s*${FLUID_PLACEHOLDER_PATTERN.source}\\s*$`);
  return String(text ?? '').split('\n').filter(line => !pattern.test(line)).join('\n').trim();
}

/**
 * Content parts for a user row's clips, after its own text and images.
 * @param {string | Array<Record<string, any>>} content The row's content as already projected.
 * @param {unknown} refs
 * @param {{ vision: boolean }} options
 */
export function appendFluidParts(content, refs, { vision }) {
  const clips = fluidRefsOf(refs);
  /** @type {Array<Record<string, any>>} */
  const parts = [];
  if (typeof content === 'string') {
    const text = withoutPlaceholders(content);
    if (text) parts.push({ type: 'text', text });
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type !== 'text') { parts.push(part); continue; }
      const text = withoutPlaceholders(part.text);
      if (text) parts.push({ ...part, text });
    }
  }
  for (const { clipId, storyboard } of clips) {
    const value = readStoryboardSync(clipId, storyboard);
    if (!value) {
      parts.push({ type: 'text', text: `Screen recording ${clipId} is no longer available.` });
      continue;
    }
    parts.push(...renderFluidParts(value, { vision, loadAsset: assetId => readAssetDataUrlSync(clipId, assetId) }));
  }
  // Paths that only take text (and every text-only model) get one string.
  if (parts.every(part => part.type === 'text')) return parts.map(part => part.text).join('\n\n');
  return parts;
}

/**
 * Words and events of a row's clips as plain text, for compaction and search.
 * @param {unknown} refs
 */
export function fluidRefsTranscript(refs) {
  const blocks = [];
  for (const { clipId, storyboard } of fluidRefsOf(refs)) {
    const value = readStoryboardSync(clipId, storyboard);
    if (!value) continue;
    const lines = fluidTranscriptText(value);
    blocks.push(`Screen recording ${clipId} (${value.source.label}; rewatch with fluid_rewatch)${lines ? `:\n${lines}` : ''}`);
  }
  return blocks.join('\n\n');
}

/**
 * What the referenced clips cost a vision model, for the stored ref and the
 * context ring.
 * @param {import('../../src/lib/fluid-storyboard.mjs').FluidStoryboard} storyboard
 */
export function storyboardTokens(storyboard) {
  return estimateStoryboardTokens(storyboard, { vision: true }).total;
}
