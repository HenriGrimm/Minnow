/**
 * Where Fluid keeps recordings under the Minnow home.
 *
 *   fluid/clips/<clipId>/manifest.json
 *   fluid/clips/<clipId>/frames/<t>.jpg        full-size candidates
 *   fluid/clips/<clipId>/lowres/<t>.jpg        the 448 px track
 *   fluid/clips/<clipId>/assets/<assetId>.jpg  storyboard images (immutable, content-addressed)
 *   fluid/clips/<clipId>/storyboard-<hash>.json frozen storyboards (immutable)
 *   fluid/raw/<clipId>.webm                     playback video (left out of backups)
 *
 * Every image is JPEG: llama.cpp's loader (stb_image) has no WebP, and these
 * frames reach local models as they are.
 *
 * Every path is rebuilt here from ids that match a strict pattern, so nothing
 * a caller sends is ever joined onto a path as-is.
 */

import path from 'node:path';

// home-path.js, not home.js: the headless runner bundles this file.
import { getMinnowHome } from '../config/home-path.js';

export const FLUID_DIRNAME = 'fluid';
export const CLIP_ID_PATTERN = /^c_[a-f0-9]{12}$/;
export const ASSET_ID_PATTERN = /^a_[a-f0-9]{24}$/;
export const STORYBOARD_HASH_PATTERN = /^[a-f0-9]{24}$/;
/** Frame times are whole milliseconds inside the longest clip (15 min) plus slack. */
export const MAX_FRAME_T = 16 * 60 * 1000;

/** @param {unknown} value */
export function isClipId(value) {
  return typeof value === 'string' && CLIP_ID_PATTERN.test(value);
}

/** @param {unknown} value */
export function isAssetId(value) {
  return typeof value === 'string' && ASSET_ID_PATTERN.test(value);
}

/** @param {unknown} value */
export function isStoryboardHash(value) {
  return typeof value === 'string' && STORYBOARD_HASH_PATTERN.test(value);
}

/** @param {unknown} value */
export function isFrameTime(value) {
  return Number.isInteger(value) && /** @type {number} */ (value) >= 0 && /** @type {number} */ (value) <= MAX_FRAME_T;
}

export function fluidRoot() {
  return path.resolve(getMinnowHome(), FLUID_DIRNAME);
}

export function clipsRoot() {
  return path.join(fluidRoot(), 'clips');
}

export function rawRoot() {
  return path.join(fluidRoot(), 'raw');
}

/** @param {string} clipId */
function requireClipId(clipId) {
  if (!isClipId(clipId)) throw new Error('Invalid clip id');
  return clipId;
}

/** @param {string} clipId */
export function clipDir(clipId) {
  return path.join(clipsRoot(), requireClipId(clipId));
}

/** @param {string} clipId */
export function manifestPath(clipId) {
  return path.join(clipDir(clipId), 'manifest.json');
}

/**
 * @param {string} clipId
 * @param {'frame' | 'lowres'} kind
 * @param {number} t
 */
export function framePath(clipId, kind, t) {
  if (!isFrameTime(t)) throw new Error('Invalid frame time');
  return path.join(clipDir(clipId), kind === 'lowres' ? 'lowres' : 'frames', `${t}.jpg`);
}

/**
 * @param {string} clipId
 * @param {string} assetId
 */
export function assetPath(clipId, assetId) {
  if (!isAssetId(assetId)) throw new Error('Invalid asset id');
  return path.join(clipDir(clipId), 'assets', `${assetId}.jpg`);
}

/**
 * @param {string} clipId
 * @param {string} hash
 */
export function storyboardPath(clipId, hash) {
  if (!isStoryboardHash(hash)) throw new Error('Invalid storyboard hash');
  return path.join(clipDir(clipId), `storyboard-${hash}.json`);
}

/** @param {string} clipId */
export function videoPath(clipId) {
  return path.join(rawRoot(), `${requireClipId(clipId)}.webm`);
}
