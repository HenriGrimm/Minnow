/**
 * `fluid_rewatch` and `fluid_events`: an agent's second look at a recording the
 * user sent. Both are reads, scoped to the calling chat: a clip whose manifest
 * names another conversation answers exactly like one that does not exist.
 *
 * Rewatch reads the stored frames (sharp candidates up to 2560 px, 448 px
 * low-res frames) and does its pixel work here (`image.js`): a moment comes
 * back fitted, or cropped and enlarged to a region or around a click, with
 * clicks ringed; a stretch comes back as one numbered contact sheet. Derived
 * images are stored as assets of the clip, so the chat can show them and they
 * go with the clip.
 */

import { formatFluidEvent, formatFluidTime } from '../../src/lib/fluid-storyboard.mjs';
import { contactSheet, cropFrame, normalizeRegion, regionAround } from './image.js';
import { isClipId } from './paths.js';
import { assetIdFor, readClipManifest, readFrame, writeAsset } from './store.js';

export const FLUID_TOOL_IDS = Object.freeze(['fluid_rewatch', 'fluid_events']);

const MAX_STRETCH_FRAMES = 12;
const MAX_FPS = 4;
/** How far after a moment a settled frame may land and still describe it. */
const SETTLE_LAG_MS = 300;
/** Transcript and events this close around a rewatched range are quoted with it. */
const CONTEXT_MS = 1000;
const MAX_EVENT_LINES = 400;
/** Long edge of a rewatched moment: normal, and high for small text. */
const MOMENT_LONG_EDGE = { normal: 1280, high: 1920 };
/** A zoomed region is enlarged to at least this long edge (never past 4×). */
const ZOOM_MIN_LONG_EDGE = 640;
/** `around_click` frames a third of the screen each way around the click. */
const AROUND_CLICK_SCALE = 1 / 3;
/** A click counts for a moment when it happened this long before it, or just after. */
const CLICK_BEFORE_MS = 1500;
const CLICK_AFTER_MS = 300;
/** `around_click` looks this far from `from` for the click. */
const AROUND_CLICK_WINDOW_MS = 2000;
/** Tile long edges in a stretch's sheet: low-res frames as stored, sharp crops a little larger. */
const SHEET_TILE_LOWRES = 448;
const SHEET_TILE_SHARP = 640;

/**
 * Milliseconds from "m:ss", "m:ss.d", "h:mm:ss", "4.2", "4.2s" or a number of seconds.
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseClipTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.round(value * 1000) : null;
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/s$/i, '');
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const match = /^(?:(\d+):)?(\d{1,3}):(\d{1,2}(?:\.\d+)?)$/.exec(text);
  if (!match) return null;
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (seconds >= 60 || (match[1] && minutes >= 60)) return null;
  return Math.round(((hours * 60 + minutes) * 60 + seconds) * 1000);
}

/**
 * @param {unknown} clipArg
 * @param {{ activityChatId?: string }} options
 */
async function chatClip(clipArg, options) {
  const chatId = typeof options?.activityChatId === 'string' ? options.activityChatId : '';
  if (!chatId) throw new Error('Recordings can only be read from inside the chat they were sent to.');
  const clipId = typeof clipArg === 'string' ? clipArg.trim() : '';
  if (!isClipId(clipId)) throw new Error('clip must be a recording id like c_7f2a91b04e3d, from the recording header.');
  const manifest = await readClipManifest(clipId);
  if (!manifest || manifest.chatId !== chatId) throw new Error(`No recording ${clipId} in this chat.`);
  return manifest;
}

/**
 * @param {import('../../src/lib/fluid-storyboard.mjs').FluidClipManifest} manifest
 */
function clipTitle(manifest) {
  const source = manifest.source?.label ? `${manifest.source.label} · ` : '';
  return `Recording ${manifest.clipId} (${source}${formatFluidTime(manifest.durationMs ?? 0, { tenths: false })})`;
}

/**
 * Transcript and event lines that touch `[from, to]`, in time order.
 * @param {import('../../src/lib/fluid-storyboard.mjs').FluidClipManifest} manifest
 * @param {number} from
 * @param {number} to
 */
function contextLines(manifest, from, to) {
  /** @type {{ t: number, text: string }[]} */
  const lines = [];
  for (const segment of manifest.segments ?? []) {
    if (segment.to < from || segment.from > to) continue;
    const text = String(segment.text ?? '').trim();
    if (text) lines.push({ t: segment.from, text: `${formatFluidTime(segment.from)}–${formatFluidTime(segment.to)} said: "${text}"` });
  }
  for (const event of manifest.events ?? []) {
    if (event.t < from || event.t > to) continue;
    const text = formatFluidEvent(event);
    if (text) lines.push({ t: event.t, text: `${formatFluidTime(event.t)} ${text}` });
  }
  lines.sort((a, b) => a.t - b.t);
  return lines;
}

/** @param {Buffer} bytes */
function dataUrl(bytes) {
  return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}

/**
 * The frame that shows the screen at `t`: the last settled frame at or just
 * after it, else the first one.
 * @param {{ t: number }[]} frames sorted by time
 * @param {number} t
 */
function frameAt(frames, t) {
  let pick = null;
  for (const frame of frames) {
    if (frame.t <= t + SETTLE_LAG_MS) pick = frame;
    else break;
  }
  return pick ?? frames[0] ?? null;
}

/** @param {{ t: number }[]} frames @param {number} t */
function nearest(frames, t) {
  let pick = null;
  for (const frame of frames) {
    if (!pick || Math.abs(frame.t - t) < Math.abs(pick.t - t)) pick = frame;
  }
  return pick;
}

/**
 * Up to `count` frames evenly spread over `[from, to]`, each the nearest stored
 * frame to its slot, without repeats.
 * @param {{ t: number }[]} frames sorted by time
 * @param {number} from
 * @param {number} to
 * @param {number} count
 */
export function spreadFrames(frames, from, to, count) {
  const inside = frames.filter(frame => frame.t >= from && frame.t <= to);
  if (!inside.length || count < 1) return [];
  if (inside.length <= count) return inside;
  const picked = [];
  const seen = new Set();
  for (let i = 0; i < count; i += 1) {
    const slot = count === 1 ? (from + to) / 2 : from + ((to - from) * i) / (count - 1);
    const frame = nearest(inside.filter(candidate => !seen.has(candidate.t)), slot);
    if (!frame) break;
    seen.add(frame.t);
    picked.push(frame);
  }
  return picked.sort((a, b) => a.t - b.t);
}

/** @param {number} value */
const percent = value => `${Math.round(value * 100)}%`;

/** @param {import('./image.js').FluidRegion} region */
function describeRegion(region) {
  return `x ${percent(region.x)}–${percent(region.x + region.w)}, y ${percent(region.y)}–${percent(region.y + region.h)}`;
}

/**
 * Clicks with a position in `[from, to]`.
 * @param {import('../../src/lib/fluid-storyboard.mjs').FluidClipManifest} manifest
 */
function clicksIn(manifest, from, to) {
  return (manifest.events ?? [])
    .filter(event => event.kind === 'click' && Number.isFinite(event.x) && Number.isFinite(event.y) && event.t >= from && event.t <= to)
    .sort((a, b) => a.t - b.t);
}

/**
 * Store a derived image with its clip and describe it as an attachment.
 * @param {string} clipId
 * @param {Buffer} bytes
 * @param {string} alt
 */
async function derivedAttachment(clipId, bytes, alt) {
  const assetId = assetIdFor(bytes);
  try {
    await writeAsset(clipId, assetId, bytes);
  } catch {
    // Too large to keep or the clip went away: the model still gets the pixels.
    return { type: 'image', url: `data:image/jpeg;base64,${bytes.toString('base64')}`, mime: 'image/jpeg', alt, dataUrl: dataUrl(bytes) };
  }
  return { type: 'image', url: `/api/fluid/clips/${clipId}/assets/${assetId}`, mime: 'image/jpeg', alt, dataUrl: dataUrl(bytes) };
}

/**
 * @param {Record<string, unknown>} args
 * @param {{ activityChatId?: string }} [options]
 */
export async function toolFluidRewatch(args, options = {}) {
  const manifest = await chatClip(args?.clip, options);
  const duration = Math.max(0, Number(manifest.durationMs) || 0);
  const from = parseClipTime(args?.from);
  if (from === null) throw new Error('from must be a time like "0:04.2" (m:ss from the start of the clip) or seconds.');
  const hasTo = args?.to !== undefined && args?.to !== null && args?.to !== '';
  const to = hasTo ? parseClipTime(args.to) : null;
  if (hasTo && to === null) throw new Error('to must be a time like "0:07" (m:ss from the start of the clip) or seconds.');
  const start = Math.min(from, duration);
  const end = to === null ? null : Math.min(to, duration);
  if (end !== null && end <= start) throw new Error('to must be later than from.');
  const hasRegion = args?.region !== undefined && args?.region !== null;
  const asked = hasRegion ? normalizeRegion(args.region) : null;
  if (hasRegion && !asked) throw new Error('region must be { x, y, w, h }: fractions of the frame from 0 to 1, from the top left, at least 0.01 wide and high.');
  const size = args?.size === 'low' ? 'low' : 'full';
  const detail = args?.detail === 'high' ? 'high' : 'normal';
  const fpsRaw = args?.fps === undefined ? MAX_FPS : Number(args.fps);
  const fps = Number.isFinite(fpsRaw) && fpsRaw > 0 ? Math.min(MAX_FPS, fpsRaw) : MAX_FPS;
  const candidates = [...(manifest.candidates ?? [])].sort((a, b) => a.t - b.t);
  const lowres = [...(manifest.lowres ?? [])].sort((a, b) => a.t - b.t);
  const notes = [];

  /** @type {import('./image.js').FluidRegion | null} */
  let region = asked;
  if (args?.around_click === true && !region) {
    const near = clicksIn(manifest, start - AROUND_CLICK_WINDOW_MS, (end ?? start) + AROUND_CLICK_WINDOW_MS)
      .sort((a, b) => Math.abs(a.t - start) - Math.abs(b.t - start))[0];
    if (near) {
      region = regionAround({ x: near.x, y: near.y }, AROUND_CLICK_SCALE);
      notes.push(`Around the click at ${formatFluidTime(near.t)}${near.target?.name ? ` on "${near.target.name}"` : ''}.`);
    } else {
      notes.push(`No click within 2 s of ${formatFluidTime(start)}; this is the whole frame.`);
    }
  }

  const attachments = [];
  const lines = [];
  const range = end === null ? formatFluidTime(start) : `${formatFluidTime(start)}–${formatFluidTime(end)}`;
  lines.push(`${clipTitle(manifest)}, ${range}:`);

  if (end === null) {
    // ── One moment ──
    let pick = size === 'low' ? nearest(lowres, start) : frameAt(candidates, start);
    let kind = size === 'low' ? 'lowres' : 'frame';
    if (!pick) {
      pick = size === 'low' ? frameAt(candidates, start) : nearest(lowres, start);
      kind = size === 'low' ? 'frame' : 'lowres';
      if (pick) notes.push(size === 'low' ? 'No low-res frame was kept; this is the sharp frame.' : 'No sharp frame was kept; this is the low-res frame.');
    }
    const bytes = pick ? await readFrame(manifest.clipId, /** @type {'frame' | 'lowres'} */ (kind), pick.t) : null;
    if (!pick || !bytes) {
      lines.push('No frames are stored for this moment (they may have been removed). The transcript and events below still apply.');
    } else {
      const clicks = clicksIn(manifest, pick.t - CLICK_BEFORE_MS, pick.t + CLICK_AFTER_MS);
      const longEdge = size === 'low' ? 448 : MOMENT_LONG_EDGE[detail];
      const image = await cropFrame(bytes, { region, longEdge, minLongEdge: ZOOM_MIN_LONG_EDGE, marks: clicks.map(click => ({ x: click.x, y: click.y })) })
        .catch(() => null);
      const quality = kind === 'frame' ? 'sharp' : 'low-res';
      if (!image) {
        if (region) notes.push('Zoom is unavailable (the image library did not load); this is the whole frame.');
        attachments.push({
          type: 'image',
          url: `/api/fluid/clips/${manifest.clipId}/frames/${pick.t}?kind=${kind}`,
          mime: 'image/jpeg',
          alt: `Recording frame ${formatFluidTime(pick.t)}`,
          dataUrl: dataUrl(bytes),
        });
        lines.push(`1 ${quality} frame at ${formatFluidTime(pick.t)}.`);
      } else {
        const { source } = image;
        if (region) {
          const box = { w: Math.round(region.w * source.width), h: Math.round(region.h * source.height) };
          lines.push(`Zoomed into ${describeRegion(region)} of the ${quality} frame at ${formatFluidTime(pick.t)}: ${box.w}×${box.h} px of ${source.width}×${source.height}, shown at ${image.width}×${image.height}${image.scale > 1.05 ? ` (${image.scale.toFixed(1)}×, enlarged)` : ''}.`);
          if (kind === 'lowres') notes.push('This is a low-res frame, so fine detail is lost; leave out size for the sharp frame.');
        } else {
          lines.push(`1 ${quality} frame at ${formatFluidTime(pick.t)}, ${image.width}×${image.height}${image.scale < 0.95 ? ` (from ${source.width}×${source.height}; pass detail "high" or a region for more)` : ''}.`);
        }
        const ringed = clicks.filter(click => {
          if (!region) return true;
          return click.x >= region.x && click.x <= region.x + region.w && click.y >= region.y && click.y <= region.y + region.h;
        });
        if (ringed.length) lines.push(`Red rings: ${ringed.map(click => `click at ${formatFluidTime(click.t)}`).join(', ')}.`);
        attachments.push(await derivedAttachment(manifest.clipId, image.bytes,
          `Recording frame ${formatFluidTime(pick.t)}${region ? ', zoomed' : ''}`));
      }
    }
  } else {
    // ── A stretch ──
    const count = Math.max(1, Math.min(MAX_STRETCH_FRAMES, Math.floor(((end - start) / 1000) * fps) + 1));
    const sharpInside = candidates.filter(frame => frame.t >= start && frame.t <= end);
    /** @type {{ t: number, kind: 'frame' | 'lowres' }[]} */
    let picks;
    if (region && sharpInside.length >= 2) {
      // Zoomed: crops of sharp frames hold detail; low-res crops do not.
      picks = spreadFrames(sharpInside, start, end, count).map(frame => ({ t: frame.t, kind: 'frame' }));
    } else {
      picks = spreadFrames(lowres, start, end, count).map(frame => ({ t: frame.t, kind: 'lowres' }));
      if (!picks.length) {
        picks = spreadFrames(candidates, start, end, Math.min(count, 4)).map(frame => ({ t: frame.t, kind: 'frame' }));
        if (picks.length) notes.push('No low-res frames were kept for this stretch; these are the sharp frames inside it.');
      } else if (region) {
        notes.push('Fewer than two sharp frames in this stretch, so these are crops of low-res frames; rewatch a single moment for detail.');
      }
    }
    const frames = [];
    for (const pick of picks) {
      const bytes = await readFrame(manifest.clipId, pick.kind, pick.t);
      if (bytes) frames.push({ ...pick, bytes });
    }
    if (!frames.length) {
      lines.push('No frames are stored for this stretch (they may have been removed). The transcript and events below still apply.');
    } else {
      const tileLongEdge = frames[0].kind === 'frame' ? SHEET_TILE_SHARP : SHEET_TILE_LOWRES;
      let tiles = frames.map(frame => frame.bytes);
      let zoomed = false;
      if (region) {
        const cropped = [];
        for (const frame of frames) {
          const crop = await cropFrame(frame.bytes, { region, longEdge: tileLongEdge, minLongEdge: tileLongEdge }).catch(() => null);
          if (!crop) break;
          cropped.push(crop.bytes);
        }
        if (cropped.length === frames.length) {
          tiles = cropped;
          zoomed = true;
        } else {
          notes.push('Zoom is unavailable (the image library did not load); these are whole frames.');
        }
      }
      const times = frames.map((frame, i) => `${i + 1}) ${formatFluidTime(frame.t)}`).join(', ');
      const quality = frames[0].kind === 'frame' ? 'sharp' : 'low-res';
      const what = `${frames.length} ${quality} frame${frames.length === 1 ? '' : 's'}${zoomed ? `, zoomed into ${describeRegion(region)}` : ''}`;
      const sheet = frames.length > 1 ? await contactSheet(tiles, { tileLongEdge }).catch(() => null) : null;
      if (sheet) {
        lines.push(`One contact sheet of ${what}, numbered in the corner, left to right then top to bottom: ${times}.`);
        attachments.push(await derivedAttachment(manifest.clipId, sheet.bytes, `Recording ${formatFluidTime(start)}–${formatFluidTime(end)}`));
      } else {
        lines.push(frames.length === 1 ? `${what} at ${formatFluidTime(frames[0].t)}.` : `${what}, in order: ${times}.`);
        for (let i = 0; i < frames.length; i += 1) {
          const frame = frames[i];
          attachments.push(zoomed
            ? await derivedAttachment(manifest.clipId, tiles[i], `Recording frame ${formatFluidTime(frame.t)}, zoomed`)
            : {
              type: 'image',
              url: `/api/fluid/clips/${manifest.clipId}/frames/${frame.t}?kind=${frame.kind}`,
              mime: 'image/jpeg',
              alt: `Recording frame ${formatFluidTime(frame.t)}`,
              dataUrl: dataUrl(frame.bytes),
            });
        }
      }
    }
  }

  lines.push(...notes);
  const around = contextLines(manifest, start - CONTEXT_MS, (end ?? start) + CONTEXT_MS);
  if (around.length) lines.push('Around it:', ...around.map(line => line.text));
  return attachments.length ? { result: lines.join('\n'), attachments } : { result: lines.join('\n') };
}

/**
 * @param {Record<string, unknown>} args
 * @param {{ activityChatId?: string }} [options]
 */
export async function toolFluidEvents(args, options = {}) {
  const manifest = await chatClip(args?.clip, options);
  const duration = Math.max(0, Number(manifest.durationMs) || 0);
  const hasFrom = args?.from !== undefined && args?.from !== null && args?.from !== '';
  const hasTo = args?.to !== undefined && args?.to !== null && args?.to !== '';
  const from = hasFrom ? parseClipTime(args.from) : 0;
  const to = hasTo ? parseClipTime(args.to) : duration;
  if (from === null || to === null) throw new Error('from and to must be times like "0:04.2" (m:ss from the start of the clip) or seconds.');
  if (to < from) throw new Error('to must not be earlier than from.');
  const lines = contextLines(manifest, from, to);
  const head = `${clipTitle(manifest)}, ${formatFluidTime(from)}–${formatFluidTime(to)}:`;
  if (!lines.length) return `${head}\nNo words or events in this range.`;
  const shown = lines.slice(0, MAX_EVENT_LINES).map(line => line.text);
  const more = lines.length > MAX_EVENT_LINES ? [`… ${lines.length - MAX_EVENT_LINES} more lines; ask for a shorter range.`] : [];
  return [head, ...shown, ...more].join('\n');
}
