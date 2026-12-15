/**
 * Shared fakes for the Fluid composer UI suites: a deterministic engine,
 * a scriptable recording session and the composer markup.
 */

import type { MinnowFluidCommand, MinnowFluidSourceList } from '../../src/electron.d.ts';
import type { FluidPlan } from '../../src/lib/fluid-storyboard.mjs';
import type {
  FluidChoice,
  FluidEngine,
  FluidLiveSnapshot,
  FluidPlanRequest,
  FluidRecordingSession,
  FluidStagedClip,
} from '../../src/fluid/types.ts';

export const CHAT = 'chat-fluid';
export const HASH = 'abcdefabcdefabcdefabcdef';

/** Browser globals the DOM helper does not install. Call once per suite, before the UI modules run. */
export function installFluidGlobals(): void {
  const win = window as unknown as Record<string, unknown>;
  const g = globalThis as Record<string, unknown>;
  for (const name of [
    'HTMLButtonElement', 'HTMLVideoElement', 'HTMLCanvasElement', 'HTMLTextAreaElement', 'Text',
    'NodeFilter', 'KeyboardEvent', 'MouseEvent', 'Event', 'MutationObserver', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'sessionStorage',
  ]) {
    if (name in win) Object.defineProperty(g, name, { configurable: true, writable: true, value: win[name] });
  }
}

export function mountComposer(): void {
  document.body.innerHTML = `
    <div id="chatArea"></div>
    <div class="input-bar">
      <div class="input-bar-composer">
        <div id="attachPreview"></div>
        <div class="input-row"><textarea id="msgInput"></textarea></div>
      </div>
      <div class="input-bar-send-stack">
        <div id="composerInsetActions"><button id="btnComposerMic" type="button"></button></div>
        <button id="sendBtn" class="send-btn" type="button" aria-label="Send message"></button>
      </div>
    </div>`;
}

export function flush(times = 6): Promise<void> {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i++) chain = chain.then(() => new Promise((resolve) => setTimeout(resolve, 0)));
  return chain;
}

export const SOURCES: MinnowFluidSourceList = {
  minnow: [{ ref: { kind: 'preview', instanceId: 'i1', tabId: 't1' }, label: 'Preview', detail: 'http://localhost:5173/' }],
  windows: [{ ref: { kind: 'window', id: 'window:1', name: 'Figma' }, label: 'Figma' }],
  screens: [{ ref: { kind: 'screen', id: 'screen:0', displayId: '1' }, label: 'Display 1' }],
  screenPermission: 'granted',
};

export function previewChoice(overrides: Partial<FluidChoice> = {}): FluidChoice {
  return {
    source: { kind: 'preview', instanceId: 'i1', tabId: 't1' },
    label: 'Preview',
    micDeviceId: '',
    cursor: true,
    systemSound: false,
    quality: 'standard',
    ...overrides,
  };
}

let clipSeq = 0;

export function makeClip(chatId = CHAT): FluidStagedClip {
  clipSeq++;
  return {
    clipId: `c_${String(clipSeq).padStart(12, '0')}`,
    chatId,
    source: { kind: 'preview', label: 'Preview', width: 1280, height: 800 },
    durationMs: 4200,
    candidates: [
      { t: 0, w: 1280, h: 800, reasons: ['start'], change: 0 },
      { t: 1500, w: 1280, h: 800, reasons: ['click'], change: 0.2 },
      { t: 4200, w: 1280, h: 800, reasons: ['end'], change: 0.1 },
    ],
    lowres: [],
    motion: [{ from: 2000, to: 3000 }],
    segments: [{ from: 200, to: 1400, text: 'this button is wrong' }],
    transcriptSource: 'stream',
    events: [],
    pointer: [],
    videoUrl: null,
    frameUrl: async () => 'blob:frame',
    onSegmentsRefined: () => () => {},
  };
}

/** Deterministic: every candidate is a keyframe unless removed; text-only plans keep no pixels. */
export function fakePlan(clip: FluidStagedClip, request: FluidPlanRequest): FluidPlan {
  const removedFrames = new Set(request.removed?.keyframes ?? []);
  const removedMotion = new Set(request.removed?.motion ?? []);
  const keyframes = request.vision
    ? clip.candidates.filter((c) => !removedFrames.has(c.t)).map((c) => ({ t: c.t, reasons: [...c.reasons], score: 1, w: 1024, h: 640, marks: {} }))
    : [];
  const motion = request.vision
    ? clip.motion.filter((m) => !removedMotion.has(m.from)).map((m) => ({
      from: m.from, to: m.to, frames: [m.from, m.to],
      sheet: { cols: 3, rows: 1, tileW: 256, tileH: 160, gap: 4, width: 776, height: 160 },
    }))
    : [];
  const lines = (request.segments ?? clip.segments).map((s) => ({ type: 'speech' as const, from: s.from, to: s.to, text: s.text }));
  const keyframeTokens = keyframes.length * 874;
  const motionTokens = motion.length * 166;
  return {
    keyframes, motion, lines, eventsTruncated: 0, motionMs: 1000,
    estimate: { keyframes: keyframeTokens, motion: motionTokens, text: 40, total: keyframeTokens + motionTokens + 40, videoEquivalent: 9000 },
  };
}

export function fakeSession(chatId: string, choice: FluidChoice, clip: FluidStagedClip) {
  const listeners = new Set<(snapshot: FluidLiveSnapshot) => void>();
  const commands = new Set<(command: MinnowFluidCommand) => void>();
  const calls = { stop: 0, discard: 0, pause: 0, resume: 0 };
  const session: FluidRecordingSession = {
    clipId: clip.clipId,
    chatId,
    choice,
    stream: null as unknown as MediaStream,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    onCommand: (listener) => { commands.add(listener); return () => { commands.delete(listener); }; },
    pause: () => { calls.pause++; },
    resume: () => { calls.resume++; },
    stop: async () => { calls.stop++; return clip; },
    discard: async () => { calls.discard++; },
  };
  return {
    session,
    calls,
    emit: (snapshot: Partial<FluidLiveSnapshot>) => {
      const full: FluidLiveSnapshot = {
        state: 'recording', elapsedMs: 1000, maxMs: 120_000, level: 0.2, levels: [0.1, 0.4, 0.2],
        pips: [], bands: [], words: { final: '', partial: '' }, notes: [], ...snapshot,
      };
      for (const listener of listeners) listener(full);
    },
    command: (command: MinnowFluidCommand) => { for (const listener of commands) listener(command); },
  };
}

export function fakeEngine(options: { list?: MinnowFluidSourceList | null } = {}) {
  const calls = { start: [] as FluidChoice[], freeze: 0, discard: [] as string[] };
  let last: ReturnType<typeof fakeSession> | null = null;
  const engine: FluidEngine = {
    listSources: async () => (options.list === undefined ? SOURCES : options.list),
    start: async (chatId, choice) => {
      calls.start.push(choice);
      last = fakeSession(chatId, choice, makeClip(chatId));
      return last.session;
    },
    plan: fakePlan,
    preview: async (_clip, plan) => ({
      keyframes: plan.keyframes.map((k) => `blob:k${k.t}`),
      motion: plan.motion.map((m) => `blob:m${m.from}`),
    }),
    freeze: async () => { calls.freeze++; return { storyboard: HASH }; },
    discard: async (clipId) => { calls.discard.push(clipId); },
  };
  return { engine, calls, session: () => last! };
}
