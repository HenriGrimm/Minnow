/**
 * Pure geometry and naming for Fluid's capture broker: no Electron imports, so
 * it tests without a shell. See `documentation/plans/fluid.md` § "Electron: the
 * capture broker".
 */

export interface FluidRectLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FluidDisplayLike {
  id: number | string;
  label?: string;
  internal?: boolean;
  bounds: FluidRectLike;
  workArea?: FluidRectLike;
  size?: { width: number; height: number };
  scaleFactor: number;
}

/** Smallest region worth recording, in DIP. */
export const FLUID_MIN_REGION_DIP = 32;

/**
 * Map a screen point (DIP, global coordinates) into 0–1 coordinates of a
 * display, or of a region inside it. Points outside are dropped (null).
 */
export function mapScreenPointToSource(
  point: { x: number; y: number },
  display: FluidRectLike,
  region?: FluidRectLike | null,
): { x: number; y: number } | null {
  const area = region
    ? { x: display.x + region.x, y: display.y + region.y, width: region.width, height: region.height }
    : display;
  if (!(area.width > 0) || !(area.height > 0)) return null;
  const x = (point.x - area.x) / area.width;
  const y = (point.y - area.y) / area.height;
  if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return null;
  return { x: round4(x), y: round4(y) };
}

/** Map a guest view point (DIP inside the view) to 0–1 of the view. */
export function mapViewPointToSource(
  point: { x: number; y: number },
  size: { width: number; height: number },
): { x: number; y: number } | null {
  if (!(size.width > 0) || !(size.height > 0)) return null;
  const x = point.x / size.width;
  const y = point.y / size.height;
  if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return null;
  return { x: round4(x), y: round4(y) };
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * The drag box from two points inside one display, relative to that display,
 * in whole DIP, clamped to it. Null when smaller than the minimum.
 */
export function normalizeRegionRect(
  start: { x: number; y: number },
  end: { x: number; y: number },
  display: { width: number; height: number },
): FluidRectLike | null {
  const clampX = (v: number): number => Math.min(Math.max(v, 0), display.width);
  const clampY = (v: number): number => Math.min(Math.max(v, 0), display.height);
  const x0 = clampX(Math.min(start.x, end.x));
  const y0 = clampY(Math.min(start.y, end.y));
  const x1 = clampX(Math.max(start.x, end.x));
  const y1 = clampY(Math.max(start.y, end.y));
  const rect = {
    x: Math.round(x0),
    y: Math.round(y0),
    width: Math.round(x1 - x0),
    height: Math.round(y1 - y0),
  };
  if (rect.width < FLUID_MIN_REGION_DIP || rect.height < FLUID_MIN_REGION_DIP) return null;
  return rect;
}

/** True when a renderer-supplied region rect is sane for a display of this size. */
export function isValidRegionRect(rect: unknown, display: { width: number; height: number }): rect is FluidRectLike {
  if (!rect || typeof rect !== 'object') return false;
  const r = rect as Record<string, unknown>;
  const values = [r.x, r.y, r.width, r.height];
  if (!values.every(v => typeof v === 'number' && Number.isFinite(v))) return false;
  const { x, y, width, height } = r as unknown as FluidRectLike;
  return x >= 0 && y >= 0 && width >= FLUID_MIN_REGION_DIP && height >= FLUID_MIN_REGION_DIP &&
    x + width <= display.width + 1 && y + height <= display.height + 1;
}

/**
 * A region (display DIP) as a crop of the captured screen frame (pixels).
 * Even-aligned, because 4:2:0 frames cannot start or end on an odd pixel, and
 * clamped to the frame.
 */
export function regionCropPixels(
  rect: FluidRectLike,
  scaleFactor: number,
  frame: { width: number; height: number },
): FluidRectLike {
  const scale = scaleFactor > 0 ? scaleFactor : 1;
  const even = (v: number): number => Math.max(0, Math.floor(v / 2) * 2);
  let x = even(rect.x * scale);
  let y = even(rect.y * scale);
  x = Math.min(x, even(Math.max(0, frame.width - 2)));
  y = Math.min(y, even(Math.max(0, frame.height - 2)));
  const width = Math.max(2, Math.min(even(rect.width * scale), even(frame.width - x)));
  const height = Math.max(2, Math.min(even(rect.height * scale), even(frame.height - y)));
  return { x, y, width, height };
}

/** Pixel size of a display: DIP × scale factor. */
export function displayPixelSize(display: FluidDisplayLike): { width: number; height: number } {
  const size = display.size ?? { width: display.bounds.width, height: display.bounds.height };
  const scale = display.scaleFactor > 0 ? display.scaleFactor : 1;
  return { width: Math.round(size.width * scale), height: Math.round(size.height * scale) };
}

/** "Built-in display", the OS label, or "Display N" (1-based, in OS order). */
export function screenLabel(display: Pick<FluidDisplayLike, 'label' | 'internal'>, index: number): string {
  if (display.internal) return 'Built-in display';
  const label = typeof display.label === 'string' ? display.label.trim() : '';
  if (label && !/^\\\\\.\\DISPLAY\d+$/i.test(label)) return label.slice(0, 80);
  return `Display ${index + 1}`;
}

/**
 * The display a capturer screen source belongs to. `display_id` is empty on
 * some platforms; then the source order (`screen:N:0`) is the display order.
 */
export function matchScreenSourceToDisplay<T extends { id: number | string }>(
  source: { id: string; display_id?: string },
  displays: readonly T[],
): { display: T; index: number } | null {
  if (source.display_id) {
    const index = displays.findIndex(d => String(d.id) === source.display_id);
    if (index >= 0) return { display: displays[index]!, index };
  }
  const ordinal = /^screen:(\d+):/.exec(source.id)?.[1];
  if (ordinal !== undefined) {
    const index = Number(ordinal);
    if (index >= 0 && index < displays.length) return { display: displays[index]!, index };
  }
  return displays.length === 1 ? { display: displays[0]!, index: 0 } : null;
}

/** A URL without its query string or fragment: URLs carry tokens. */
export function stripQuery(raw: string): string {
  if (typeof raw !== 'string' || !raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol === 'data:' || url.protocol === 'blob:') return `${url.protocol}…`;
    url.search = '';
    url.hash = '';
    url.username = '';
    url.password = '';
    return url.href;
  } catch {
    return raw.split(/[?#]/, 1)[0] ?? '';
  }
}

/** `file:line` style source for a console message, query stripped. */
export function consoleSource(sourceId: string, line: number): string | undefined {
  const base = stripQuery(sourceId);
  if (!base) return undefined;
  return Number.isInteger(line) && line > 0 ? `${base}:${line}` : base;
}

/** Trim, collapse whitespace and cap a line of page text. */
export function capText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Fit `width × height` inside `max` keeping the aspect ratio; never upscale. */
export function fitWithin(
  size: { width: number; height: number },
  max: { width: number; height: number },
): { width: number; height: number } {
  if (!(size.width > 0) || !(size.height > 0)) return { width: max.width, height: max.height };
  const scale = Math.min(1, max.width / size.width, max.height / size.height);
  return { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) };
}

/** Top centre of a work area, a few DIP down from the edge. */
export function pillPosition(
  workArea: FluidRectLike,
  size: { width: number; height: number },
  inset = 10,
): { x: number; y: number } {
  return {
    x: Math.round(workArea.x + (workArea.width - size.width) / 2),
    y: Math.round(workArea.y + inset),
  };
}

/** An outline that sits just outside a region so it never shows in the crop. */
export function outlineBounds(display: FluidRectLike, rect: FluidRectLike, stroke: number): FluidRectLike {
  return {
    x: Math.round(display.x + rect.x - stroke),
    y: Math.round(display.y + rect.y - stroke),
    width: Math.round(rect.width + stroke * 2),
    height: Math.round(rect.height + stroke * 2),
  };
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isFluidSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID.test(value);
}

/** The same app document: origin, path and query (hash routes may differ). */
export function isSameDocument(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.origin === right.origin && left.pathname === right.pathname && left.search === right.search;
  } catch {
    return false;
  }
}
