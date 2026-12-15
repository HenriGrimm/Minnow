/**
 * Draws what the model receives: keyframes (cropped when the plan says so,
 * with pointer, trail, click and set-of-mark marks) and motion contact sheets.
 * The card previews and the uploaded assets come from the same pixels.
 *
 * Colours are read from the app's `--mn-*` tokens at draw time.
 */

import type {
  FluidKeyframeMarks,
  FluidPlannedKeyframe,
  FluidPlannedMotion,
  FluidPoint,
  FluidSheetLayout,
} from '../../lib/fluid-storyboard.mjs';
import { ASSET_QUALITY } from './constants';

export interface RenderPalette {
  accent: string;
  onAccent: string;
  bg: string;
  fg: string;
  border: string;
  mono: string;
}

/** Resolves tokens through a probe element, so `var()` chains and colour functions come back computed. */
export function readPalette(): RenderPalette {
  const fallback: RenderPalette = { accent: 'Highlight', onAccent: 'HighlightText', bg: 'Canvas', fg: 'CanvasText', border: 'GrayText', mono: 'monospace' };
  if (typeof document === 'undefined' || !document.body) return fallback;
  const probe = document.createElement('span');
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  document.body.appendChild(probe);
  const color = (token: string, fallbackValue: string) => {
    probe.style.color = '';
    probe.style.color = `var(${token})`;
    const value = getComputedStyle(probe).color;
    return value && value !== 'rgba(0, 0, 0, 0)' ? value : fallbackValue;
  };
  const palette: RenderPalette = {
    accent: color('--mn-accent', fallback.accent),
    onAccent: color('--mn-fg-on-accent', fallback.onAccent),
    bg: color('--mn-surface-0', color('--mn-bg', fallback.bg)),
    fg: color('--mn-fg', fallback.fg),
    border: color('--mn-border', fallback.border),
    mono: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || fallback.mono,
  };
  probe.remove();
  return palette;
}

type Canvas2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

interface Surface {
  context: Canvas2D;
  toJpeg: () => Promise<Blob>;
}

function createSurface(width: number, height: number): Surface {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No 2D canvas');
    return { context, toJpeg: () => canvas.convertToBlob({ type: 'image/jpeg', quality: ASSET_QUALITY }) };
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No 2D canvas');
  return {
    context,
    toJpeg: () => new Promise((resolve, reject) => canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('Could not encode an image'))), 'image/jpeg', ASSET_QUALITY)),
  };
}

/** Where tile `index` sits on a sheet. */
export function tileRect(layout: FluidSheetLayout, index: number): { x: number; y: number; w: number; h: number } {
  const gap = (layout as FluidSheetLayout & { gap?: number }).gap ?? 0;
  const col = index % layout.cols;
  const row = Math.floor(index / layout.cols);
  return { x: col * (layout.tileW + gap), y: row * (layout.tileH + gap), w: layout.tileW, h: layout.tileH };
}

/** The largest rect of `w × h` aspect that fits inside `box`, centred. */
export function letterbox(w: number, h: number, box: { x: number; y: number; w: number; h: number }): { x: number; y: number; w: number; h: number } {
  const scale = Math.min(box.w / Math.max(1, w), box.h / Math.max(1, h));
  const outW = Math.max(1, Math.round(w * scale));
  const outH = Math.max(1, Math.round(h * scale));
  return { x: box.x + Math.floor((box.w - outW) / 2), y: box.y + Math.floor((box.h - outH) / 2), w: outW, h: outH };
}

function drawMarks(context: Canvas2D, marks: FluidKeyframeMarks, w: number, h: number, palette: RenderPalette): void {
  const unit = Math.max(w, h) / 100;
  const at = (point: FluidPoint) => ({ x: point.x * w, y: point.y * h });
  context.save();
  context.lineCap = 'round';
  context.lineJoin = 'round';

  if (marks.trail && marks.trail.length > 1) {
    context.globalAlpha = 0.45;
    context.strokeStyle = palette.accent;
    context.lineWidth = Math.max(1.5, unit * 0.3);
    context.beginPath();
    marks.trail.forEach((point, i) => {
      const p = at(point);
      if (i === 0) context.moveTo(p.x, p.y);
      else context.lineTo(p.x, p.y);
    });
    context.stroke();
    context.globalAlpha = 1;
  }

  for (const click of marks.clicks ?? []) {
    const p = at(click);
    const radius = Math.max(4, unit * 0.6);
    context.beginPath();
    context.arc(p.x, p.y, radius + Math.max(1.5, unit * 0.2), 0, Math.PI * 2);
    context.fillStyle = palette.bg;
    context.fill();
    context.beginPath();
    context.arc(p.x, p.y, radius, 0, Math.PI * 2);
    context.fillStyle = palette.accent;
    context.fill();
    if (click.n) drawBadge(context, `${click.n}`, p.x + radius * 1.4, p.y - radius * 1.4, unit, palette);
  }

  if (marks.pointer) {
    const p = at(marks.pointer);
    const radius = Math.max(7, unit * 1.2);
    const line = Math.max(2, unit * 0.35);
    context.beginPath();
    context.arc(p.x, p.y, radius, 0, Math.PI * 2);
    context.strokeStyle = palette.bg;
    context.lineWidth = line + Math.max(2, unit * 0.3);
    context.stroke();
    context.strokeStyle = palette.accent;
    context.lineWidth = line;
    context.stroke();
  }
  context.restore();
}

/** A small filled label with its bottom-left corner near (x, y), kept inside the frame. */
function drawBadge(context: Canvas2D, text: string, x: number, y: number, unit: number, palette: RenderPalette): void {
  const size = Math.max(11, Math.round(unit * 1.5));
  context.save();
  context.font = `700 ${size}px ${palette.mono}`;
  context.textBaseline = 'middle';
  const width = context.measureText(text).width + size * 0.7;
  const height = size * 1.35;
  const canvasW = (context.canvas as { width: number }).width;
  const left = Math.min(Math.max(0, x), canvasW - width);
  const top = Math.max(0, y - height);
  context.fillStyle = palette.accent;
  context.beginPath();
  if ('roundRect' in context) context.roundRect(left, top, width, height, height * 0.3);
  else (context as Canvas2D).rect(left, top, width, height);
  context.fill();
  context.fillStyle = palette.onAccent;
  context.fillText(text, left + size * 0.35, top + height / 2);
  context.restore();
}

/** One keyframe as the model gets it. `image` is the full candidate frame. */
export async function renderKeyframe(image: ImageBitmap, keyframe: FluidPlannedKeyframe, palette: RenderPalette): Promise<Blob> {
  const surface = createSurface(keyframe.w, keyframe.h);
  const { context } = surface;
  context.imageSmoothingQuality = 'high';
  if (keyframe.crop) {
    const sx = keyframe.crop.x * image.width;
    const sy = keyframe.crop.y * image.height;
    const sw = Math.max(1, keyframe.crop.w * image.width);
    const sh = Math.max(1, keyframe.crop.h * image.height);
    context.drawImage(image, sx, sy, sw, sh, 0, 0, keyframe.w, keyframe.h);
  } else {
    context.drawImage(image, 0, 0, keyframe.w, keyframe.h);
  }
  drawMarks(context, keyframe.marks ?? {}, keyframe.w, keyframe.h, palette);
  return surface.toJpeg();
}

/** One contact sheet: tiles in order, letterboxed, numbered from 1 in the corner. */
export async function renderSheet(images: (ImageBitmap | null)[], motion: FluidPlannedMotion, palette: RenderPalette): Promise<Blob> {
  const layout = motion.sheet;
  const surface = createSurface(layout.width, layout.height);
  const { context } = surface;
  context.fillStyle = palette.bg;
  context.fillRect(0, 0, layout.width, layout.height);
  context.imageSmoothingQuality = 'high';
  const badge = Math.max(11, Math.round(layout.tileH / 11));
  images.forEach((image, index) => {
    const tile = tileRect(layout, index);
    if (image) {
      const fit = letterbox(image.width, image.height, tile);
      context.drawImage(image, fit.x, fit.y, fit.w, fit.h);
    }
    context.strokeStyle = palette.border;
    context.lineWidth = 1;
    context.strokeRect(tile.x + 0.5, tile.y + 0.5, tile.w - 1, tile.h - 1);
    const label = String(index + 1);
    context.font = `700 ${badge}px ${palette.mono}`;
    context.textBaseline = 'middle';
    const width = context.measureText(label).width + badge * 0.7;
    const height = badge * 1.35;
    context.fillStyle = palette.accent;
    context.fillRect(tile.x + 3, tile.y + 3, width, height);
    context.fillStyle = palette.onAccent;
    context.fillText(label, tile.x + 3 + badge * 0.35, tile.y + 3 + height / 2);
  });
  return surface.toJpeg();
}

/** `a_` + the first 24 hex of the bytes' SHA-256, the id the server checks. */
export async function assetIdFor(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  const hex = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `a_${hex.slice(0, 24)}`;
}

/** Cache keys: the same plan item renders once per clip. */
export function keyframeKey(keyframe: FluidPlannedKeyframe): string {
  return `k|${keyframe.t}|${keyframe.w}x${keyframe.h}|${JSON.stringify(keyframe.crop ?? null)}|${JSON.stringify(keyframe.marks ?? {})}`;
}

export function motionKey(motion: FluidPlannedMotion): string {
  const layout = motion.sheet;
  return `m|${motion.frames.join(',')}|${layout.cols}x${layout.rows}|${layout.tileW}x${layout.tileH}`;
}
