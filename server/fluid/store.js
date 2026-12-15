/**
 * Fluid clip store: one folder per recording under `~/.minnow/fluid/clips`.
 *
 * The manifest is the only mutable file. Frames, the playback video and the
 * storyboard images are written once; storyboards and their images are
 * content-addressed, so a message that references a storyboard hash always
 * projects the same bytes (the provider prompt cache depends on it).
 *
 * Every manifest write goes through a per-clip queue and a temp-file rename, so
 * a crash mid-write leaves the previous manifest, never half of one.
 *
 * Layout and id patterns: `./paths.js`. Shapes: the clip store contract in
 * `src/lib/fluid-storyboard.d.mts`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import {
  canonicalStoryboardJson,
  storyboardAssetIds,
  validateStoryboard,
} from '../../src/lib/fluid-storyboard.mjs';
import {
  MAX_FRAME_T,
  assetPath,
  clipDir,
  clipsRoot,
  framePath,
  isAssetId,
  isClipId,
  isFrameTime,
  isStoryboardHash,
  manifestPath,
  rawRoot,
  storyboardPath,
  videoPath,
} from './paths.js';

// ── Limits ───────────────────────────────────────────────────────────────────

export const FLUID_LIMITS = Object.freeze({
  // Sized for a 15-minute recording with sharp frames up to 2560 px.
  frameBytes: 6 * 1024 * 1024,
  lowresBytes: 300 * 1024,
  assetBytes: 4 * 1024 * 1024,
  videoChunkBytes: 8 * 1024 * 1024,
  videoBytes: 1536 * 1024 * 1024,
  storyboardBytes: 1024 * 1024,
  candidates: 1200,
  lowres: 4000,
  spans: 600,
  segments: 1200,
  segmentChars: 4000,
  words: 1500,
  events: 4000,
  pointer: 20000,
  storyboardsPerClip: 200,
});

const DETAILS = new Set(['glance', 'standard', 'detailed']);
const SOURCE_KINDS = new Set(['preview', 'window', 'screen', 'region', 'tab']);
const CANDIDATE_REASONS = new Set(['start', 'end', 'settle', 'click', 'interval']);
const TRANSCRIPT_SOURCES = new Set(['stream', 'batch', 'none']);
const CONSOLE_LEVELS = new Set(['error', 'warning']);
const BUTTONS = new Set(['left', 'right', 'middle']);
const MAX_PIXELS = 16384;

// ── Errors ───────────────────────────────────────────────────────────────────

/** A refusal the routes turn into an HTTP status; `code` is stable for callers. */
export class FluidStoreError extends Error {
  /**
   * @param {'invalid' | 'not_found' | 'conflict' | 'too_large' | 'chat_not_found'} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details) {
    super(message);
    this.name = 'FluidStoreError';
    this.code = code;
    if (details) this.details = details;
  }
}

/** @param {string} message @returns {never} */
function invalid(message) {
  throw new FluidStoreError('invalid', message);
}

// ── Chat lookup ──────────────────────────────────────────────────────────────

/**
 * Whether a chat row exists: true, false, or null when the sessions database
 * cannot answer (still opening, locked). Callers never delete on null.
 * @param {string} chatId
 * @returns {Promise<boolean | null>}
 */
async function defaultChatExists(chatId) {
  try {
    const { getSessionsDb } = await import('../config/sessions-db.js');
    return Boolean(getSessionsDb().prepare('SELECT 1 FROM chats WHERE id = ?').get(chatId));
  } catch {
    return null;
  }
}

/** @type {(chatId: string) => Promise<boolean | null>} */
let chatExistsImpl = defaultChatExists;

/** Tests replace the chat lookup; pass null to restore the sessions database. */
export function setFluidChatLookup(lookup) {
  chatExistsImpl = typeof lookup === 'function' ? lookup : defaultChatExists;
}

/** @param {string} chatId */
export function fluidChatExists(chatId) {
  return chatExistsImpl(chatId);
}

// ── Per-clip queue ───────────────────────────────────────────────────────────

/** @type {Map<string, Promise<unknown>>} */
const queues = new Map();

/**
 * Run `work` after every earlier write to the same clip has settled.
 * @template T
 * @param {string} clipId
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
function withClip(clipId, work) {
  const previous = queues.get(clipId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  const settled = next.catch(() => {});
  queues.set(clipId, settled);
  void settled.then(() => {
    if (queues.get(clipId) === settled) queues.delete(clipId);
  });
  return next;
}

// ── Files ────────────────────────────────────────────────────────────────────

/**
 * @param {string} file
 * @param {string | Buffer} data
 */
async function writeAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(temp, data);
    await fsp.rename(temp, file);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** @param {Buffer} bytes */
export function isJpeg(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/** @param {Buffer} bytes */
function isWebmStart(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
}

/** `a_` + first 24 hex of the bytes' SHA-256. @param {Buffer} bytes */
export function assetIdFor(bytes) {
  return `a_${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 24)}`;
}

/** First 24 hex of the canonical JSON's SHA-256. @param {string} json */
export function storyboardHashFor(json) {
  return crypto.createHash('sha256').update(json).digest('hex').slice(0, 24);
}

/** `c_` + 12 random lowercase hex. */
export function newClipId() {
  return `c_${crypto.randomBytes(6).toString('hex')}`;
}

// ── Field validation ─────────────────────────────────────────────────────────

/** @param {unknown} value */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} [max]
 */
function time(value, field, max = MAX_FRAME_T) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) invalid(`${field} must be a time from 0 to ${max} ms`);
  return Math.round(value);
}

/** @param {unknown} value @param {string} field */
function frameTime(value, field) {
  if (!isFrameTime(value)) invalid(`${field} must be a whole millisecond from 0 to ${MAX_FRAME_T}`);
  return /** @type {number} */ (value);
}

/** @param {unknown} value @param {string} field */
function unit(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) invalid(`${field} must be between 0 and 1`);
  return value;
}

/** @param {unknown} value @param {string} field */
function pixels(value, field) {
  if (!Number.isInteger(value) || /** @type {number} */ (value) < 1 || /** @type {number} */ (value) > MAX_PIXELS) invalid(`${field} must be a pixel size from 1 to ${MAX_PIXELS}`);
  return /** @type {number} */ (value);
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} max
 * @param {{ optional?: boolean, allowEmpty?: boolean }} [options]
 */
function string(value, field, max, { optional = false, allowEmpty = false } = {}) {
  if (value === undefined && optional) return undefined;
  if (typeof value !== 'string') invalid(`${field} must be a string`);
  if (!allowEmpty && !value.trim()) invalid(`${field} must not be empty`);
  if (value.length > max) invalid(`${field} is longer than ${max} characters`);
  if (/[\u0000]/.test(value)) invalid(`${field} contains a null character`);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} max
 */
function list(value, field, max) {
  if (!Array.isArray(value)) invalid(`${field} must be an array`);
  if (value.length > max) invalid(`${field} holds more than ${max} entries`);
  return value;
}

/** @param {unknown} value @param {string} field */
function rect(value, field) {
  if (!isRecord(value)) invalid(`${field} must be a rectangle`);
  const r = /** @type {Record<string, unknown>} */ (value);
  return { x: unit(r.x, `${field}.x`), y: unit(r.y, `${field}.y`), w: unit(r.w, `${field}.w`), h: unit(r.h, `${field}.h`) };
}

/** @param {unknown} value @param {string} field */
function signature(value, field) {
  const sig = list(value, field, 40);
  if (sig.length !== 40 || sig.some(v => !Number.isInteger(v) || v < 0 || v > 255)) invalid(`${field} must be 40 values from 0 to 255`);
  return [...sig];
}

/** @param {unknown} value */
export function normalizeSource(value) {
  if (!isRecord(value)) invalid('source must be an object');
  const s = /** @type {Record<string, unknown>} */ (value);
  if (!SOURCE_KINDS.has(/** @type {string} */ (s.kind))) invalid('source.kind is not a known source');
  const detail = string(s.detail, 'source.detail', 400, { optional: true, allowEmpty: true });
  return {
    kind: /** @type {string} */ (s.kind),
    label: string(s.label, 'source.label', 120),
    ...(detail ? { detail } : {}),
    width: pixels(s.width, 'source.width'),
    height: pixels(s.height, 'source.height'),
  };
}

/** @param {unknown} value */
function detail(value) {
  if (!DETAILS.has(/** @type {string} */ (value))) invalid('detail must be glance, standard or detailed');
  return /** @type {string} */ (value);
}

/** @param {unknown} value @param {number} i */
function candidate(value, i) {
  const f = `candidates[${i}]`;
  if (!isRecord(value)) invalid(`${f} must be an object`);
  const c = /** @type {Record<string, unknown>} */ (value);
  const reasons = list(c.reasons, `${f}.reasons`, 8);
  if (reasons.some(r => !CANDIDATE_REASONS.has(r))) invalid(`${f}.reasons holds an unknown reason`);
  return {
    t: frameTime(c.t, `${f}.t`),
    w: pixels(c.w, `${f}.w`),
    h: pixels(c.h, `${f}.h`),
    reasons: [...new Set(reasons)],
    change: unit(c.change, `${f}.change`),
    ...(c.box !== undefined ? { box: rect(c.box, `${f}.box`) } : {}),
    ...(c.sig !== undefined ? { sig: signature(c.sig, `${f}.sig`) } : {}),
  };
}

/** @param {unknown} value @param {number} i */
function lowresFrame(value, i) {
  const f = `lowres[${i}]`;
  if (!isRecord(value)) invalid(`${f} must be an object`);
  const l = /** @type {Record<string, unknown>} */ (value);
  if (l.burst !== undefined && typeof l.burst !== 'boolean') invalid(`${f}.burst must be a boolean`);
  return {
    t: frameTime(l.t, `${f}.t`),
    w: pixels(l.w, `${f}.w`),
    h: pixels(l.h, `${f}.h`),
    change: unit(l.change, `${f}.change`),
    ...(l.burst ? { burst: true } : {}),
    ...(l.sig !== undefined ? { sig: signature(l.sig, `${f}.sig`) } : {}),
  };
}

/** @param {unknown} value @param {number} i */
function span(value, i) {
  const f = `motion[${i}]`;
  if (!isRecord(value)) invalid(`${f} must be an object`);
  const s = /** @type {Record<string, unknown>} */ (value);
  const from = time(s.from, `${f}.from`);
  const to = time(s.to, `${f}.to`);
  if (to < from) invalid(`${f} ends before it starts`);
  return { from, to };
}

/** @param {unknown} value @param {number} i */
function segment(value, i) {
  const f = `segments[${i}]`;
  if (!isRecord(value)) invalid(`${f} must be an object`);
  const s = /** @type {Record<string, unknown>} */ (value);
  const from = time(s.from, `${f}.from`);
  const to = time(s.to, `${f}.to`);
  if (to < from) invalid(`${f} ends before it starts`);
  const out = { from, to, text: string(s.text, `${f}.text`, FLUID_LIMITS.segmentChars, { allowEmpty: true }) };
  if (s.words !== undefined) {
    const words = list(s.words, `${f}.words`, FLUID_LIMITS.words).map((word, j) => {
      if (!isRecord(word)) invalid(`${f}.words[${j}] must be an object`);
      const w = /** @type {Record<string, unknown>} */ (word);
      return { t: time(w.t, `${f}.words[${j}].t`), w: string(w.w, `${f}.words[${j}].w`, 200, { allowEmpty: true }) };
    });
    return { ...out, words };
  }
  return out;
}

/** @param {unknown} value @param {string} field */
function clickTarget(value, field) {
  if (!isRecord(value)) invalid(`${field} must be an object`);
  const t = /** @type {Record<string, unknown>} */ (value);
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, max] of /** @type {const} */ ([['role', 80], ['name', 400], ['text', 400], ['selector', 600], ['tag', 40]])) {
    const v = string(t[key], `${field}.${key}`, max, { optional: true, allowEmpty: true });
    if (v) out[key] = v;
  }
  return out;
}

/** @param {unknown} value @param {number} i */
function fluidEvent(value, i) {
  const f = `events[${i}]`;
  if (!isRecord(value)) invalid(`${f} must be an object`);
  const e = /** @type {Record<string, unknown>} */ (value);
  const t = time(e.t, `${f}.t`);
  switch (e.kind) {
    case 'click': {
      if (e.button !== undefined && !BUTTONS.has(/** @type {string} */ (e.button))) invalid(`${f}.button is not a mouse button`);
      return {
        t, kind: 'click',
        ...(e.x !== undefined ? { x: unit(e.x, `${f}.x`) } : {}),
        ...(e.y !== undefined ? { y: unit(e.y, `${f}.y`) } : {}),
        ...(e.button !== undefined ? { button: e.button } : {}),
        ...(e.target !== undefined ? { target: clickTarget(e.target, `${f}.target`) } : {}),
      };
    }
    case 'console': {
      if (!CONSOLE_LEVELS.has(/** @type {string} */ (e.level))) invalid(`${f}.level must be error or warning`);
      const source = string(e.source, `${f}.source`, 600, { optional: true, allowEmpty: true });
      return { t, kind: 'console', level: e.level, text: string(e.text, `${f}.text`, 2000, { allowEmpty: true }), ...(source ? { source } : {}) };
    }
    case 'exception': {
      const source = string(e.source, `${f}.source`, 600, { optional: true, allowEmpty: true });
      return { t, kind: 'exception', text: string(e.text, `${f}.text`, 2000, { allowEmpty: true }), ...(source ? { source } : {}) };
    }
    case 'network': {
      if (!Number.isInteger(e.status) || /** @type {number} */ (e.status) < 0 || /** @type {number} */ (e.status) > 999) invalid(`${f}.status must be an HTTP status or 0`);
      const error = string(e.error, `${f}.error`, 400, { optional: true, allowEmpty: true });
      return {
        t, kind: 'network',
        method: string(e.method, `${f}.method`, 16),
        url: string(e.url, `${f}.url`, 2048),
        status: e.status,
        ...(error ? { error } : {}),
      };
    }
    case 'navigate': {
      const title = string(e.title, `${f}.title`, 400, { optional: true, allowEmpty: true });
      return { t, kind: 'navigate', url: string(e.url, `${f}.url`, 2048), ...(title ? { title } : {}) };
    }
    case 'pause':
    case 'resume':
      return { t, kind: e.kind };
    default:
      return invalid(`${f}.kind is not a known event`);
  }
}

/** @param {unknown} value @param {number} i */
function pointerSample(value, i) {
  const f = `pointer[${i}]`;
  if (!isRecord(value)) invalid(`${f} must be an object`);
  const p = /** @type {Record<string, unknown>} */ (value);
  return { t: time(p.t, `${f}.t`), x: unit(p.x, `${f}.x`), y: unit(p.y, `${f}.y`) };
}

const PATCH_FIELDS = new Set([
  'state', 'detail', 'durationMs', 'source', 'candidates', 'lowres', 'motion', 'segments',
  'transcriptSource', 'transcriptEdited', 'events', 'pointer',
]);

/**
 * Validate a PATCH body and return only the fields it sets, normalized.
 * @param {unknown} body
 */
export function normalizeClipPatch(body) {
  if (!isRecord(body)) invalid('Body must be an object');
  const b = /** @type {Record<string, unknown>} */ (body);
  for (const key of Object.keys(b)) if (!PATCH_FIELDS.has(key)) invalid(`Unknown field: ${key}`);
  /** @type {Record<string, unknown>} */
  const out = {};
  if (b.state !== undefined) {
    if (b.state !== 'ready') invalid('state can only be set to ready');
    out.state = 'ready';
  }
  if (b.detail !== undefined) out.detail = detail(b.detail);
  if (b.durationMs !== undefined) out.durationMs = time(b.durationMs, 'durationMs');
  if (b.source !== undefined) out.source = normalizeSource(b.source);
  if (b.candidates !== undefined) out.candidates = list(b.candidates, 'candidates', FLUID_LIMITS.candidates).map(candidate);
  if (b.lowres !== undefined) out.lowres = list(b.lowres, 'lowres', FLUID_LIMITS.lowres).map(lowresFrame);
  if (b.motion !== undefined) out.motion = list(b.motion, 'motion', FLUID_LIMITS.spans).map(span);
  if (b.segments !== undefined) out.segments = list(b.segments, 'segments', FLUID_LIMITS.segments).map(segment);
  if (b.transcriptSource !== undefined) {
    if (!TRANSCRIPT_SOURCES.has(/** @type {string} */ (b.transcriptSource))) invalid('transcriptSource must be stream, batch or none');
    out.transcriptSource = b.transcriptSource;
  }
  if (b.transcriptEdited !== undefined) {
    if (typeof b.transcriptEdited !== 'boolean') invalid('transcriptEdited must be a boolean');
    out.transcriptEdited = b.transcriptEdited;
  }
  if (b.events !== undefined) out.events = list(b.events, 'events', FLUID_LIMITS.events).map(fluidEvent);
  if (b.pointer !== undefined) out.pointer = list(b.pointer, 'pointer', FLUID_LIMITS.pointer).map(pointerSample);
  return out;
}

// ── Manifest ─────────────────────────────────────────────────────────────────

/**
 * @param {string} clipId
 * @returns {Promise<import('../../src/lib/fluid-storyboard.mjs').FluidClipManifest | null>}
 */
export async function readClipManifest(clipId) {
  if (!isClipId(clipId)) return null;
  try {
    const parsed = JSON.parse(await fsp.readFile(manifestPath(clipId), 'utf8'));
    return isRecord(parsed) && parsed.clipId === clipId ? parsed : null;
  } catch {
    return null;
  }
}

/** @param {string} clipId */
async function requireManifest(clipId) {
  const manifest = await readClipManifest(clipId);
  if (!manifest) throw new FluidStoreError('not_found', 'Recording not found');
  return manifest;
}

/** @param {{ clipId: string }} manifest */
async function writeManifest(manifest) {
  await writeAtomic(manifestPath(manifest.clipId), `${JSON.stringify(manifest)}\n`);
}

/**
 * @param {{ chatId: unknown, source: unknown, detail: unknown }} request
 * @param {{ now?: number }} [options]
 */
export async function createClip(request, { now = Date.now() } = {}) {
  if (!isRecord(request)) invalid('Body must be an object');
  const chatId = string(request.chatId, 'chatId', 160);
  const source = normalizeSource(request.source);
  const level = detail(request.detail);
  const exists = await fluidChatExists(chatId);
  if (exists !== true) throw new FluidStoreError('chat_not_found', 'Conversation does not exist');
  let clipId = newClipId();
  while (fs.existsSync(clipDir(clipId))) clipId = newClipId();
  const manifest = {
    version: 1,
    clipId,
    chatId,
    state: 'recording',
    createdAt: now,
    source,
    detail: level,
    durationMs: 0,
    candidates: [],
    lowres: [],
    motion: [],
    segments: [],
    transcriptSource: 'none',
    events: [],
    pointer: [],
    storyboards: [],
  };
  return withClip(clipId, async () => {
    await fsp.mkdir(clipDir(clipId), { recursive: true });
    await writeManifest(manifest);
    return manifest;
  });
}

/**
 * @param {string} clipId
 * @param {unknown} body
 */
export async function patchClip(clipId, body) {
  const patch = normalizeClipPatch(body);
  return withClip(clipId, async () => {
    const manifest = await requireManifest(clipId);
    if (manifest.state === 'sent') throw new FluidStoreError('conflict', 'This recording was already sent and can no longer change');
    const next = { ...manifest, ...patch };
    await writeManifest(next);
    return next;
  });
}

/**
 * Mark a clip as referenced by a sent message. Idempotent; the first send's time stays.
 * @param {string} clipId
 * @param {{ now?: number }} [options]
 */
export async function markClipSent(clipId, { now = Date.now() } = {}) {
  await withClip(clipId, async () => {
    const manifest = await requireManifest(clipId);
    if (manifest.state === 'sent') return;
    await writeManifest({ ...manifest, state: 'sent', sentAt: manifest.sentAt ?? now });
  });
}

// ── Delete ───────────────────────────────────────────────────────────────────

/** @param {string} clipId */
async function removeClipFiles(clipId) {
  await fsp.rm(clipDir(clipId), { recursive: true, force: true });
  await fsp.rm(videoPath(clipId), { force: true });
}

/**
 * Delete a clip the user discarded. A sent clip belongs to its message and
 * goes only with its chat (`force`).
 * @param {string} clipId
 * @param {{ force?: boolean }} [options]
 */
export async function deleteClip(clipId, { force = false } = {}) {
  if (!isClipId(clipId)) throw new FluidStoreError('not_found', 'Recording not found');
  return withClip(clipId, async () => {
    const manifest = await readClipManifest(clipId);
    if (!manifest && !fs.existsSync(clipDir(clipId))) throw new FluidStoreError('not_found', 'Recording not found');
    if (manifest?.state === 'sent' && !force) throw new FluidStoreError('conflict', 'A sent recording is deleted with its conversation');
    await removeClipFiles(clipId);
  });
}

/** Every clip folder name on disk. */
export async function listClipIds() {
  try {
    const entries = await fsp.readdir(clipsRoot(), { withFileTypes: true });
    return entries.filter(entry => entry.isDirectory() && isClipId(entry.name)).map(entry => entry.name).sort();
  } catch {
    return [];
  }
}

/**
 * Delete every clip a conversation owns, sent or not.
 * @param {string} chatId
 * @returns {Promise<number>}
 */
export async function deleteClipsForChat(chatId) {
  if (typeof chatId !== 'string' || !chatId) return 0;
  let deleted = 0;
  for (const clipId of await listClipIds()) {
    const manifest = await readClipManifest(clipId);
    if (manifest?.chatId !== chatId) continue;
    await withClip(clipId, () => removeClipFiles(clipId));
    deleted += 1;
  }
  return deleted;
}

/**
 * Called after a chat row is deleted. The deletion may sit in a transaction
 * that still rolls back, so the clips go only once the row is really gone.
 * @param {string} chatId
 */
export function scheduleClipCleanupForChat(chatId) {
  if (typeof chatId !== 'string' || !chatId) return;
  setImmediate(() => {
    void (async () => {
      if (!fs.existsSync(clipsRoot())) return;
      if ((await fluidChatExists(chatId)) !== false) return;
      await deleteClipsForChat(chatId);
    })().catch(error => console.warn('[fluid] could not delete a deleted chat\'s recordings:', error?.message ?? error));
  });
}

// ── Frames ───────────────────────────────────────────────────────────────────

/**
 * @param {string} clipId
 * @param {'frame' | 'lowres'} kind
 * @param {number} t
 * @param {Buffer} bytes
 */
export async function writeFrame(clipId, kind, t, bytes) {
  if (!isFrameTime(t)) invalid('Frame time must be a whole millisecond');
  const max = kind === 'lowres' ? FLUID_LIMITS.lowresBytes : FLUID_LIMITS.frameBytes;
  if (bytes.length > max) throw new FluidStoreError('too_large', `Frame is larger than ${Math.round(max / 1024)} KB`);
  if (!isJpeg(bytes)) invalid('Frames must be JPEG');
  return withClip(clipId, async () => {
    const manifest = await requireManifest(clipId);
    if (manifest.state === 'sent') throw new FluidStoreError('conflict', 'This recording was already sent and can no longer change');
    await writeAtomic(framePath(clipId, kind, t), bytes);
  });
}

/**
 * @param {string} clipId
 * @param {'frame' | 'lowres'} kind
 * @param {number} t
 * @returns {Promise<Buffer | null>}
 */
export async function readFrame(clipId, kind, t) {
  if (!isClipId(clipId) || !isFrameTime(t)) return null;
  try {
    return await fsp.readFile(framePath(clipId, kind, t));
  } catch {
    return null;
  }
}

// ── Video ────────────────────────────────────────────────────────────────────

/** @param {string} clipId */
export async function videoSize(clipId) {
  try {
    return (await fsp.stat(videoPath(clipId))).size;
  } catch {
    return 0;
  }
}

/**
 * Append one chunk at `offset`, which must equal the bytes stored so far, so a
 * retried chunk is refused instead of written twice.
 * @param {string} clipId
 * @param {number} offset
 * @param {Buffer} bytes
 * @param {string} [mime]
 */
export async function appendVideo(clipId, offset, bytes, mime = 'video/webm') {
  if (!Number.isSafeInteger(offset) || offset < 0) invalid('offset must be a byte count');
  if (bytes.length === 0) invalid('Empty chunk');
  if (bytes.length > FLUID_LIMITS.videoChunkBytes) throw new FluidStoreError('too_large', 'Video chunk is larger than 8 MB');
  return withClip(clipId, async () => {
    const manifest = await requireManifest(clipId);
    if (manifest.state === 'sent') throw new FluidStoreError('conflict', 'This recording was already sent and can no longer change');
    const size = await videoSize(clipId);
    if (offset !== size) throw new FluidStoreError('conflict', 'Chunk offset does not match the stored video', { size });
    if (size + bytes.length > FLUID_LIMITS.videoBytes) throw new FluidStoreError('too_large', 'Recording video is over the size limit');
    if (size === 0 && !isWebmStart(bytes)) invalid('The video must start with a WebM header');
    await fsp.mkdir(rawRoot(), { recursive: true });
    await fsp.appendFile(videoPath(clipId), bytes);
    const total = size + bytes.length;
    // The first chunk names the codecs; later chunks are continuations of it.
    const type = size > 0 && manifest.video?.mime ? manifest.video.mime
      : typeof mime === 'string' && mime.startsWith('video/webm') ? mime.slice(0, 120) : 'video/webm';
    const next = { ...manifest, video: { mime: type, bytes: total } };
    await writeManifest(next);
    return { size: total };
  });
}

/**
 * Drop a clip's playback video (retention). Frames and storyboards stay.
 * @param {string} clipId
 */
export async function removeVideo(clipId) {
  await withClip(clipId, async () => {
    await fsp.rm(videoPath(clipId), { force: true });
    const manifest = await readClipManifest(clipId);
    if (manifest?.video) {
      const { video: _video, ...rest } = manifest;
      await writeManifest(rest);
    }
  });
}

// ── Assets and storyboards ───────────────────────────────────────────────────

/**
 * Store one storyboard image. The id is the bytes' hash, so a retry is a no-op.
 * @param {string} clipId
 * @param {string} assetId
 * @param {Buffer} bytes
 */
export async function writeAsset(clipId, assetId, bytes) {
  if (!isAssetId(assetId)) invalid('Invalid asset id');
  if (bytes.length > FLUID_LIMITS.assetBytes) throw new FluidStoreError('too_large', 'Image is larger than 4 MB');
  if (!isJpeg(bytes)) invalid('Storyboard images must be JPEG');
  if (assetIdFor(bytes) !== assetId) invalid('Asset id does not match its bytes');
  return withClip(clipId, async () => {
    await requireManifest(clipId);
    const file = assetPath(clipId, assetId);
    if (fs.existsSync(file)) return;
    await writeAtomic(file, bytes);
  });
}

/**
 * @param {string} clipId
 * @param {string} assetId
 * @returns {Promise<Buffer | null>}
 */
export async function readAsset(clipId, assetId) {
  if (!isClipId(clipId) || !isAssetId(assetId)) return null;
  try {
    return await fsp.readFile(assetPath(clipId, assetId));
  } catch {
    return null;
  }
}

/**
 * Validate, freeze and record a storyboard. Idempotent for the same content.
 * @param {string} clipId
 * @param {unknown} value
 * @returns {Promise<{ hash: string }>}
 */
export async function writeStoryboard(clipId, value) {
  const checked = validateStoryboard(value);
  if (!checked.ok) invalid(checked.error);
  const storyboard = checked.value;
  if (storyboard.clipId !== clipId) invalid('Storyboard belongs to another recording');
  const json = canonicalStoryboardJson(storyboard);
  if (Buffer.byteLength(json) > FLUID_LIMITS.storyboardBytes) throw new FluidStoreError('too_large', 'Storyboard is too large');
  const hash = storyboardHashFor(json);
  return withClip(clipId, async () => {
    const manifest = await requireManifest(clipId);
    if (manifest.state === 'recording') throw new FluidStoreError('conflict', 'Stop the recording before freezing a storyboard');
    for (const assetId of storyboardAssetIds(storyboard)) {
      if (!isAssetId(assetId) || !fs.existsSync(assetPath(clipId, assetId))) invalid(`Storyboard image ${assetId} was not uploaded`);
    }
    const file = storyboardPath(clipId, hash);
    if (!fs.existsSync(file)) await writeAtomic(file, json);
    const known = Array.isArray(manifest.storyboards) ? manifest.storyboards : [];
    if (!known.includes(hash)) {
      if (known.length >= FLUID_LIMITS.storyboardsPerClip) throw new FluidStoreError('conflict', 'Too many storyboards for one recording');
      await writeManifest({ ...manifest, storyboards: [...known, hash] });
    }
    return { hash };
  });
}

/**
 * @param {string} clipId
 * @param {string} hash
 * @returns {Promise<string | null>} the stored canonical JSON
 */
export async function readStoryboardJson(clipId, hash) {
  if (!isClipId(clipId) || !isStoryboardHash(hash)) return null;
  try {
    return await fsp.readFile(storyboardPath(clipId, hash), 'utf8');
  } catch {
    return null;
  }
}

/**
 * @param {string} clipId
 * @param {string} hash
 */
export function storyboardExists(clipId, hash) {
  if (!isClipId(clipId) || !isStoryboardHash(hash)) return false;
  return fs.existsSync(storyboardPath(clipId, hash));
}
