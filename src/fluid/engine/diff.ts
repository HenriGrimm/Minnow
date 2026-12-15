/**
 * Luma math for the sampler: thumbnails, changed area, change box, signature.
 * Pure and allocation-light; runs in the worker at ~10 fps on 96×60 pixels.
 */

import {
  BLOCK_MIN_PIXELS,
  GRID_COLS,
  GRID_ROWS,
  PIXEL_DELTA,
  SIG_COLS,
  SIG_ROWS,
  THUMB_H,
  THUMB_W,
} from './constants';

export interface LumaThumb {
  w: number;
  h: number;
  /** One byte of luma per pixel, row-major. */
  data: Uint8Array;
}

export interface ChangeBox { x: number; y: number; w: number; h: number }

export interface LumaDiff {
  /** Fraction of pixels whose luma moved by more than the threshold. */
  area: number;
  /** Bounding box (0–1) of grid blocks with enough changed pixels; absent when none did. */
  box?: ChangeBox;
}

/** RGBA bytes (ImageData) → luma, Rec. 601 weights in integer math. */
export function lumaFromRgba(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number): LumaThumb {
  const data = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < data.length; i += 1, p += 4) {
    data[i] = (rgba[p]! * 77 + rgba[p + 1]! * 150 + rgba[p + 2]! * 29) >> 8;
  }
  return { w, h, data };
}

/** Changed area and box between two thumbnails of the same size. */
export function diffLuma(
  previous: LumaThumb,
  next: LumaThumb,
  options: { threshold?: number; cols?: number; rows?: number; blockMin?: number } = {},
): LumaDiff {
  const { w, h } = next;
  if (previous.w !== w || previous.h !== h) return { area: 1, box: { x: 0, y: 0, w: 1, h: 1 } };
  const threshold = options.threshold ?? PIXEL_DELTA;
  const cols = options.cols ?? GRID_COLS;
  const rows = options.rows ?? GRID_ROWS;
  const blockMin = options.blockMin ?? BLOCK_MIN_PIXELS;
  const blocks = new Uint16Array(cols * rows);
  const a = previous.data;
  const b = next.data;
  let changed = 0;
  for (let y = 0; y < h; y += 1) {
    const row = Math.min(rows - 1, Math.floor((y * rows) / h));
    const offset = y * w;
    for (let x = 0; x < w; x += 1) {
      const delta = a[offset + x]! - b[offset + x]!;
      if (delta > threshold || delta < -threshold) {
        changed += 1;
        blocks[row * cols + Math.min(cols - 1, Math.floor((x * cols) / w))] += 1;
      }
    }
  }
  const area = changed / (w * h);
  let minCol = cols;
  let maxCol = -1;
  let minRow = rows;
  let maxRow = -1;
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      if (blocks[row * cols + col]! < blockMin) continue;
      if (col < minCol) minCol = col;
      if (col > maxCol) maxCol = col;
      if (row < minRow) minRow = row;
      if (row > maxRow) maxRow = row;
    }
  }
  const rounded = Math.round(area * 10000) / 10000;
  if (maxCol < 0) return { area: rounded };
  return {
    area: rounded,
    box: {
      x: minCol / cols,
      y: minRow / rows,
      w: (maxCol - minCol + 1) / cols,
      h: (maxRow - minRow + 1) / rows,
    },
  };
}

/** Mean luma per cell of an 8×5 grid: 40 values 0–255. */
export function lumaSignature(thumb: LumaThumb, cols = SIG_COLS, rows = SIG_ROWS): number[] {
  const sums = new Float64Array(cols * rows);
  const counts = new Uint32Array(cols * rows);
  const { w, h, data } = thumb;
  for (let y = 0; y < h; y += 1) {
    const row = Math.min(rows - 1, Math.floor((y * rows) / h));
    for (let x = 0; x < w; x += 1) {
      const cell = row * cols + Math.min(cols - 1, Math.floor((x * cols) / w));
      sums[cell] += data[y * w + x]!;
      counts[cell] += 1;
    }
  }
  const out: number[] = [];
  for (let i = 0; i < sums.length; i += 1) out.push(counts[i] ? Math.round(sums[i]! / counts[i]!) : 0);
  return out;
}

/** Thumbnail size the sampler draws into. */
export const THUMB_SIZE = { w: THUMB_W, h: THUMB_H } as const;

/** Fit `w × h` inside `longEdge`, never upscaling; even sizes, which encoders prefer. */
export function scaleToLongEdge(w: number, h: number, longEdge: number): { w: number; h: number } {
  const scale = Math.min(1, longEdge / Math.max(1, w, h));
  const even = (value: number) => Math.max(2, Math.round((value * scale) / 2) * 2);
  return { w: even(w), h: even(h) };
}
