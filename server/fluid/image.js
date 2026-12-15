/**
 * Pixel work on recorded frames: crop, zoom, resize and contact sheets, all
 * as JPEG. Everything goes through `sharp` (libvips), loaded on first use so a
 * missing platform build never stops the server; callers then return frames
 * as they are and say so.
 *
 * Marks and tile numbers are drawn as SVG shapes, never text, so nothing here
 * depends on the fonts a machine happens to have.
 */

/** @type {Promise<any> | null} */
let loading = null;

/** The `sharp` factory, or null when it cannot load on this machine. */
export async function loadSharp() {
  if (!loading) {
    loading = import('sharp')
      .then(module => {
        const sharp = module.default ?? module;
        // Frames are small and few; keep libvips from holding a large cache.
        try { sharp.cache({ memory: 64, items: 50, files: 0 }); } catch { /* older builds */ }
        return sharp;
      })
      .catch(error => {
        console.warn('[fluid] image library unavailable:', error instanceof Error ? error.message : error);
        return null;
      });
  }
  return loading;
}

/** For tests: forget a failed or replaced load. */
export function resetSharpForTests() {
  loading = null;
}

export const JPEG_QUALITY = 85;
/** Never send the model a crop smaller than this on its long edge; small regions are enlarged. */
export const MIN_CROP_LONG_EDGE = 640;
/** Enlarging past this adds blur, not detail. */
export const MAX_ZOOM = 4;

/**
 * @typedef {{ x: number, y: number, w: number, h: number }} FluidRegion
 * Fractions of the frame, 0–1, from the top left.
 */

/** @param {unknown} value @returns {FluidRegion | null} */
export function normalizeRegion(value) {
  if (!value || typeof value !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  const read = key => (typeof row[key] === 'number' && Number.isFinite(row[key]) ? /** @type {number} */ (row[key]) : NaN);
  let x = read('x'), y = read('y'), w = read('w'), h = read('h');
  if ([x, y, w, h].some(Number.isNaN)) return null;
  x = Math.min(1, Math.max(0, x));
  y = Math.min(1, Math.max(0, y));
  w = Math.min(1 - x, Math.max(0, w));
  h = Math.min(1 - y, Math.max(0, h));
  if (w < 0.01 || h < 0.01) return null;
  return { x, y, w, h };
}

/**
 * A region of `scale` of the frame each way, centred on a point and kept inside.
 * @param {{ x: number, y: number }} point
 * @param {number} scale
 * @returns {FluidRegion}
 */
export function regionAround(point, scale) {
  const w = Math.min(1, Math.max(0.05, scale));
  const h = w;
  return {
    x: Math.min(1 - w, Math.max(0, point.x - w / 2)),
    y: Math.min(1 - h, Math.max(0, point.y - h / 2)),
    w,
    h,
  };
}

/**
 * The pixel box of a region in a `width`×`height` image.
 * @param {FluidRegion} region
 * @param {number} width
 * @param {number} height
 */
export function regionPixels(region, width, height) {
  const left = Math.min(width - 1, Math.max(0, Math.floor(region.x * width)));
  const top = Math.min(height - 1, Math.max(0, Math.floor(region.y * height)));
  const right = Math.min(width, Math.max(left + 1, Math.ceil((region.x + region.w) * width)));
  const bottom = Math.min(height, Math.max(top + 1, Math.ceil((region.y + region.h) * height)));
  return { left, top, width: right - left, height: bottom - top };
}

/**
 * Output size: fit `longEdge`, and enlarge a small crop up to `minLongEdge`
 * (never past MAX_ZOOM).
 * @param {number} width
 * @param {number} height
 * @param {{ longEdge: number, minLongEdge?: number }} target
 */
export function outputSize(width, height, { longEdge, minLongEdge = 0 }) {
  const long = Math.max(width, height);
  let scale = long > longEdge ? longEdge / long : 1;
  if (long * scale < minLongEdge) scale = Math.min(MAX_ZOOM, minLongEdge / long);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
}

/**
 * Rings at click points (fractions of the output image), drawn as SVG.
 * @param {number} width
 * @param {number} height
 * @param {{ x: number, y: number }[]} points
 */
function ringsSvg(width, height, points) {
  const radius = Math.max(10, Math.round(Math.min(width, height) * 0.035));
  const stroke = Math.max(2, Math.round(radius / 4));
  const rings = points.map(point => {
    const cx = Math.round(point.x * width);
    const cy = Math.round(point.y * height);
    return `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="none" stroke="#000" stroke-opacity="0.55" stroke-width="${stroke + 2}"/>`
      + `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="none" stroke="#ff3b30" stroke-width="${stroke}"/>`;
  }).join('');
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${rings}</svg>`);
}

/**
 * Crop a region out of a JPEG and fit it, with optional click rings. With no
 * region the whole frame is fitted.
 * @param {Buffer} bytes
 * @param {{ region?: FluidRegion | null, longEdge: number, minLongEdge?: number, marks?: { x: number, y: number }[] }} options
 *   `marks` are fractions of the whole frame; ones outside the region are left out.
 * @returns {Promise<{ bytes: Buffer, width: number, height: number, source: { width: number, height: number }, scale: number } | null>}
 */
export async function cropFrame(bytes, { region = null, longEdge, minLongEdge = 0, marks = [] }) {
  const sharp = await loadSharp();
  if (!sharp) return null;
  const image = sharp(bytes, { failOn: 'error' });
  const meta = await image.metadata();
  const sourceWidth = meta.width ?? 0;
  const sourceHeight = meta.height ?? 0;
  if (!sourceWidth || !sourceHeight) return null;
  const box = region ? regionPixels(region, sourceWidth, sourceHeight) : { left: 0, top: 0, width: sourceWidth, height: sourceHeight };
  const size = outputSize(box.width, box.height, { longEdge, minLongEdge: region ? minLongEdge : 0 });
  let pipeline = sharp(bytes, { failOn: 'error' });
  if (region) pipeline = pipeline.extract(box);
  pipeline = pipeline.resize(size.width, size.height, { fit: 'fill', kernel: 'lanczos3' });
  const inside = marks
    .map(mark => ({
      x: (mark.x * sourceWidth - box.left) / box.width,
      y: (mark.y * sourceHeight - box.top) / box.height,
    }))
    .filter(point => point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1);
  if (inside.length) {
    pipeline = sharp(await pipeline.toBuffer())
      .composite([{ input: ringsSvg(size.width, size.height, inside), top: 0, left: 0 }]);
  }
  const output = await pipeline.jpeg({ quality: JPEG_QUALITY, mozjpeg: false }).toBuffer();
  return {
    bytes: output,
    width: size.width,
    height: size.height,
    source: { width: sourceWidth, height: sourceHeight },
    scale: size.scale,
  };
}

/** 3×5 pixel digits, row by row, for tile numbers that need no font. */
const DIGITS = [
  '111101101101111', '010110010010111', '111001111100111', '111001111001111', '101101111001001',
  '111100111001111', '111100111101111', '111001001001001', '111101111101111', '111101111001111',
];

/** A number drawn as filled squares on a dark plate, top-left at (x, y). */
function numberSvg(value, x, y, cell) {
  const text = String(value);
  const pad = cell;
  const plateW = text.length * 4 * cell - cell + pad * 2;
  const plateH = 5 * cell + pad * 2;
  let shapes = `<rect x="${x}" y="${y}" width="${plateW}" height="${plateH}" rx="${cell}" fill="#000" fill-opacity="0.7"/>`;
  [...text].forEach((char, index) => {
    const bits = DIGITS[Number(char)] ?? DIGITS[0];
    for (let i = 0; i < 15; i += 1) {
      if (bits[i] !== '1') continue;
      const cx = x + pad + index * 4 * cell + (i % 3) * cell;
      const cy = y + pad + Math.floor(i / 3) * cell;
      shapes += `<rect x="${cx}" y="${cy}" width="${cell}" height="${cell}" fill="#fff"/>`;
    }
  });
  return shapes;
}

/**
 * Tile JPEG frames into one numbered sheet, left to right, top to bottom.
 * @param {Buffer[]} frames
 * @param {{ tileLongEdge: number, columns?: number, gap?: number }} options
 * @returns {Promise<{ bytes: Buffer, width: number, height: number, columns: number, rows: number } | null>}
 */
export async function contactSheet(frames, { tileLongEdge, columns, gap = 4 }) {
  const sharp = await loadSharp();
  if (!sharp || !frames.length) return null;
  const first = await sharp(frames[0]).metadata();
  if (!first.width || !first.height) return null;
  const tile = outputSize(first.width, first.height, { longEdge: tileLongEdge });
  const cols = Math.max(1, Math.min(frames.length, columns ?? (frames.length <= 3 ? frames.length : frames.length <= 4 ? 2 : frames.length <= 9 ? 3 : 4)));
  const rows = Math.ceil(frames.length / cols);
  const width = cols * tile.width + (cols - 1) * gap;
  const height = rows * tile.height + (rows - 1) * gap;
  const cell = Math.max(2, Math.round(tile.height / 60));
  const layers = [];
  let numbers = '';
  for (let i = 0; i < frames.length; i += 1) {
    const left = (i % cols) * (tile.width + gap);
    const top = Math.floor(i / cols) * (tile.height + gap);
    const input = await sharp(frames[i]).resize(tile.width, tile.height, { fit: 'fill' }).toBuffer();
    layers.push({ input, left, top });
    numbers += numberSvg(i + 1, left + cell, top + cell, cell);
  }
  layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${numbers}</svg>`), left: 0, top: 0 });
  const bytes = await sharp({ create: { width, height, channels: 3, background: { r: 24, g: 24, b: 27 } } })
    .composite(layers)
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
  return { bytes, width, height, columns: cols, rows };
}

/**
 * Fit a JPEG inside `longEdge` (never enlarged); the input when it already fits
 * or the library is missing.
 * @param {Buffer} bytes
 * @param {number} longEdge
 */
export async function fitJpeg(bytes, longEdge) {
  const result = await cropFrame(bytes, { longEdge });
  if (!result) return { bytes, width: null, height: null, resized: false };
  if (result.scale >= 1) return { bytes, width: result.source.width, height: result.source.height, resized: false };
  return { bytes: result.bytes, width: result.width, height: result.height, resized: true };
}
