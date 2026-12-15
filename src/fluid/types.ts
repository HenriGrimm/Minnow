/**
 * The seam between Fluid's capture engine (`src/fluid/engine/`) and its
 * composer UI (`src/fluid/ui/`). The UI never touches MediaStreams, workers or
 * the clip routes directly; the engine never touches the DOM outside the
 * `<video>` it is handed.
 */

import type { MinnowFluidCommand, MinnowFluidSourceRef } from '../electron';
import type {
  FluidCandidate,
  FluidDetail,
  FluidEvent,
  FluidLowresFrame,
  FluidMotionSpan,
  FluidPlan,
  FluidPointerSample,
  FluidSegment,
  FluidSourceInfo,
} from '../lib/fluid-storyboard.mjs';

/** `tab`: the browser's own picker when there is no Electron shell. */
export type FluidSourceRef = MinnowFluidSourceRef | { kind: 'tab' };

/** What a chat remembers between presses. */
export interface FluidChoice {
  source: FluidSourceRef;
  /** Shown on the strip and the card before the stream reports a size. */
  label: string;
  detail?: string;
  /** Microphone device id; `''` is the default device; `null` records no sound. */
  micDeviceId: string | null;
  /** Pointer marks and click events. */
  cursor: boolean;
  /** Windows loopback audio into the playback video only. */
  systemSound: boolean;
  quality: FluidDetail;
}

export type FluidStartErrorCode =
  | 'unsupported'
  | 'source-missing'
  | 'screen-permission'
  | 'denied'
  | 'busy'
  | 'server';

export class FluidStartError extends Error {
  readonly code: FluidStartErrorCode;
  constructor(code: FluidStartErrorCode, message: string) {
    super(message);
    this.name = 'FluidStartError';
    this.code = code;
  }
}

export interface FluidPip {
  t: number;
  /** Merged reasons within 700 ms: `click`, `speech`, `change`, `start`. */
  reasons: string[];
}

/** What the live strip draws. Published at most 10 times a second. */
export interface FluidLiveSnapshot {
  state: 'starting' | 'recording' | 'paused' | 'stopping';
  elapsedMs: number;
  maxMs: number;
  /** Latest mic level, 0–1. */
  level: number;
  /** Mic level for the whole clip so far, one value per 100 ms. */
  levels: number[];
  pips: FluidPip[];
  /** Stretches where the screen moved; the last may still be growing. */
  bands: FluidMotionSpan[];
  /** Finalized words so far, and the partial being spoken. */
  words: { final: string; partial: string };
  /** The newest context event as one line ("click button Save", "console TypeError…"). */
  lastEvent?: string;
  /** One-line notes: "Microphone unavailable", "No transcript: speech-to-text is off". */
  notes: string[];
}

export interface FluidRecordingSession {
  readonly clipId: string;
  readonly chatId: string;
  readonly choice: FluidChoice;
  /** The captured stream, for the strip's live thumbnail. Video only. */
  readonly stream: MediaStream;
  subscribe: (listener: (snapshot: FluidLiveSnapshot) => void) => () => void;
  /** The pill's buttons and the global stop shortcut. The UI decides what each does. */
  onCommand: (listener: (command: MinnowFluidCommand) => void) => () => void;
  pause: () => void;
  resume: () => void;
  /** Stops capture and hands over the clip. Resolves in well under a second. */
  stop: () => Promise<FluidStagedClip>;
  /** Stops capture and deletes everything recorded. */
  discard: () => Promise<void>;
}

/** A stopped recording waiting on the card. */
export interface FluidStagedClip {
  clipId: string;
  chatId: string;
  source: FluidSourceInfo;
  durationMs: number;
  candidates: FluidCandidate[];
  lowres: FluidLowresFrame[];
  motion: FluidMotionSpan[];
  segments: FluidSegment[];
  transcriptSource: 'stream' | 'batch' | 'none';
  events: FluidEvent[];
  pointer: FluidPointerSample[];
  /** Same-origin URL of the playback video (token added), or null when none was kept. */
  videoUrl: string | null;
  /** Object URL for a frame, from memory when possible. */
  frameUrl: (t: number, kind: 'frame' | 'lowres') => Promise<string>;
  /** Fires once when a better transcript replaces the streamed one. */
  onSegmentsRefined: (listener: (segments: FluidSegment[]) => void) => () => void;
}

export interface FluidPlanRequest {
  quality: FluidDetail;
  vision: boolean;
  removed?: { keyframes?: number[]; motion?: number[] };
  /** Transcript as edited on the card. */
  segments?: FluidSegment[];
}

/** Card previews: one object URL per planned keyframe and motion sheet, drawn as the model gets them. */
export interface FluidPlanPreview {
  keyframes: string[];
  motion: string[];
}

export interface FluidEngine {
  /** Lists the sources the popover offers (Electron), or null in a plain browser tab. */
  listSources: () => Promise<import('../electron').MinnowFluidSourceList | null>;
  start: (chatId: string, choice: FluidChoice) => Promise<FluidRecordingSession>;
  plan: (clip: FluidStagedClip, request: FluidPlanRequest) => FluidPlan;
  preview: (clip: FluidStagedClip, plan: FluidPlan) => Promise<FluidPlanPreview>;
  /**
   * Renders and uploads the plan's images, saves the card's edits, and writes
   * the frozen storyboard. Returns the hash a message references.
   */
  freeze: (clip: FluidStagedClip, plan: FluidPlan, request: FluidPlanRequest) => Promise<{ storyboard: string }>;
  /** Deletes an unsent clip. */
  discard: (clipId: string) => Promise<void>;
}
