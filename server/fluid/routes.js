/**
 * Fluid clip routes. Every body is size-checked before it is buffered; every
 * path is rebuilt from ids that match `./paths.js` patterns.
 *
 *   POST   /api/fluid/clips                                  create      → 201 { clip }
 *   GET    /api/fluid/clips/:clipId                          manifest    → { clip }
 *   PATCH  /api/fluid/clips/:clipId                          set fields  → { clip }
 *   DELETE /api/fluid/clips/:clipId                          discard     → 204 (409 once sent)
 *   PUT    /api/fluid/clips/:clipId/frames/:t?kind=frame|lowres   JPEG  → 204
 *   GET    /api/fluid/clips/:clipId/frames/:t?kind=frame|lowres         → image/jpeg
 *   PUT    /api/fluid/clips/:clipId/video?offset=N           WebM chunk  → { size } (409 { size } on a gap)
 *   GET    /api/fluid/clips/:clipId/video                    Range-aware → video/webm
 *   PUT    /api/fluid/clips/:clipId/assets/:assetId          JPEG        → 204
 *   GET    /api/fluid/clips/:clipId/assets/:assetId                      → image/jpeg (immutable)
 *   PUT    /api/fluid/clips/:clipId/storyboard               JSON        → { hash }
 *   GET    /api/fluid/clips/:clipId/storyboards/:hash                    → JSON (immutable)
 *
 * `<img>` and `<video>` reach the GETs with `?token=` (`server/runtime/request-auth.js`).
 */

import fs from 'node:fs';

import { videoPath } from './paths.js';
import {
  FLUID_LIMITS,
  FluidStoreError,
  appendVideo,
  createClip,
  deleteClip,
  patchClip,
  readAsset,
  readClipManifest,
  readFrame,
  readStoryboardJson,
  videoSize,
  writeAsset,
  writeFrame,
  writeStoryboard,
} from './store.js';
import { startFluidRetention } from './retention.js';

const PREFIX = '/api/fluid/';
const CLIP = 'c_[a-f0-9]{12}';
const ROUTES = {
  clips: /^\/api\/fluid\/clips$/,
  clip: new RegExp(`^/api/fluid/clips/(${CLIP})$`),
  frame: new RegExp(`^/api/fluid/clips/(${CLIP})/frames/(\\d{1,7})$`),
  video: new RegExp(`^/api/fluid/clips/(${CLIP})/video$`),
  asset: new RegExp(`^/api/fluid/clips/(${CLIP})/assets/(a_[a-f0-9]{24})$`),
  storyboard: new RegExp(`^/api/fluid/clips/(${CLIP})/storyboard$`),
  storyboardRead: new RegExp(`^/api/fluid/clips/(${CLIP})/storyboards/([a-f0-9]{24})$`),
};
const MAX_JSON_BYTES = 12 * 1024 * 1024;
const IMMUTABLE = 'private, max-age=31536000, immutable';

/** Same headers the issue attachment route sets: bytes from our origin never run as a document. */
function setContentSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  setContentSecurityHeaders(res);
  res.end(JSON.stringify(payload));
}

function sendEmpty(res, status = 204) {
  res.statusCode = status;
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

/**
 * @param {import('http').ServerResponse} res
 * @param {Buffer | string} body
 * @param {string} type
 * @param {string} cache
 */
function sendBytes(res, body, type, cache) {
  res.statusCode = 200;
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Length', String(Buffer.byteLength(body)));
  res.setHeader('Cache-Control', cache);
  setContentSecurityHeaders(res);
  res.end(body);
}

class HttpError extends Error {
  /** @param {number} status @param {string} message @param {Record<string, unknown>} [extra] */
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/**
 * Buffer a request body, refusing it as soon as it passes `max`.
 * @param {import('http').IncomingMessage} req
 * @param {number} max
 * @returns {Promise<Buffer>}
 */
function readBody(req, max) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) {
    return Promise.reject(new HttpError(413, `Body is larger than ${Math.round(max / 1024)} KB`));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    req.on('data', chunk => {
      if (done) return;
      total += chunk.length;
      if (total > max) {
        done = true;
        reject(new HttpError(413, `Body is larger than ${Math.round(max / 1024)} KB`));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', error => { if (!done) { done = true; reject(error); } });
  });
}

/** @param {import('http').IncomingMessage} req */
async function readJson(req) {
  const raw = await readBody(req, MAX_JSON_BYTES);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

/** @param {import('http').IncomingMessage} req @param {string} prefix */
function requireType(req, prefix) {
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!type.startsWith(prefix)) throw new HttpError(415, `Content-Type must be ${prefix}`);
  return type;
}

/** @param {URL} url */
function frameKind(url) {
  const kind = url.searchParams.get('kind') ?? 'frame';
  if (kind !== 'frame' && kind !== 'lowres') throw new HttpError(400, 'kind must be frame or lowres');
  return kind;
}

/** @param {unknown} error */
function storeStatus(error) {
  if (!(error instanceof FluidStoreError)) return null;
  switch (error.code) {
    case 'invalid': return 400;
    case 'not_found':
    case 'chat_not_found': return 404;
    case 'conflict': return 409;
    case 'too_large': return 413;
    default: return 400;
  }
}

/**
 * Parse one `bytes=` range against `size`. Returns null for no Range header,
 * 'invalid' for an unsatisfiable one. Only single ranges are served.
 * @param {string | undefined} header
 * @param {number} size
 * @returns {{ start: number, end: number } | null | 'invalid'}
 */
export function parseRange(header, size) {
  if (typeof header !== 'string' || !header.trim()) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return 'invalid';
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!suffix) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return 'invalid';
  return { start, end };
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {string} clipId
 */
async function serveVideo(req, res, clipId) {
  const manifest = await readClipManifest(clipId);
  const size = manifest ? await videoSize(clipId) : 0;
  if (!manifest || !size) throw new HttpError(404, 'This recording has no video');
  const type = 'video/webm';
  const range = parseRange(req.headers.range, size);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'private, no-cache');
  setContentSecurityHeaders(res);
  if (range === 'invalid') {
    res.statusCode = 416;
    res.setHeader('Content-Range', `bytes */${size}`);
    res.end();
    return;
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  res.statusCode = range ? 206 : 200;
  if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  res.setHeader('Content-Length', String(end - start + 1));
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(videoPath(clipId), { start, end });
    stream.on('error', reject);
    res.on('close', () => { stream.destroy(); resolve(undefined); });
    stream.on('end', resolve);
    stream.pipe(res);
  });
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {URL} url
 */
async function route(req, res, url) {
  const method = req.method ?? 'GET';
  const pathname = url.pathname;
  let m;

  if (ROUTES.clips.test(pathname)) {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const clip = await createClip(await readJson(req));
    sendJson(res, 201, { clip });
    return;
  }

  if ((m = ROUTES.clip.exec(pathname))) {
    const clipId = m[1];
    if (method === 'GET') {
      const clip = await readClipManifest(clipId);
      if (!clip) throw new HttpError(404, 'Recording not found');
      sendJson(res, 200, { clip });
      return;
    }
    if (method === 'PATCH') {
      const clip = await patchClip(clipId, await readJson(req));
      sendJson(res, 200, { clip });
      return;
    }
    if (method === 'DELETE') {
      await deleteClip(clipId);
      sendEmpty(res);
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if ((m = ROUTES.frame.exec(pathname))) {
    const [, clipId, raw] = m;
    const t = Number(raw);
    const kind = frameKind(url);
    if (method === 'PUT') {
      requireType(req, 'image/jpeg');
      const max = kind === 'lowres' ? FLUID_LIMITS.lowresBytes : FLUID_LIMITS.frameBytes;
      await writeFrame(clipId, kind, t, await readBody(req, max));
      sendEmpty(res);
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      const bytes = await readFrame(clipId, kind, t);
      if (!bytes) throw new HttpError(404, 'Frame not found');
      // Frame files are written once; a re-recorded clip gets a new id.
      sendBytes(res, method === 'HEAD' ? Buffer.alloc(0) : bytes, 'image/jpeg', 'private, max-age=86400');
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if ((m = ROUTES.video.exec(pathname))) {
    const clipId = m[1];
    if (method === 'PUT') {
      const type = requireType(req, 'video/webm');
      const raw = url.searchParams.get('offset');
      const offset = raw !== null && /^\d{1,12}$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(offset)) throw new HttpError(400, 'offset must be the byte count already uploaded');
      const bytes = await readBody(req, FLUID_LIMITS.videoChunkBytes);
      const out = await appendVideo(clipId, offset, bytes, type);
      sendJson(res, 200, out);
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      await serveVideo(req, res, clipId);
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if ((m = ROUTES.asset.exec(pathname))) {
    const [, clipId, assetId] = m;
    if (method === 'PUT') {
      requireType(req, 'image/jpeg');
      await writeAsset(clipId, assetId, await readBody(req, FLUID_LIMITS.assetBytes));
      sendEmpty(res);
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      const bytes = await readAsset(clipId, assetId);
      if (!bytes) throw new HttpError(404, 'Image not found');
      sendBytes(res, method === 'HEAD' ? Buffer.alloc(0) : bytes, 'image/jpeg', IMMUTABLE);
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if ((m = ROUTES.storyboard.exec(pathname))) {
    if (method !== 'PUT') throw new HttpError(405, 'Method not allowed');
    const raw = await readBody(req, FLUID_LIMITS.storyboardBytes);
    let value;
    try { value = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON body'); }
    sendJson(res, 200, await writeStoryboard(m[1], value));
    return;
  }

  if ((m = ROUTES.storyboardRead.exec(pathname))) {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const json = await readStoryboardJson(m[1], m[2]);
    if (json === null) throw new HttpError(404, 'Storyboard not found');
    sendBytes(res, method === 'HEAD' ? '' : json, 'application/json; charset=utf-8', IMMUTABLE);
    return;
  }

  throw new HttpError(404, 'Not found');
}

/**
 * Connect middleware for `/api/fluid/*`. Starts the retention sweep once
 * unless `retention: false` (tests).
 * @param {{ retention?: boolean }} [options]
 */
export function createFluidMiddleware({ retention = true } = {}) {
  if (retention) startFluidRetention();
  return async (req, res, next) => {
    const raw = req.url ?? '/';
    if (!raw.startsWith(PREFIX)) {
      next();
      return;
    }
    const url = new URL(raw, 'http://127.0.0.1');
    try {
      await route(req, res, url);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message, ...(error.extra ?? {}) });
        return;
      }
      const status = storeStatus(error);
      if (status) {
        sendJson(res, status, { error: error.message, ...(error.details ?? {}) });
        return;
      }
      console.error('[fluid] request failed:', error);
      sendJson(res, 500, { error: 'Recording storage failed' });
    }
  };
}
