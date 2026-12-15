/**
 * Fluid: choosing what a model sees of a screen recording.
 *
 * Pure and deterministic, shared by the renderer (planning, the card, asset
 * rendering) and the server (storyboard validation). The model gets two tracks
 * plus text: sharp keyframes where the screen settled, a cheap motion track only
 * where it moved, and timestamped words and events. See
 * `documentation/plans/fluid.md`. Every time is milliseconds from clip start.
 */

import { fluidImageTokens, fluidTextTokens, fluidVideoEquivalentTokens } from './fluid-tokens.mjs';

/** @typedef {import('./fluid-storyboard.mjs').FluidDetail} FluidDetail */
/** @typedef {import('./fluid-storyboard.mjs').FluidCandidate} FluidCandidate */
/** @typedef {import('./fluid-storyboard.mjs').FluidLowresFrame} FluidLowresFrame */
/** @typedef {import('./fluid-storyboard.mjs').FluidMotionSpan} FluidMotionSpan */
/** @typedef {import('./fluid-storyboard.mjs').FluidSegment} FluidSegment */
/** @typedef {import('./fluid-storyboard.mjs').FluidEvent} FluidEvent */
/** @typedef {import('./fluid-storyboard.mjs').FluidPlan} FluidPlan */
/** @typedef {import('./fluid-storyboard.mjs').FluidPlanInput} FluidPlanInput */
/** @typedef {import('./fluid-storyboard.mjs').FluidStoryboard} FluidStoryboard */

/** The longest recording at any detail level. */
export const FLUID_MAX_DURATION_MS = 15 * 60_000;
/**
 * Budgets for a recording of up to two minutes. Longer ones grow from these
 * (see {@link fluidBudget}).
 */
export const FLUID_DETAILS = Object.freeze({
  glance: Object.freeze({ keyframes: 3, keyframeLongEdge: 768, crops: 0, motionFrames: 12, motionFps: 2, singleSheet: true, maxDurationMs: 5 * 60_000, eventLines: 40 }),
  standard: Object.freeze({ keyframes: 4, keyframeLongEdge: 1024, crops: 2, motionFrames: 24, motionFps: 4, singleSheet: false, maxDurationMs: 10 * 60_000, eventLines: 40 }),
  detailed: Object.freeze({ keyframes: 8, keyframeLongEdge: 1280, crops: 4, motionFrames: 60, motionFps: 4, singleSheet: false, maxDurationMs: FLUID_MAX_DURATION_MS, eventLines: 40 }),
});
/** Budget growth per minute past the first two, as [per minute, ceiling]. */
const BUDGET_GROWTH = Object.freeze({
  glance: { keyframes: [0.5, 6], crops: [0, 0], motionFrames: [0, 12], eventLines: [4, 60] },
  standard: { keyframes: [1, 12], crops: [0.25, 4], motionFrames: [12, 96], eventLines: [8, 100] },
  detailed: { keyframes: [1.5, 24], crops: [0.5, 8], motionFrames: [24, 240], eventLines: [8, 120] },
});
const BUDGET_BASE_MS = 120_000;
export const FLUID_DETAIL_IDS = Object.freeze(/** @type {FluidDetail[]} */ (['glance', 'standard', 'detailed']));
export const FLUID_MAX_CLIPS_PER_MESSAGE = 3;
export const FLUID_CLIP_ID_PATTERN = /^c_[a-f0-9]{12}$/;
export const FLUID_ASSET_ID_PATTERN = /^a_[a-f0-9]{24}$/;
export const FLUID_STORYBOARD_HASH_PATTERN = /^[a-f0-9]{24}$/;
export const FLUID_MOTION_AREA = 0.02;
export const FLUID_LOWRES_LONG_EDGE = 448;
export const FLUID_LOWRES_FPS = 4;
export const FLUID_SAMPLER_FPS = 10;
export const FLUID_THUMB_SIZE = Object.freeze({ w: 96, h: 60 });
export const FLUID_SIG_SIZE = Object.freeze({ w: 8, h: 5 });

const MERGE_MS = 700;
const SETTLE_LOOKAHEAD_MS = 300;
const SPEECH_ANCHOR_DELAY_MS = 200;
const CLICK_FOLLOW_MS = 1500;
const GAP_FILL_MS = 8000;
const CROP_MAX_AREA = 0.25;
const CROP_PAD = 0.05;
const CROP_LONG_EDGE = 768;
const MOTION_KEYFRAME_DEDUPE_MS = 300;
const SIG_SAME = 6;
const SIG_DUPLICATE = 4;
const MAX_TILES = 12;
const MAX_ITEMS = 1200;
const MAX_KEYFRAMES = 32;
const MAX_MOTION = 24;
const SHEET_TILE_W = 256;
const SHEET_GAP = 4;
const MAX_EVENT_LINES = 40;
const WORDS_PER_SECOND = 2.6;
const DEICTIC = new Set(['this', 'here', 'that', 'these', 'there', 'those', 'look']);

// ── Small helpers ────────────────────────────────────────────────────────────

const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const finite = value => typeof value === 'number' && Number.isFinite(value);
const byT = (a, b) => a.t - b.t;

/** @param {number} ms @param {{ tenths?: boolean }} [options] */
export function formatFluidTime(ms, { tenths = true } = {}) {
  const total = Math.max(0, finite(ms) ? ms : 0);
  if (!tenths) {
    const seconds = Math.round(total / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }
  const deci = Math.round(total / 100);
  const seconds = Math.floor(deci / 10);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}.${deci % 10}`;
}

/**
 * Tile times for a motion sheet: tenths, or hundredths when two tiles would
 * otherwise read the same.
 * @param {number[]} times
 */
export function formatTileTimes(times) {
  const tenths = times.map(t => formatFluidTime(t));
  if (new Set(tenths).size === tenths.length) return tenths;
  return times.map(t => {
    const centi = Math.round(Math.max(0, t) / 10);
    const seconds = Math.floor(centi / 100);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}.${String(centi % 100).padStart(2, '0')}`;
  });
}

/** @param {number} width @param {number} height @param {number} longEdge */
export function fitSize(width, height, longEdge) {
  const w = Math.max(1, Math.round(width) || 1);
  const h = Math.max(1, Math.round(height) || 1);
  const scale = Math.min(1, longEdge / Math.max(w, h));
  const snap = value => Math.max(32, Math.floor((value * scale) / 32) * 32);
  // A frame smaller than the grid keeps its own size rather than being upscaled.
  return { w: w * scale < 32 ? w : snap(w), h: h * scale < 32 ? h : snap(h) };
}

/** @param {number[] | undefined} a @param {number[] | undefined} b */
function sigDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

/** @param {string} url */
function stripQuery(url) {
  const text = String(url ?? '');
  const cut = text.search(/[?#]/);
  return cut >= 0 ? text.slice(0, cut) : text;
}

function oneLine(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// ── Motion spans and sheets ──────────────────────────────────────────────────

/**
 * @param {{ t: number, area: number }[]} samples
 * @param {{ durationMs: number, area?: number, mergeMs?: number, padMs?: number }} options
 * @returns {FluidMotionSpan[]}
 */
export function detectMotionSpans(samples, { durationMs, area = FLUID_MOTION_AREA, mergeMs = 1000, padMs = 500 }) {
  const sorted = (Array.isArray(samples) ? samples : []).filter(s => finite(s?.t) && finite(s?.area)).sort(byT);
  /** @type {FluidMotionSpan[]} */
  const raw = [];
  let previousT = null;
  for (const sample of sorted) {
    // A sample measures the change since the one before it, so it covers that
    // interval, but never more than one sampler tick (a gap is not motion).
    const from = Math.max(previousT ?? 0, sample.t - 1000 / FLUID_SAMPLER_FPS);
    previousT = sample.t;
    if (sample.area < area) continue;
    const last = raw[raw.length - 1];
    if (last && from - last.to <= mergeMs) last.to = Math.max(last.to, sample.t);
    else raw.push({ from, to: sample.t });
  }
  const end = Math.max(0, finite(durationMs) ? durationMs : 0);
  /** @type {FluidMotionSpan[]} */
  const spans = [];
  for (const span of raw) {
    const padded = { from: Math.max(0, Math.round(span.from - padMs)), to: Math.min(end, Math.round(span.to + padMs)) };
    if (padded.to <= padded.from) continue;
    const last = spans[spans.length - 1];
    if (last && padded.from <= last.to) last.to = Math.max(last.to, padded.to);
    else spans.push(padded);
  }
  return spans;
}

/** @param {number} count @param {{ width: number, height: number }} source */
export function layoutContactSheet(count, source) {
  const n = clamp(Math.round(count) || 1, 1, MAX_TILES);
  let cols;
  if (n <= 3) cols = n;
  else {
    const empty3 = (3 - (n % 3)) % 3;
    const empty4 = (4 - (n % 4)) % 4;
    cols = empty4 <= empty3 ? 4 : 3;
  }
  const rows = Math.ceil(n / cols);
  const aspect = Math.max(1, source?.height || 1) / Math.max(1, source?.width || 1);
  const tileH = clamp(Math.round((SHEET_TILE_W * aspect) / 16) * 16, 96, 256);
  return {
    cols,
    rows,
    tileW: SHEET_TILE_W,
    tileH,
    gap: SHEET_GAP,
    width: cols * SHEET_TILE_W + (cols - 1) * SHEET_GAP,
    height: rows * tileH + (rows - 1) * SHEET_GAP,
  };
}

// ── Words ────────────────────────────────────────────────────────────────────

/** @param {FluidSegment} segment */
export function segmentWordTimes(segment) {
  if (Array.isArray(segment?.words) && segment.words.length) return segment.words;
  const words = String(segment?.text ?? '').split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const total = words.reduce((sum, word) => sum + word.length + 1, 0);
  const span = Math.max(0, (segment.to ?? 0) - (segment.from ?? 0));
  let chars = 0;
  return words.map(word => {
    const t = Math.round((segment.from ?? 0) + (span * chars) / total);
    chars += word.length + 1;
    return { t, w: word };
  });
}

/**
 * @param {{ text: string, arrivedAt: number }[]} segments
 * @param {{ from: number, to: number }[]} bursts
 * @returns {FluidSegment[]}
 */
export function alignSegmentsToBursts(segments, bursts) {
  const queue = (Array.isArray(bursts) ? bursts : [])
    .filter(b => finite(b?.from) && finite(b?.to) && b.to > b.from)
    .sort((a, b) => a.from - b.from);
  const arrivals = (Array.isArray(segments) ? segments : [])
    .filter(s => typeof s?.text === 'string' && s.text.trim() && finite(s.arrivedAt))
    .sort((a, b) => a.arrivedAt - b.arrivedAt);
  /** @type {FluidSegment[]} */
  const out = [];
  let next = 0;
  let previousTo = 0;
  for (const segment of arrivals) {
    const text = segment.text.trim();
    const taken = [];
    while (next < queue.length && queue[next].to <= segment.arrivedAt + 150) taken.push(queue[next++]);
    let from;
    let to;
    if (taken.length) {
      from = taken[0].from;
      to = taken[taken.length - 1].to;
    } else {
      const words = text.split(/\s+/).filter(Boolean).length;
      to = segment.arrivedAt;
      from = to - (words / WORDS_PER_SECOND) * 1000;
    }
    from = Math.max(previousTo, Math.round(from));
    to = Math.max(from, Math.round(to));
    out.push({ from, to, text });
    previousTo = to;
  }
  return out;
}

// ── Events ───────────────────────────────────────────────────────────────────

/** @param {import('./fluid-storyboard.mjs').FluidClickTarget | undefined} target */
function describeTarget(target) {
  if (!target) return '';
  const role = oneLine(target.role || target.tag || '', 24);
  const name = oneLine(target.name || target.text || '', 60);
  if (role && name) return `${role} "${name}"`;
  if (name) return `"${name}"`;
  if (target.selector) return oneLine(target.selector, 80);
  return role;
}

/** @param {FluidEvent} event @param {number} [mark] */
export function formatFluidEvent(event, mark) {
  const tag = mark ? ` [${mark}]` : '';
  switch (event?.kind) {
    case 'click': {
      const what = describeTarget(event.target);
      const button = event.button && event.button !== 'left' ? `${event.button} ` : '';
      return `${button}click${what ? ` ${what}` : ''}${tag}`;
    }
    case 'console':
      return `console ${event.level === 'warning' ? 'warning' : 'error'}: ${oneLine(event.text, 240)}${event.source ? ` (${oneLine(stripQuery(event.source), 80)})` : ''}`;
    case 'exception':
      return `uncaught ${oneLine(event.text, 240)}${event.source ? ` (${oneLine(stripQuery(event.source), 80)})` : ''}`;
    case 'network': {
      const outcome = event.status > 0 ? String(event.status) : oneLine(event.error || 'failed', 60);
      return `network ${oneLine(event.method || 'GET', 8).toUpperCase()} ${oneLine(stripQuery(event.url), 160)} → ${outcome}`;
    }
    case 'navigate':
      return `navigated to ${oneLine(stripQuery(event.url), 160)}${event.title ? ` ("${oneLine(event.title, 60)}")` : ''}`;
    case 'pause':
      return 'recording paused';
    case 'resume':
      return 'recording resumed';
    default:
      return '';
  }
}

/** Errors and the user's own actions survive the line cap first. */
function eventPriority(event) {
  switch (event.kind) {
    case 'click': return 0;
    case 'exception': return 0;
    case 'console': return event.level === 'error' ? 1 : 3;
    case 'network': return event.status >= 500 || event.status === 0 ? 1 : 2;
    case 'navigate': return 2;
    default: return 4;
  }
}

// ── Keyframes ────────────────────────────────────────────────────────────────

/** Times of spoken "this", "here", "look"… plus the 200 ms it takes to point. */
function deicticTimes(segments) {
  const times = [];
  for (const segment of segments ?? []) {
    for (const word of segmentWordTimes(segment)) {
      if (DEICTIC.has(word.w.toLowerCase().replace(/[^a-z]/g, ''))) times.push(word.t + SPEECH_ANCHOR_DELAY_MS);
    }
  }
  return times.sort((a, b) => a - b);
}

const REASON_LABEL = { start: 'start', end: 'end', settle: 'change', click: 'click', interval: 'still', speech: 'speech' };
const REASON_ORDER = ['start', 'click', 'speech', 'change', 'still', 'end'];

function sortReasons(reasons) {
  return [...new Set(reasons)].sort((a, b) => REASON_ORDER.indexOf(a) - REASON_ORDER.indexOf(b));
}

/**
 * Score every candidate the recording kept, then merge moments that land
 * within 700 ms of each other.
 * @param {FluidPlanInput} input
 */
function scoreMoments(input, candidates) {
  const moments = candidates.map((candidate, index) => {
    const reasons = [];
    let score = 0;
    let forced = false;
    for (const reason of candidate.reasons ?? []) {
      if (reason === 'start' || reason === 'end') { forced = true; score += 6; }
      else if (reason === 'click') score += 3 + Math.min(1, (candidate.change ?? 0) / 0.25);
      else if (reason === 'settle') score += 1 + 2 * Math.min(1, (candidate.change ?? 0) / 0.25);
      else if (reason === 'interval') score += 0.5;
      const label = REASON_LABEL[reason];
      if (label) reasons.push(label);
    }
    if (index === 0 && !forced) { forced = true; score += 6; reasons.push('start'); }
    if (index === candidates.length - 1 && !forced) { forced = true; score += 6; reasons.push('end'); }
    return { candidate, t: candidate.t, reasons, score, forced };
  });

  /** The candidate showing the screen at `t`: the latest one kept at or just after it. */
  const stateAt = t => {
    let hit = null;
    for (const moment of moments) {
      if (moment.t <= t + SETTLE_LOOKAHEAD_MS) hit = moment;
      else break;
    }
    return hit ?? moments[0] ?? null;
  };

  for (const t of deicticTimes(input.segments)) {
    const moment = stateAt(t);
    if (moment) { moment.score += 2; moment.reasons.push('speech'); }
  }
  for (const segment of input.segments ?? []) {
    const end = stateAt(segment.to);
    if (end) { end.score += 1; end.reasons.push('speech'); }
  }

  for (const event of input.events ?? []) {
    if (event.kind !== 'click') continue;
    const after = moments.find(m => m.t >= event.t && m.t <= event.t + CLICK_FOLLOW_MS);
    if (after && !after.reasons.includes('click')) { after.score += 2; after.reasons.push('click'); }
  }

  /** @type {typeof moments} */
  const merged = [];
  for (const moment of moments) {
    const last = merged[merged.length - 1];
    if (last && moment.t - last.t <= MERGE_MS) {
      // One frame keeps every reason: the forced one, else the stronger one,
      // else the later (more settled) one.
      const keep = moment.forced !== last.forced ? (moment.forced ? moment : last)
        : last.score > moment.score ? last : moment;
      const other = keep === moment ? last : moment;
      merged[merged.length - 1] = {
        ...keep,
        reasons: [...keep.reasons, ...other.reasons],
        score: Math.min(10, Math.max(keep.score, other.score) + 0.5 * Math.min(keep.score, other.score)),
        forced: keep.forced || other.forced,
      };
    } else {
      merged.push(moment);
    }
  }
  for (const moment of merged) moment.reasons = sortReasons(moment.reasons);
  return merged;
}

/**
 * Pointer, trail and clicks drawn on a keyframe, in that frame's (or crop's)
 * 0–1 space. A full keyframe stands for the screen from its time until the next
 * full keyframe (`window`), so a click is drawn on the screen it was made on.
 * The pointer is placed at the window's last click, else its last spoken
 * "this"/"here", else the frame's own time; the trail leads up to it.
 * A crop covers the 1.5 s before it instead.
 */
function keyframeMarks(input, window, crop, clickMarks, anchors) {
  const into = point => {
    if (!crop) return { x: point.x, y: point.y };
    const x = (point.x - crop.x) / crop.w;
    const y = (point.y - crop.y) / crop.h;
    return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
  };
  const inWindow = t => t >= window.from && t < window.to;
  /** @type {import('./fluid-storyboard.mjs').FluidKeyframeMarks} */
  const marks = {};
  const clicks = [];
  let anchor = null;
  for (const event of input.events ?? []) {
    if (event.kind !== 'click' || !finite(event.x) || !finite(event.y) || !inWindow(event.t)) continue;
    anchor = event.t;
    const point = into(event);
    if (!point) continue;
    const n = clickMarks.get(event);
    clicks.push(n ? { ...point, n } : point);
  }
  if (clicks.length) marks.clicks = clicks;
  if (anchor === null) {
    for (const t of anchors) if (inWindow(t)) anchor = t;
  }
  if (anchor === null) anchor = window.from;

  const pointer = (input.pointer ?? []).filter(p => finite(p?.t) && finite(p?.x) && finite(p?.y));
  let at = null;
  for (const sample of pointer) {
    if (sample.t > anchor) break;
    if (sample.t >= anchor - 2000) at = sample;
  }
  if (at) {
    const point = into(at);
    if (point) marks.pointer = point;
  }
  const trailFrom = crop ? window.from : Math.max(window.from, anchor - 5000);
  const path = pointer.filter(p => p.t >= trailFrom && p.t <= anchor);
  if (path.length > 1) {
    const step = Math.max(1, Math.ceil(path.length / 12));
    const indices = [];
    for (let i = 0; i < path.length; i += step) indices.push(i);
    if (indices[indices.length - 1] !== path.length - 1) indices.push(path.length - 1);
    const trail = indices.map(i => into(path[i])).filter(Boolean);
    const first = trail[0];
    const last = trail[trail.length - 1];
    if (trail.length > 1 && Math.hypot(last.x - first.x, last.y - first.y) > 0.02) marks.trail = trail.slice(-12);
  }
  return marks;
}

function cropFor(box) {
  if (!box || !finite(box.x) || !finite(box.y) || !finite(box.w) || !finite(box.h)) return null;
  if (box.w <= 0 || box.h <= 0 || box.w * box.h > CROP_MAX_AREA) return null;
  const x = clamp(box.x - CROP_PAD, 0, 1);
  const y = clamp(box.y - CROP_PAD, 0, 1);
  return { x, y, w: clamp(box.x + box.w + CROP_PAD, 0, 1) - x, h: clamp(box.y + box.h + CROP_PAD, 0, 1) - y };
}

// ── Motion frames ────────────────────────────────────────────────────────────

/** Frames for one span: evenly spread bins, each taking its most changed frame. */
function pickSpanFrames(frames, alloc, span) {
  if (frames.length <= alloc) return frames.map(f => f.t);
  const width = (span.to - span.from) / alloc;
  const picked = new Set();
  const weight = f => (f.burst ? 2 : 0) + (f.change ?? 0);
  for (let i = 0; i < alloc; i += 1) {
    const lo = span.from + i * width;
    const hi = i === alloc - 1 ? span.to + 1 : lo + width;
    let best = null;
    for (const frame of frames) {
      if (frame.t < lo || frame.t >= hi || picked.has(frame.t)) continue;
      if (!best || weight(frame) > weight(best)) best = frame;
    }
    if (best) picked.add(best.t);
  }
  for (const frame of [...frames].sort((a, b) => weight(b) - weight(a) || a.t - b.t)) {
    if (picked.size >= alloc) break;
    picked.add(frame.t);
  }
  return [...picked].sort((a, b) => a - b);
}

function planMotion(input, budget, keyframes, candidatesByT) {
  const removed = new Set(input.removed?.motion ?? []);
  const spans = (input.motion ?? []).filter(s => finite(s?.from) && finite(s?.to) && s.to > s.from && !removed.has(s.from))
    .sort((a, b) => a.from - b.from);
  const lowres = (input.lowres ?? []).filter(f => finite(f?.t)).sort(byT);
  const repeatsKeyframe = frame => keyframes.some(k => {
    if (Math.abs(k.t - frame.t) > MOTION_KEYFRAME_DEDUPE_MS) return false;
    const distance = sigDistance(frame.sig, candidatesByT.get(k.t)?.sig);
    return Number.isFinite(distance) ? distance < SIG_SAME : (frame.change ?? 0) < FLUID_MOTION_AREA;
  });
  const perSpan = spans.map(span => ({
    span,
    frames: lowres.filter(f => f.t >= span.from && f.t <= span.to && !repeatsKeyframe(f)),
  })).filter(entry => entry.frames.length);
  if (!perSpan.length) return [];

  const desired = perSpan.map(({ span, frames }) =>
    Math.min(frames.length, Math.max(1, Math.ceil(((span.to - span.from) / 1000) * budget.motionFps))));
  const sum = desired.reduce((a, b) => a + b, 0);
  let alloc = desired;
  if (sum > budget.motionFrames) {
    alloc = desired.map(d => Math.max(Math.min(2, d), Math.floor((d * budget.motionFrames) / sum)));
    let over = alloc.reduce((a, b) => a + b, 0) - budget.motionFrames;
    while (over > 0) {
      let index = 0;
      for (let i = 1; i < alloc.length; i += 1) if (alloc[i] > alloc[index]) index = i;
      if (alloc[index] <= 1) break;
      alloc[index] -= 1;
      over -= 1;
    }
  }

  const byTime = new Map(lowres.map(f => [f.t, f]));
  // A tile that looks like the tile before it shows nothing new.
  const collapse = times => times.filter((t, i) => {
    if (i === 0) return true;
    const frame = byTime.get(t);
    const distance = sigDistance(frame?.sig, byTime.get(times[i - 1])?.sig);
    return !(Number.isFinite(distance) && distance < SIG_SAME && (frame?.change ?? 1) < FLUID_MOTION_AREA);
  });
  const chosen = perSpan.map(({ span, frames }, i) => ({ span, times: collapse(pickSpanFrames(frames, alloc[i], span)) }))
    .filter(entry => entry.times.length);
  if (!chosen.length) return [];

  const sheetSource = { width: lowres[0].w, height: lowres[0].h };
  if (budget.singleSheet) {
    const times = chosen.flatMap(entry => entry.times).slice(0, MAX_TILES);
    return [{ from: chosen[0].span.from, to: chosen[chosen.length - 1].span.to, frames: times, sheet: layoutContactSheet(times.length, sheetSource) }];
  }
  const sheets = [];
  for (const { span, times } of chosen) {
    for (let start = 0; start < times.length; start += MAX_TILES) {
      const chunk = times.slice(start, start + MAX_TILES);
      sheets.push({
        from: start === 0 ? span.from : chunk[0],
        to: start + MAX_TILES >= times.length ? span.to : chunk[chunk.length - 1],
        frames: chunk,
      });
    }
  }
  const cap = budget.motionSheets ?? MAX_MOTION;
  let packed = sheets;
  if (packed.length > cap) {
    // Many short movements: share sheets between neighbouring spans.
    packed = [];
    for (const sheet of sheets) {
      const last = packed[packed.length - 1];
      if (last && last.frames.length + sheet.frames.length <= MAX_TILES) {
        last.to = sheet.to;
        last.frames = [...last.frames, ...sheet.frames];
      } else {
        packed.push({ ...sheet, frames: [...sheet.frames] });
      }
    }
  }
  if (packed.length > cap) {
    // Still too many: keep the fullest sheets (earlier ones on ties), in time order.
    const keep = new Set(packed.map((sheet, index) => ({ index, size: sheet.frames.length }))
      .sort((a, b) => b.size - a.size || a.index - b.index)
      .slice(0, cap)
      .map(entry => entry.index));
    packed = packed.filter((_, index) => keep.has(index));
  }
  return packed.map(sheet => ({ ...sheet, sheet: layoutContactSheet(sheet.frames.length, sheetSource) }));
}

// ── Plan ─────────────────────────────────────────────────────────────────────

/**
 * The budget for a recording of this length: the detail level's base budget,
 * grown per minute past the first two, up to each ceiling.
 * @param {FluidDetail} detail
 * @param {number} durationMs
 */
export function fluidBudget(detail, durationMs) {
  const id = FLUID_DETAILS[detail] ? detail : 'standard';
  const base = FLUID_DETAILS[id];
  const growth = BUDGET_GROWTH[id];
  const minutes = Math.max(0, ((Number(durationMs) || 0) - BUDGET_BASE_MS) / 60_000);
  const grow = (key) => {
    const [rate, ceiling] = growth[key];
    return Math.max(base[key], Math.min(ceiling, base[key] + Math.floor(rate * minutes)));
  };
  return {
    ...base,
    keyframes: grow('keyframes'),
    crops: grow('crops'),
    motionFrames: grow('motionFrames'),
    eventLines: grow('eventLines'),
    /** Most motion sheets, so a recording with many short movements stays inside the storyboard caps. */
    motionSheets: Math.min(MAX_MOTION, Math.ceil(grow('motionFrames') / MAX_TILES) + 2),
  };
}

/** @param {FluidPlanInput} input @returns {FluidPlan} */
export function planStoryboard(input) {
  const budget = fluidBudget(input.detail, input.durationMs);
  const removedKeys = new Set(input.removed?.keyframes ?? []);
  const allCandidates = (input.candidates ?? []).filter(c => finite(c?.t) && c.w > 0 && c.h > 0).sort(byT);
  const candidates = allCandidates.filter(c => !removedKeys.has(c.t));
  const candidatesByT = new Map(allCandidates.map(c => [c.t, c]));
  const events = (input.events ?? []).filter(e => finite(e?.t)).sort(byT);
  const planInput = { ...input, events };

  // Set-of-mark numbers go to clicks that have a target, in time order.
  const clickMarks = new Map();
  for (const event of events) {
    if (event.kind === 'click' && event.target && finite(event.x) && finite(event.y)) clickMarks.set(event, clickMarks.size + 1);
  }

  /** @type {import('./fluid-storyboard.mjs').FluidPlannedKeyframe[]} */
  let keyframes = [];
  if (input.vision && candidates.length) {
    const moments = scoreMoments(planInput, candidates);
    // A frame kept with no change since the one before it (a click that did
    // nothing, the still-screen interval, the end) shows the same screen as that
    // neighbour, so the two never both spend a slot. Only neighbours: coarse
    // signatures cannot tell two pages of text apart across the clip.
    const sameAsPrevious = moments.map((moment, i) => i > 0
      && (moment.candidate.change ?? 1) < FLUID_MOTION_AREA
      && !(sigDistance(moment.candidate.sig, moments[i - 1].candidate.sig) >= SIG_DUPLICATE));
    const taken = new Set();
    const distinct = [];
    for (const moment of [...moments].sort((a, b) => Number(b.forced) - Number(a.forced) || b.score - a.score || a.t - b.t)) {
      const i = moments.indexOf(moment);
      const twin = (sameAsPrevious[i] && taken.has(i - 1)) || (sameAsPrevious[i + 1] && taken.has(i + 1));
      if (twin && !moment.forced) continue;
      taken.add(i);
      distinct.push(moment);
    }
    const forced = distinct.filter(m => m.forced);
    const rest = distinct.filter(m => !m.forced);
    let chosen = [...forced, ...rest].slice(0, Math.max(budget.keyframes, forced.length));
    const dropped = rest.filter(m => !chosen.includes(m));

    if (input.detail === 'detailed') {
      // Settled frames in long gaps, while slots remain.
      let added = true;
      while (added && chosen.length < budget.keyframes) {
        added = false;
        const sorted = [...chosen].sort((a, b) => a.t - b.t);
        for (let i = 1; i < sorted.length && chosen.length < budget.keyframes; i += 1) {
          if (sorted[i].t - sorted[i - 1].t <= GAP_FILL_MS) continue;
          const fill = dropped.filter(m => !chosen.includes(m) && m.t > sorted[i - 1].t && m.t < sorted[i].t)
            .sort((a, b) => b.score - a.score || a.t - b.t)[0];
          if (fill) { chosen.push(fill); added = true; }
        }
      }
    }

    const crops = [];
    for (const moment of dropped.filter(m => !chosen.includes(m)).sort((a, b) => b.score - a.score || a.t - b.t)) {
      if (crops.length >= budget.crops) break;
      if (!moment.reasons.includes('click') && !moment.reasons.includes('speech')) continue;
      const crop = cropFor(moment.candidate.box);
      if (crop) crops.push({ moment, crop });
    }

    const entries = [
      ...chosen.map(moment => ({ moment, crop: null })),
      ...crops,
    ].sort((a, b) => a.moment.t - b.moment.t || Number(Boolean(a.crop)) - Number(Boolean(b.crop)));
    const fullTimes = entries.filter(e => !e.crop).map(e => e.moment.t);
    const anchors = deicticTimes(planInput.segments);
    keyframes = entries.map(({ moment, crop }) => {
      const { candidate } = moment;
      const size = crop
        ? fitSize(candidate.w * crop.w, candidate.h * crop.h, CROP_LONG_EDGE)
        : fitSize(candidate.w, candidate.h, budget.keyframeLongEdge);
      const next = fullTimes.find(t => t > moment.t);
      const window = crop
        ? { from: moment.t - CLICK_FOLLOW_MS, to: moment.t + 1 }
        : { from: moment.t === fullTimes[0] ? 0 : moment.t, to: next ?? Infinity };
      const marks = keyframeMarks(planInput, window, crop, clickMarks, anchors);
      return {
        t: moment.t,
        reasons: moment.reasons,
        score: Math.round(moment.score * 100) / 100,
        w: size.w,
        h: size.h,
        ...(crop ? { crop: { x: round4(crop.x), y: round4(crop.y), w: round4(crop.w), h: round4(crop.h) } } : {}),
        marks,
      };
    });
  }

  const motion = input.vision ? planMotion(planInput, budget, keyframes, candidatesByT) : [];

  /** @type {import('./fluid-storyboard.mjs').FluidLine[]} */
  const lines = [];
  for (const segment of input.segments ?? []) {
    const text = oneLine(segment?.text, 4000);
    if (text && finite(segment.from) && finite(segment.to)) lines.push({ type: 'speech', from: Math.round(segment.from), to: Math.round(segment.to), text });
  }
  const formatted = [];
  for (const event of events) {
    const text = formatFluidEvent(event, clickMarks.get(event));
    if (!text) continue;
    const last = formatted[formatted.length - 1];
    if (last && last.text === text && event.t - last.lastT <= 2000) {
      last.count += 1;
      last.lastT = event.t;
      continue;
    }
    formatted.push({ event, text, count: 1, lastT: event.t });
  }
  const eventLines = budget.eventLines ?? MAX_EVENT_LINES;
  const kept = formatted.length > eventLines
    ? [...formatted].sort((a, b) => eventPriority(a.event) - eventPriority(b.event) || a.event.t - b.event.t).slice(0, eventLines)
    : formatted;
  for (const entry of kept.sort((a, b) => a.event.t - b.event.t)) {
    lines.push({ type: 'event', t: Math.round(entry.event.t), text: entry.count > 1 ? `${entry.text} ×${entry.count}` : entry.text });
  }
  lines.sort((a, b) => lineTime(a) - lineTime(b) || (a.type === b.type ? 0 : a.type === 'speech' ? -1 : 1));

  const motionMs = (input.motion ?? []).reduce((sum, s) => sum + Math.max(0, (s?.to ?? 0) - (s?.from ?? 0)), 0);
  const keyTokens = keyframes.reduce((sum, k) => sum + fluidImageTokens(k.w, k.h), 0);
  const motionTokens = motion.reduce((sum, m) => sum + fluidImageTokens(m.sheet.width, m.sheet.height), 0);
  const textTokens = 60
    + lines.reduce((sum, line) => sum + (line.type === 'speech' ? 10 : 3) + fluidTextTokens(line.text), 0)
    + 10 * (keyframes.length + motion.length)
    + 2 * motion.reduce((sum, m) => sum + m.frames.length, 0);
  return {
    keyframes,
    motion,
    lines,
    eventsTruncated: formatted.length - kept.length,
    motionMs,
    estimate: {
      keyframes: keyTokens,
      motion: motionTokens,
      text: textTokens,
      total: keyTokens + motionTokens + textTokens,
      videoEquivalent: fluidVideoEquivalentTokens(input.durationMs, input.width, input.height),
    },
  };
}

function round4(value) {
  return Math.round(value * 10_000) / 10_000;
}

function lineTime(line) {
  return line.type === 'speech' ? line.from : line.t;
}

// ── The frozen storyboard ────────────────────────────────────────────────────

const ITEM_ORDER = { speech: 0, event: 1, keyframe: 2, motion: 3 };
const itemTime = item => (item.type === 'keyframe' || item.type === 'event' ? item.t : item.from);

/**
 * @param {FluidPlan} plan
 * @param {{ clipId: string, source: import('./fluid-storyboard.mjs').FluidSourceInfo, durationMs: number, detail: FluidDetail, assets: { keyframes: string[], motion: string[] } }} context
 * @returns {FluidStoryboard}
 */
export function buildStoryboard(plan, { clipId, source, durationMs, detail, assets }) {
  /** @type {import('./fluid-storyboard.mjs').FluidStoryboardItem[]} */
  const items = [];
  plan.keyframes.forEach((keyframe, i) => {
    const asset = assets.keyframes[i];
    if (!asset) throw new Error(`Keyframe ${i + 1} has no uploaded image`);
    items.push({ type: 'keyframe', t: keyframe.t, asset, w: keyframe.w, h: keyframe.h, reasons: keyframe.reasons, ...(keyframe.crop ? { crop: true } : {}) });
  });
  plan.motion.forEach((entry, i) => {
    const asset = assets.motion[i];
    if (!asset) throw new Error(`Motion sheet ${i + 1} has no uploaded image`);
    items.push({ type: 'motion', from: entry.from, to: entry.to, asset, w: entry.sheet.width, h: entry.sheet.height, tiles: entry.frames });
  });
  for (const line of plan.lines) items.push(line.type === 'speech' ? { ...line } : { ...line });
  items.sort((a, b) => itemTime(a) - itemTime(b) || ITEM_ORDER[a.type] - ITEM_ORDER[b.type]);
  const result = validateStoryboard({
    version: 1,
    clipId,
    source,
    durationMs: Math.round(durationMs),
    detail,
    items,
    motionMs: Math.round(plan.motionMs),
    eventsTruncated: plan.eventsTruncated,
  });
  if (!result.ok) throw new Error(`Storyboard is not valid: ${result.error}`);
  return result.value;
}

const SOURCE_KINDS = new Set(['preview', 'window', 'screen', 'region', 'tab']);
const REASONS = new Set(REASON_ORDER);
const MAX_TIME = FLUID_MAX_DURATION_MS + 5000;

const isInt = (value, lo, hi) => Number.isInteger(value) && value >= lo && value <= hi;
const isText = (value, max) => typeof value === 'string' && value.length <= max;

/** @param {unknown} value @returns {import('./fluid-storyboard.mjs').FluidValidation<FluidStoryboard>} */
export function validateStoryboard(value) {
  const fail = error => ({ ok: false, error });
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('not an object');
  const sb = /** @type {Record<string, any>} */ (value);
  if (sb.version !== 1) return fail('unsupported version');
  if (typeof sb.clipId !== 'string' || !FLUID_CLIP_ID_PATTERN.test(sb.clipId)) return fail('bad clipId');
  const src = sb.source;
  if (!src || typeof src !== 'object' || !SOURCE_KINDS.has(src.kind) || !isText(src.label, 120) || !src.label.trim()) return fail('bad source');
  if (src.detail !== undefined && !isText(src.detail, 400)) return fail('bad source detail');
  if (!isInt(src.width, 1, 16384) || !isInt(src.height, 1, 16384)) return fail('bad source size');
  if (!isInt(sb.durationMs, 0, MAX_TIME)) return fail('bad durationMs');
  if (!FLUID_DETAIL_IDS.includes(sb.detail)) return fail('bad detail');
  if (!isInt(sb.motionMs, 0, MAX_TIME) || !isInt(sb.eventsTruncated, 0, 100_000)) return fail('bad totals');
  if (!Array.isArray(sb.items) || sb.items.length > MAX_ITEMS) return fail('bad items');
  const limit = sb.durationMs + 5000;
  const items = [];
  let keyframes = 0;
  let motion = 0;
  let previous = -1;
  for (const [index, raw] of sb.items.entries()) {
    const where = `item ${index + 1}`;
    if (!raw || typeof raw !== 'object') return fail(`${where}: not an object`);
    let item;
    if (raw.type === 'keyframe') {
      if (!isInt(raw.t, 0, limit) || typeof raw.asset !== 'string' || !FLUID_ASSET_ID_PATTERN.test(raw.asset)) return fail(`${where}: bad keyframe`);
      if (!isInt(raw.w, 16, 4096) || !isInt(raw.h, 16, 4096)) return fail(`${where}: bad keyframe size`);
      if (!Array.isArray(raw.reasons) || raw.reasons.length > 6 || !raw.reasons.every(r => REASONS.has(r))) return fail(`${where}: bad reasons`);
      if (raw.crop !== undefined && raw.crop !== true) return fail(`${where}: bad crop`);
      keyframes += 1;
      item = { type: 'keyframe', t: raw.t, asset: raw.asset, w: raw.w, h: raw.h, reasons: [...raw.reasons], ...(raw.crop ? { crop: true } : {}) };
    } else if (raw.type === 'motion') {
      if (!isInt(raw.from, 0, limit) || !isInt(raw.to, raw.from, limit)) return fail(`${where}: bad motion range`);
      if (typeof raw.asset !== 'string' || !FLUID_ASSET_ID_PATTERN.test(raw.asset)) return fail(`${where}: bad motion asset`);
      if (!isInt(raw.w, 16, 4096) || !isInt(raw.h, 16, 4096)) return fail(`${where}: bad motion size`);
      if (!Array.isArray(raw.tiles) || !raw.tiles.length || raw.tiles.length > MAX_TILES || !raw.tiles.every(t => isInt(t, 0, limit))) return fail(`${where}: bad tiles`);
      motion += 1;
      item = { type: 'motion', from: raw.from, to: raw.to, asset: raw.asset, w: raw.w, h: raw.h, tiles: [...raw.tiles] };
    } else if (raw.type === 'speech') {
      if (!isInt(raw.from, 0, limit) || !isInt(raw.to, raw.from, limit) || !isText(raw.text, 4000) || !raw.text.trim()) return fail(`${where}: bad speech`);
      item = { type: 'speech', from: raw.from, to: raw.to, text: raw.text };
    } else if (raw.type === 'event') {
      if (!isInt(raw.t, 0, limit) || !isText(raw.text, 400) || !raw.text.trim()) return fail(`${where}: bad event`);
      item = { type: 'event', t: raw.t, text: raw.text };
    } else {
      return fail(`${where}: unknown type`);
    }
    const t = itemTime(item);
    if (t < previous) return fail(`${where}: out of time order`);
    previous = t;
    items.push(item);
  }
  if (keyframes > MAX_KEYFRAMES || motion > MAX_MOTION) return fail('too many images');
  return {
    ok: true,
    value: {
      version: 1,
      clipId: sb.clipId,
      source: {
        kind: src.kind,
        label: src.label,
        ...(src.detail !== undefined ? { detail: src.detail } : {}),
        width: src.width,
        height: src.height,
      },
      durationMs: sb.durationMs,
      detail: sb.detail,
      items,
      motionMs: sb.motionMs,
      eventsTruncated: sb.eventsTruncated,
    },
  };
}

/** @param {FluidStoryboard} storyboard */
export function storyboardAssetIds(storyboard) {
  const ids = [];
  for (const item of storyboard?.items ?? []) {
    if ((item.type === 'keyframe' || item.type === 'motion') && !ids.includes(item.asset)) ids.push(item.asset);
  }
  return ids;
}

/** @param {FluidStoryboard} storyboard */
export function canonicalStoryboardJson(storyboard) {
  const result = validateStoryboard(storyboard);
  if (!result.ok) throw new Error(`Storyboard is not valid: ${result.error}`);
  return JSON.stringify(result.value);
}
