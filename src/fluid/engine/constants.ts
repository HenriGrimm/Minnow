/**
 * Sampler and recorder tuning. The thresholds follow `documentation/plans/fluid.md`
 * § Capture-time sampling; the selection side lives in `src/lib/fluid-storyboard.mjs`.
 */

/** Sampler rate: fast enough to see a flash shorter than a third of a second. */
export const SAMPLE_INTERVAL_MS = 95;
/** Luma thumbnail the sampler diffs. */
export const THUMB_W = 96;
export const THUMB_H = 60;
/** Grid that gives the bounding box of a change. */
export const GRID_COLS = 12;
export const GRID_ROWS = 8;
/** Signature grid for near-duplicate checks (40 values). */
export const SIG_COLS = 8;
export const SIG_ROWS = 5;
/** A pixel changed when its luma moved by more than this (0–255). */
export const PIXEL_DELTA = 24;
/** A grid block counts toward the change box with at least this many changed pixels. */
export const BLOCK_MIN_PIXELS = 3;
/** Below this changed area the screen is still ("diff under ε"). */
export const STILL_AREA = 0.002;
/** Changed area that counts as motion (and takes a burst low-res frame). */
export const MOTION_AREA = 0.02;
/** A settled frame becomes a candidate when it differs from the last kept one by this much. */
export const KEEP_AREA = 0.01;
/** Quiet time before a frame counts as settled. */
export const SETTLE_MS = 250;
/** After a click: take the frame once quiet for SETTLE_MS, but no later than this. */
export const CLICK_DEADLINE_MS = 600;
/** Earliest a click frame is taken, so the click's own feedback has painted. */
export const CLICK_MIN_MS = 150;
/** On a static screen, one candidate this often. */
export const INTERVAL_MS = 10_000;
/**
 * Candidates are kept at up to this long edge, so the card can switch detail
 * without re-recording and fluid_rewatch can zoom into real pixels on the server.
 */
export const CANDIDATE_LONG_EDGE = 2560;
export const CANDIDATE_QUALITY = 0.86;
/** The low-res track. */
export const LOWRES_LONG_EDGE = 448;
export const LOWRES_INTERVAL_MS = 250;
export const LOWRES_QUALITY = 0.75;
/** Storyboard images the model receives. */
export const ASSET_QUALITY = 0.85;
/** In-memory frame bytes before uploaded copies are dropped. */
export const MEMORY_BUDGET_BYTES = 120 * 1024 * 1024;
/** Pips closer than this merge on the live strip. */
export const PIP_MERGE_MS = 700;
/** Mic level sampling and the per-bucket level the strip draws. */
export const LEVEL_SAMPLE_MS = 33;
export const LEVEL_BUCKET_MS = 100;
/** Normalized level (average frequency energy / 42) that counts as speech. */
export const SPEECH_LEVEL = 5 / 42;
/** Speech must last this long to open a burst, and silence this long to close it. */
export const SPEECH_OPEN_MS = 100;
export const SPEECH_HANGOVER_MS = 400;
/** Pointer samples kept: at most one per this interval, and only when it moved. */
export const POINTER_MIN_MS = 100;
export const POINTER_MIN_MOVE = 0.002;
/** Most context events kept per clip (the store takes up to 4000). */
export const MAX_EVENTS = 2000;
/** How long Stop waits for the sampler's last frame. */
export const FLUSH_WAIT_MS = 250;
