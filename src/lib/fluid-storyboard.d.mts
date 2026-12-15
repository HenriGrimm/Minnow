/**
 * Fluid: types and pure selection for screen recordings sent to a model.
 *
 * Shared by the renderer (live strip, clip card, asset rendering at stop) and
 * the server (storyboard validation on upload). See `documentation/plans/fluid.md`.
 * Every time is milliseconds from the start of the clip.
 */

export type FluidDetail = 'glance' | 'standard' | 'detailed';

export interface FluidDetailBudget {
  /** Most keyframes, start and end included. */
  keyframes: number;
  /** Long edge a full keyframe is scaled to. */
  keyframeLongEdge: number;
  /** Extra crops of a changed region the budget may add. */
  crops: number;
  /** Most motion frames across the whole clip. */
  motionFrames: number;
  /** Highest motion frame rate. */
  motionFps: number;
  /** Pack every motion stretch into one sheet. */
  singleSheet: boolean;
  /** Recording stops by itself at this length. */
  maxDurationMs: number;
  /** Most event lines in the storyboard; fluid_events has the rest. */
  eventLines: number;
}

/** A detail level's budget for one recording's length. */
export interface FluidScaledBudget extends FluidDetailBudget {
  /** Most motion sheets. */
  motionSheets: number;
}

/** The longest recording at any detail level (15 minutes). */
export declare const FLUID_MAX_DURATION_MS: number;
/** Budgets for a recording of up to two minutes; longer ones grow from these. */
export declare const FLUID_DETAILS: Readonly<Record<FluidDetail, Readonly<FluidDetailBudget>>>;
/** The budget for a recording of this length: grown per minute past the first two, up to a ceiling. */
export declare function fluidBudget(detail: FluidDetail, durationMs: number): FluidScaledBudget;
export declare const FLUID_DETAIL_IDS: readonly FluidDetail[];
/** Most clips on one message. */
export declare const FLUID_MAX_CLIPS_PER_MESSAGE: 3;
/** `c_` + 12 lowercase hex. */
export declare const FLUID_CLIP_ID_PATTERN: RegExp;
/** `a_` + 24 lowercase hex: the first 24 hex of the asset bytes' SHA-256. */
export declare const FLUID_ASSET_ID_PATTERN: RegExp;
/** 24 lowercase hex: the first 24 hex of the storyboard JSON's SHA-256. */
export declare const FLUID_STORYBOARD_HASH_PATTERN: RegExp;
/** Changed-area fraction that counts as motion (2%). */
export declare const FLUID_MOTION_AREA: number;
/** Low-res track long edge (448 px) and rate (4 fps). */
export declare const FLUID_LOWRES_LONG_EDGE: number;
export declare const FLUID_LOWRES_FPS: number;
/** Sampler rate (10 fps). */
export declare const FLUID_SAMPLER_FPS: number;
/** Luma thumbnail the sampler diffs (96×60) and the signature grid (8×5). */
export declare const FLUID_THUMB_SIZE: Readonly<{ w: number; h: number }>;
export declare const FLUID_SIG_SIZE: Readonly<{ w: number; h: number }>;

/** A rectangle in 0–1 coordinates of the source frame. */
export interface FluidRect { x: number; y: number; w: number; h: number }
export interface FluidPoint { x: number; y: number }

// ── Sources ──────────────────────────────────────────────────────────────────

/** `tab`: a plain browser tab's own getDisplayMedia picker (no Electron). */
export type FluidSourceKind = 'preview' | 'window' | 'screen' | 'region' | 'tab';

/** What the header and the bubble say about the source. */
export interface FluidSourceInfo {
  kind: FluidSourceKind;
  /** Short name: "Preview", "Figma", "Display 1". */
  label: string;
  /** Page URL without its query string, or the window title. */
  detail?: string;
  /** Captured frame size in pixels. */
  width: number;
  height: number;
}

// ── What the recorder collects ───────────────────────────────────────────────

export type FluidCandidateReason = 'start' | 'end' | 'settle' | 'click' | 'interval';

/** A full-size frame the sampler kept (`frames/<t>.jpg` on the server). */
export interface FluidCandidate {
  t: number;
  w: number;
  h: number;
  reasons: FluidCandidateReason[];
  /** Changed area (0–1) against the previous kept frame. */
  change: number;
  /** Bounding box of that change. */
  box?: FluidRect;
  /** 8×5 luma signature, 40 values 0–255, for near-duplicate checks. */
  sig?: number[];
}

/** One frame of the 448 px track (`lowres/<t>.jpg`). */
export interface FluidLowresFrame {
  t: number;
  w: number;
  h: number;
  /** Changed area (0–1) against the previous low-res frame. */
  change: number;
  /** Kept because the screen changed, not by the 4 fps clock. */
  burst?: boolean;
  sig?: number[];
}

export interface FluidMotionSpan { from: number; to: number }

/** One sampler measurement: changed area against the previous sample. */
export interface FluidActivitySample { t: number; area: number }

export interface FluidWord { t: number; w: string }
export interface FluidSegment {
  from: number;
  to: number;
  text: string;
  /** Word times when the backend gave them; otherwise interpolated on use. */
  words?: FluidWord[];
}

/** A stretch of speech the level meter heard. */
export interface FluidSpeechBurst { from: number; to: number }

export interface FluidClickTarget {
  role?: string;
  name?: string;
  text?: string;
  selector?: string;
  tag?: string;
}

export type FluidEvent =
  | { t: number; kind: 'click'; x?: number; y?: number; button?: 'left' | 'right' | 'middle'; target?: FluidClickTarget }
  | { t: number; kind: 'console'; level: 'error' | 'warning'; text: string; source?: string }
  | { t: number; kind: 'exception'; text: string; source?: string }
  | { t: number; kind: 'network'; method: string; url: string; status: number; error?: string }
  | { t: number; kind: 'navigate'; url: string; title?: string }
  | { t: number; kind: 'pause' }
  | { t: number; kind: 'resume' };

/** Pointer position in 0–1 source coordinates. */
export interface FluidPointerSample { t: number; x: number; y: number }

// ── Planning (renderer, before assets exist) ─────────────────────────────────

export interface FluidPlanInput {
  durationMs: number;
  width: number;
  height: number;
  detail: FluidDetail;
  candidates: FluidCandidate[];
  lowres: FluidLowresFrame[];
  motion: FluidMotionSpan[];
  segments: FluidSegment[];
  events: FluidEvent[];
  pointer?: FluidPointerSample[];
  /** What the user took out on the card: keyframe candidate times, motion span starts. */
  removed?: { keyframes?: number[]; motion?: number[] };
  /** Whether the target model reads images. Text-only plans keep no pixels. */
  vision: boolean;
}

export interface FluidKeyframeMarks {
  pointer?: FluidPoint;
  /** Pointer path since the previous keyframe, oldest first, at most 12 points. */
  trail?: FluidPoint[];
  /** Clicks shortly before this frame; `n` is the set-of-mark label when the click has a target. */
  clicks?: (FluidPoint & { n?: number })[];
}

export interface FluidPlannedKeyframe {
  /** The candidate's time; also its frame file. */
  t: number;
  reasons: string[];
  score: number;
  /** Output size in pixels, snapped to the 32 px grid, never upscaled. */
  w: number;
  h: number;
  /** Set when this keyframe is a crop of the changed region. */
  crop?: FluidRect;
  marks: FluidKeyframeMarks;
}

/** Tile `i` (0-based) sits at x = (i % cols) × (tileW + gap), y = ⌊i / cols⌋ × (tileH + gap). */
export interface FluidSheetLayout {
  cols: number;
  rows: number;
  tileW: number;
  tileH: number;
  /** Gutter between tiles, so a model sees separate frames. */
  gap: number;
  width: number;
  height: number;
}

export interface FluidPlannedMotion {
  from: number;
  to: number;
  /** Low-res frame times in order; tile n (1-based) is frames[n - 1]. */
  frames: number[];
  sheet: FluidSheetLayout;
}

export type FluidLine =
  | { type: 'speech'; from: number; to: number; text: string }
  | { type: 'event'; t: number; text: string };

export interface FluidEstimate {
  keyframes: number;
  motion: number;
  text: number;
  total: number;
  /** The same clip as 1 fps frames at 1280 px, for comparison. */
  videoEquivalent: number;
}

export interface FluidPlan {
  keyframes: FluidPlannedKeyframe[];
  motion: FluidPlannedMotion[];
  lines: FluidLine[];
  /** Events dropped by the 40-line cap. */
  eventsTruncated: number;
  /** Total milliseconds the screen moved. */
  motionMs: number;
  estimate: FluidEstimate;
}

/** Keyframes, motion sheets and lines for a recording. Pure and deterministic. */
export declare function planStoryboard(input: FluidPlanInput): FluidPlan;

/** Motion spans from sampler activity: ≥ 2% area, merged within 1 s, padded 0.5 s, clamped to the clip. */
export declare function detectMotionSpans(
  samples: FluidActivitySample[],
  options: { durationMs: number; area?: number; mergeMs?: number; padMs?: number },
): FluidMotionSpan[];

/** 3 or 4 columns, whichever leaves fewer empty cells; tile height follows the source aspect. */
export declare function layoutContactSheet(count: number, source: { width: number; height: number }): FluidSheetLayout;

/** Fit `width × height` inside `longEdge`, snapped down to the 32 px grid, never upscaled. */
export declare function fitSize(width: number, height: number, longEdge: number): { w: number; h: number };

/**
 * Stamp streamed segments (text plus arrival time) onto the speech bursts the
 * level meter heard. Each segment takes the bursts that ended before it arrived
 * and that no earlier segment took; with none, it ends at arrival and starts
 * by its word count (≈ 2.6 words a second).
 */
export declare function alignSegmentsToBursts(
  segments: { text: string; arrivedAt: number }[],
  bursts: FluidSpeechBurst[],
): FluidSegment[];

/** Word times for a segment: its own, else spread across it by character length. */
export declare function segmentWordTimes(segment: FluidSegment): FluidWord[];

/** "0:04.2"; `{ tenths: false }` gives "0:04". */
export declare function formatFluidTime(ms: number, options?: { tenths?: boolean }): string;

/** Tile times for a motion sheet: tenths, or hundredths when two tiles would read the same. */
export declare function formatTileTimes(times: number[]): string[];

/** One event as a single text line, query strings stripped. */
export declare function formatFluidEvent(event: FluidEvent, mark?: number): string;

// ── The frozen storyboard (what a message references) ───────────────────────

export type FluidStoryboardItem =
  | { type: 'keyframe'; t: number; asset: string; w: number; h: number; reasons: string[]; crop?: true }
  | { type: 'motion'; from: number; to: number; asset: string; w: number; h: number; tiles: number[] }
  | { type: 'speech'; from: number; to: number; text: string }
  | { type: 'event'; t: number; text: string };

export interface FluidStoryboard {
  version: 1;
  clipId: string;
  source: FluidSourceInfo;
  durationMs: number;
  detail: FluidDetail;
  /** Time order. */
  items: FluidStoryboardItem[];
  motionMs: number;
  eventsTruncated: number;
}

/**
 * Join a plan with the asset ids its images were uploaded as. `assets.keyframes[i]`
 * belongs to `plan.keyframes[i]`, `assets.motion[i]` to `plan.motion[i]`.
 */
export declare function buildStoryboard(
  plan: FluidPlan,
  context: {
    clipId: string;
    source: FluidSourceInfo;
    durationMs: number;
    detail: FluidDetail;
    assets: { keyframes: string[]; motion: string[] };
  },
): FluidStoryboard;

export type FluidValidation<T> = { ok: true; value: T } | { ok: false; error: string };

/** Shape, caps and time order. Returns a normalized copy holding only known fields. */
export declare function validateStoryboard(value: unknown): FluidValidation<FluidStoryboard>;

/** Every asset id a storyboard references, in item order, without repeats. */
export declare function storyboardAssetIds(storyboard: FluidStoryboard): string[];

/** The canonical JSON a storyboard hash is taken over. */
export declare function canonicalStoryboardJson(storyboard: FluidStoryboard): string;

// ── The clip store contract (server/fluid, `/api/fluid/*`) ───────────────────

export type FluidClipState = 'recording' | 'ready' | 'sent';

/** `~/.minnow/fluid/clips/<clipId>/manifest.json`. The server owns this file. */
export interface FluidClipManifest {
  version: 1;
  clipId: string;
  chatId: string;
  state: FluidClipState;
  createdAt: number;
  /** Set when a message first references the clip. */
  sentAt?: number;
  source: FluidSourceInfo;
  detail: FluidDetail;
  durationMs: number;
  candidates: FluidCandidate[];
  lowres: FluidLowresFrame[];
  motion: FluidMotionSpan[];
  segments: FluidSegment[];
  /** `stream`: client-stamped; `batch`: re-transcribed after stop; `none`: no words. */
  transcriptSource: 'stream' | 'batch' | 'none';
  /** The user changed the transcript on the card. */
  transcriptEdited?: boolean;
  events: FluidEvent[];
  pointer: FluidPointerSample[];
  /** Playback video, when one was uploaded. */
  video?: { mime: string; bytes: number };
  /** Storyboard hashes written for this clip, oldest first. */
  storyboards: string[];
}

/**
 * `POST /api/fluid/clips` body. Reply: `{ clip: FluidClipManifest }`.
 * The server assigns `clipId`; `chatId` must name an existing chat.
 */
export interface FluidCreateClipRequest {
  chatId: string;
  source: FluidSourceInfo;
  detail: FluidDetail;
}

/**
 * `PATCH /api/fluid/clips/:clipId` body: the fields the recorder and the card
 * set. Each field replaces the stored one. Refused once the clip is `sent`.
 */
export interface FluidPatchClipRequest {
  state?: 'ready';
  detail?: FluidDetail;
  durationMs?: number;
  source?: FluidSourceInfo;
  candidates?: FluidCandidate[];
  lowres?: FluidLowresFrame[];
  motion?: FluidMotionSpan[];
  segments?: FluidSegment[];
  transcriptSource?: 'stream' | 'batch' | 'none';
  transcriptEdited?: boolean;
  events?: FluidEvent[];
  pointer?: FluidPointerSample[];
}

/** What a sent user row stores per clip: `UserMessage.fluid`. */
export interface FluidMessageRef {
  clipId: string;
  /** Storyboard hash. */
  storyboard: string;
}
