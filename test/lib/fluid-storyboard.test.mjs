import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FLUID_DETAILS,
  FLUID_MAX_DURATION_MS,
  alignSegmentsToBursts,
  buildStoryboard,
  canonicalStoryboardJson,
  detectMotionSpans,
  fitSize,
  fluidBudget,
  formatFluidEvent,
  formatFluidTime,
  formatTileTimes,
  layoutContactSheet,
  planStoryboard,
  segmentWordTimes,
  storyboardAssetIds,
  validateStoryboard,
} from '../../src/lib/fluid-storyboard.mjs';
import { fluidHeader, fluidPlaceholder, FLUID_PLACEHOLDER_PATTERN, renderFluidParts } from '../../src/lib/fluid-render.mjs';
import { estimateStoryboardTokens, fluidImageTokens, fluidVideoEquivalentTokens } from '../../src/lib/fluid-tokens.mjs';

const sig = value => Array.from({ length: 40 }, () => value);

/**
 * The plan's example: settings page, a click on Save at 4.1 s, a "Saving…"
 * flash from 4.1 to 4.45 s, a second change at 7.5 s, 11.6 s in all. As the
 * sampler records it: the click frame is taken once the screen settles (4.7 s),
 * so the flash itself lives only in the low-res track.
 */
function example(overrides = {}) {
  const lowres = [];
  const screenAt = t => (t >= 4100 && t <= 4450 ? 140 : t >= 7450 ? 180 : 100);
  for (let t = 0; t <= 11_500; t += 250) lowres.push({ t, w: 448, h: 280, change: 0, sig: sig(screenAt(t)) });
  for (const t of [4150, 4300, 4450]) lowres.push({ t, w: 448, h: 280, change: 0.04, burst: true, sig: sig(140) });
  for (const t of [7450, 7600]) lowres.push({ t, w: 448, h: 280, change: 0.3, burst: true, sig: sig(180) });
  lowres.sort((a, b) => a.t - b.t);
  return {
    durationMs: 11_600,
    width: 1280,
    height: 800,
    detail: 'standard',
    vision: true,
    candidates: [
      { t: 0, w: 1280, h: 800, reasons: ['start'], change: 0, sig: sig(100) },
      { t: 2100, w: 1280, h: 800, reasons: ['settle'], change: 0.05, box: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 }, sig: sig(110) },
      { t: 4700, w: 1280, h: 800, reasons: ['click'], change: 0.03, box: { x: 0.6, y: 0.7, w: 0.15, h: 0.08 }, sig: sig(104) },
      { t: 7500, w: 1280, h: 800, reasons: ['settle'], change: 0.3, sig: sig(180) },
      { t: 11_600, w: 1280, h: 800, reasons: ['end'], change: 0.05, sig: sig(170) },
    ],
    lowres,
    motion: [{ from: 3600, to: 5200 }, { from: 7000, to: 8100 }],
    segments: [
      { from: 0, to: 4300, text: 'So on the settings page, when I click save here,' },
      { from: 4300, to: 7900, text: 'it flashes and then nothing. No toast, and the console throws an error.' },
    ],
    events: [
      { t: 4100, kind: 'click', x: 0.66, y: 0.74, button: 'left', target: { role: 'button', name: 'Save changes' } },
      { t: 4400, kind: 'console', level: 'error', text: "TypeError: Cannot read properties of undefined (reading 'id')", source: 'http://localhost:5173/src/settings.ts?t=1:42' },
      { t: 4500, kind: 'network', method: 'POST', url: 'http://localhost:5173/api/profile?token=secret', status: 500 },
    ],
    pointer: [
      { t: 3000, x: 0.3, y: 0.3 },
      { t: 3600, x: 0.5, y: 0.6 },
      { t: 4100, x: 0.66, y: 0.74 },
    ],
    ...overrides,
  };
}

test('formats times and sizes', () => {
  assert.equal(formatFluidTime(4200), '0:04.2');
  assert.equal(formatFluidTime(65_049), '1:05.0');
  assert.equal(formatFluidTime(42_400, { tenths: false }), '0:42');
  assert.equal(formatFluidTime(-5), '0:00.0');
  assert.deepEqual(fitSize(1280, 800, 1024), { w: 1024, h: 640 });
  assert.deepEqual(fitSize(1920, 1080, 768), { w: 768, h: 416 });
  assert.deepEqual(fitSize(600, 400, 1280), { w: 576, h: 384 }, 'never upscaled, snapped down');
});

test('motion spans: a 300 ms flash is kept, blinks and pointer-sized changes are not', () => {
  const samples = [];
  for (let t = 100; t <= 10_000; t += 100) {
    let area = 0;
    if (t >= 4100 && t <= 4400) area = 0.05; // the toast
    if (t % 1000 === 0) area = 0.004; // a caret blink
    if (t >= 8000 && t <= 8300) area = 0.012; // the pointer moving
    samples.push({ t, area });
  }
  assert.deepEqual(detectMotionSpans(samples, { durationMs: 10_000 }), [{ from: 3500, to: 4900 }]);
});

test('motion spans merge within 1 s and clamp to the clip', () => {
  const samples = [{ t: 200, area: 0.5 }, { t: 1000, area: 0.3 }, { t: 1900, area: 0.4 }, { t: 9900, area: 0.2 }];
  assert.deepEqual(detectMotionSpans(samples, { durationMs: 10_000 }), [{ from: 0, to: 2400 }, { from: 9300, to: 10_000 }]);
});

test('contact sheets: 3 or 4 across, whichever leaves fewer empty cells', () => {
  const src = { width: 1280, height: 800 };
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 12].map(n => layoutContactSheet(n, src).cols), [1, 2, 3, 4, 3, 3, 4, 4, 3, 4]);
  const full = layoutContactSheet(12, src);
  assert.equal(full.tileH, 160);
  assert.equal(full.width, 4 * 256 + 3 * 4);
  assert.equal(full.height, 3 * 160 + 2 * 4);
  assert.equal(layoutContactSheet(40, src).cols * layoutContactSheet(40, src).rows, 12, 'capped at 12 tiles');
});

test('words: interpolated across a segment, anchored to speech bursts', () => {
  const words = segmentWordTimes({ from: 1000, to: 2000, text: 'click here now' });
  assert.deepEqual(words.map(w => w.w), ['click', 'here', 'now']);
  assert.equal(words[0].t, 1000);
  assert.ok(words[1].t > 1000 && words[2].t < 2000);

  const aligned = alignSegmentsToBursts(
    [{ text: 'first thought', arrivedAt: 3200 }, { text: 'second one here', arrivedAt: 9000 }, { text: 'late words', arrivedAt: 9500 }],
    [{ from: 400, to: 1800 }, { from: 2000, to: 2900 }, { from: 6000, to: 8200 }],
  );
  assert.deepEqual(aligned.map(s => [s.from, s.to]), [[400, 2900], [6000, 8200], [8731, 9500]]);
});

test('events become one line each, query strings stripped', () => {
  const [click, consoleError, network] = example().events;
  assert.equal(formatFluidEvent(click, 1), 'click button "Save changes" [1]');
  assert.equal(formatFluidEvent(consoleError), "console error: TypeError: Cannot read properties of undefined (reading 'id') (http://localhost:5173/src/settings.ts)");
  assert.equal(formatFluidEvent(network), 'network POST http://localhost:5173/api/profile → 500');
  assert.equal(formatFluidEvent({ t: 1, kind: 'network', method: 'get', url: 'https://x.test/a#frag', status: 0, error: 'net::ERR_FAILED' }), 'network GET https://x.test/a → net::ERR_FAILED');
});

test('standard plan: start, the screen they pointed at, the big change, end; the flash goes to the motion track', () => {
  const plan = planStoryboard(example());
  assert.deepEqual(plan.keyframes.filter(k => !k.crop).map(k => k.t), [0, 2100, 7500, 11_600]);
  // "click save here" at about 4 s: the screen then was the 2.1 s one, and the click is drawn on it.
  const pointed = plan.keyframes.find(k => k.t === 2100);
  assert.deepEqual(pointed.reasons, ['speech', 'change']);
  assert.deepEqual(pointed.marks.clicks, [{ x: 0.66, y: 0.74, n: 1 }]);
  assert.deepEqual(pointed.marks.pointer, { x: 0.66, y: 0.74 });
  assert.deepEqual(pointed.marks.trail, [{ x: 0.3, y: 0.3 }, { x: 0.5, y: 0.6 }, { x: 0.66, y: 0.74 }]);
  // The after-click frame did not make the budget, so it comes as a close-up.
  const closeUp = plan.keyframes.find(k => k.crop);
  assert.equal(closeUp?.t, 4700);
  assert.ok(Math.max(closeUp.w, closeUp.h) <= 768);
  for (const keyframe of plan.keyframes) assert.ok(keyframe.w <= 1024 && keyframe.w % 32 === 0 && keyframe.h % 32 === 0);

  assert.equal(plan.motion.length, 2);
  const flash = plan.motion[0];
  assert.deepEqual([flash.from, flash.to], [3600, 5200]);
  for (const t of [4150, 4300, 4450]) assert.ok(flash.frames.includes(t), `flash frame ${t} kept`);
  // Unchanged frames around the flash collapse into one tile each side.
  assert.ok(flash.frames.length < 8, flash.frames.join(','));
  assert.ok(flash.frames.length <= Math.ceil(1.6 * 4));
  assert.ok(plan.motion.reduce((n, m) => n + m.frames.length, 0) <= FLUID_DETAILS.standard.motionFrames);

  assert.deepEqual(plan.lines.map(l => l.type), ['speech', 'event', 'speech', 'event', 'event']);
  assert.equal(plan.motionMs, 2700);
  assert.ok(plan.estimate.total > 0 && plan.estimate.total < plan.estimate.videoEquivalent / 3);
});

test('a motion frame that repeats a keyframe within 300 ms is dropped', () => {
  const input = example();
  input.lowres.push({ t: 7400, w: 448, h: 280, change: 0.3, burst: true, sig: sig(180) });
  input.lowres.sort((a, b) => a.t - b.t);
  const plan = planStoryboard(input);
  const second = plan.motion.find(m => m.from === 7000);
  assert.ok(second, 'the second span still has frames');
  for (const t of second.frames) assert.ok(Math.abs(t - 7500) > 300, `frame ${t} repeats the 7.5 s keyframe`);
});

test('glance: three keyframes and a single sheet; detailed fills long gaps', () => {
  const glance = planStoryboard(example({ detail: 'glance' }));
  assert.equal(glance.keyframes.length, 3);
  assert.equal(glance.motion.length, 1);
  assert.ok(glance.motion[0].frames.length <= 12);
  for (const keyframe of glance.keyframes) assert.ok(Math.max(keyframe.w, keyframe.h) <= 768);

  const detailed = planStoryboard(example({ detail: 'detailed' }));
  assert.ok(detailed.keyframes.some(k => k.t === 4700 && !k.crop), 'every candidate fits');
  assert.ok(detailed.keyframes.length <= FLUID_DETAILS.detailed.keyframes + FLUID_DETAILS.detailed.crops);
});

test('crops stand in for dropped frames with a small changed region', () => {
  const input = example();
  input.candidates.splice(3, 0, { t: 5600, w: 1280, h: 800, reasons: ['click'], change: 0.02, box: { x: 0.4, y: 0.4, w: 0.1, h: 0.05 }, sig: sig(90) });
  input.events.push({ t: 5500, kind: 'click', x: 0.45, y: 0.42, target: { role: 'link', name: 'Profile' } });
  const plan = planStoryboard(input);
  const crops = plan.keyframes.filter(k => k.crop);
  assert.ok(crops.length >= 1 && crops.length <= FLUID_DETAILS.standard.crops);
  for (const crop of crops) assert.ok(Math.max(crop.w, crop.h) <= 768);
});

test('text-only plans keep words and events but no pixels', () => {
  const plan = planStoryboard(example({ vision: false }));
  assert.equal(plan.keyframes.length, 0);
  assert.equal(plan.motion.length, 0);
  assert.equal(plan.lines.length, 5);
  assert.equal(plan.estimate.keyframes + plan.estimate.motion, 0);
});

test('removed frames and motion stay out', () => {
  const plan = planStoryboard(example({ removed: { keyframes: [4200], motion: [3600] } }));
  assert.ok(!plan.keyframes.some(k => k.t === 4200 && !k.crop));
  assert.ok(!plan.motion.some(m => m.from === 3600));
});

test('the plan is deterministic', () => {
  assert.deepEqual(planStoryboard(example()), planStoryboard(example()));
});

test('event lines are deduplicated and capped at 40, errors first', () => {
  const events = [];
  for (let i = 0; i < 5; i += 1) events.push({ t: 1000 + i * 100, kind: 'console', level: 'error', text: 'same error' });
  for (let i = 0; i < 60; i += 1) events.push({ t: 2000 + i * 50, kind: 'console', level: 'warning', text: `warning ${i}` });
  events.push({ t: 9000, kind: 'exception', text: 'Boom' });
  const plan = planStoryboard(example({ events, segments: [] }));
  const lines = plan.lines.filter(l => l.type === 'event').map(l => l.text);
  assert.equal(lines.length, 40);
  assert.equal(lines[0], 'console error: same error ×5');
  assert.equal(lines[lines.length - 1], 'uncaught Boom');
  assert.equal(plan.eventsTruncated, 22);
});

function frozen(detail = 'standard') {
  const plan = planStoryboard(example({ detail }));
  let n = 0;
  const id = () => `a_${String(++n).padStart(24, '0')}`;
  return buildStoryboard(plan, {
    clipId: 'c_0123456789ab',
    source: { kind: 'preview', label: 'Preview', detail: 'localhost:5173/settings', width: 1280, height: 800 },
    durationMs: 11_600,
    detail,
    assets: { keyframes: plan.keyframes.map(id), motion: plan.motion.map(id) },
  });
}

test('storyboard: time order, validation and a stable canonical form', () => {
  const storyboard = frozen();
  const times = storyboard.items.map(i => (i.type === 'keyframe' || i.type === 'event' ? i.t : i.from));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.equal(storyboardAssetIds(storyboard).length, storyboard.items.filter(i => i.type === 'keyframe' || i.type === 'motion').length);
  assert.equal(canonicalStoryboardJson(storyboard), canonicalStoryboardJson(JSON.parse(JSON.stringify({ ...storyboard, extra: 1 }))));

  const broken = structuredClone(storyboard);
  broken.items.reverse();
  assert.equal(validateStoryboard(broken).ok, false);
  assert.equal(validateStoryboard({ ...storyboard, clipId: '../etc' }).ok, false);
  const badAsset = structuredClone(storyboard);
  badAsset.items.find(i => i.type === 'keyframe').asset = 'a_../../x';
  assert.equal(validateStoryboard(badAsset).ok, false);
});

test('render: interleaved parts, header, byte-identical across turns', () => {
  const storyboard = frozen();
  const loadAsset = id => `data:image/jpeg;base64,${Buffer.from(id).toString('base64')}`;
  const parts = renderFluidParts(storyboard, { vision: true, loadAsset });
  assert.equal(parts[0].type, 'text');
  assert.match(parts[0].text, /^Screen recording c_0123456789ab, the user showing you something\. Preview · localhost:5173\/settings, 0:12, 1280×800\. \d keyframes and 2 motion sheets; the screen moved for 2\.7 s in total\./);
  const images = parts.filter(p => p.type === 'image_url');
  assert.equal(images.length, storyboard.items.filter(i => i.type === 'keyframe' || i.type === 'motion').length);
  for (let i = 1; i < parts.length; i += 1) assert.ok(!(parts[i].type === 'text' && parts[i - 1].type === 'text'), 'text merges');
  const all = parts.filter(p => p.type === 'text').map(p => p.text).join('\n');
  assert.match(all, /0:04\.1 click button "Save changes" \[1\]/);
  assert.match(all, /motion 0:03\.6–0:05\.2, tiles 1–\d+ \(numbered in the corner\) at .*0:04\.2, 0:04\.3, 0:04\.5/);
  assert.deepEqual(formatTileTimes([4150, 4250, 4300]), ['0:04.15', '0:04.25', '0:04.30']);
  assert.match(all, /0:11\.6 end of recording c_0123456789ab\.$/);
  assert.deepEqual(renderFluidParts(storyboard, { vision: true, loadAsset }), parts);
});

test('render: text-only and missing assets', () => {
  const storyboard = frozen();
  const parts = renderFluidParts(storyboard, { vision: false, loadAsset: () => { throw new Error('must not load'); } });
  assert.equal(parts.length, 1);
  assert.match(parts[0].text, /cannot read images/);
  assert.match(parts[0].text, /The screen moved at 0:03\.6–0:05\.2, 0:07\.0–0:08\.1\./);
  const missing = renderFluidParts(storyboard, { vision: true, loadAsset: () => null });
  assert.equal(missing.length, 1);
  assert.match(missing[0].text, /image no longer available/);
  assert.match(fluidHeader(storyboard, { vision: true }), /fluid_rewatch/);
});

test('placeholder round-trips through its pattern', () => {
  const text = fluidPlaceholder({ label: 'Preview] · tab' }, 42_400);
  assert.equal(text, '[recording: Preview tab · 0:42]');
  assert.deepEqual(FLUID_PLACEHOLDER_PATTERN.exec(text).slice(1), ['Preview tab', '0:42']);
});

test('tokens agree with the context ring and the plan', () => {
  assert.equal(fluidImageTokens(1024, 640), 874);
  assert.equal(fluidImageTokens(10, 10), 85);
  assert.equal(fluidVideoEquivalentTokens(60_000, 1280, 800), 60 * 1365);
  const storyboard = frozen();
  const estimate = estimateStoryboardTokens(storyboard, { vision: true });
  const plan = planStoryboard(example());
  assert.equal(estimate.keyframes, plan.estimate.keyframes);
  assert.equal(estimate.motion, plan.estimate.motion);
  assert.equal(estimateStoryboardTokens(storyboard, { vision: false }).keyframes, 0);
});

test('recordings run up to 5, 10 and 15 minutes, and budgets grow with length to a ceiling', () => {
  assert.equal(FLUID_DETAILS.glance.maxDurationMs, 5 * 60_000);
  assert.equal(FLUID_DETAILS.standard.maxDurationMs, 10 * 60_000);
  assert.equal(FLUID_DETAILS.detailed.maxDurationMs, FLUID_MAX_DURATION_MS);
  assert.equal(FLUID_MAX_DURATION_MS, 15 * 60_000);
  // Two minutes or less: the base budget.
  const short = fluidBudget('standard', 90_000);
  assert.equal(short.keyframes, FLUID_DETAILS.standard.keyframes);
  assert.equal(short.motionFrames, FLUID_DETAILS.standard.motionFrames);
  // Ten minutes of Standard: 8 more minutes of growth.
  const ten = fluidBudget('standard', 10 * 60_000);
  assert.equal(ten.keyframes, 12);
  assert.equal(ten.crops, 4);
  assert.equal(ten.motionFrames, 96);
  assert.equal(ten.eventLines, 100);
  assert.equal(ten.motionSheets, 10);
  // Fifteen minutes of Detailed reaches its ceilings, inside the storyboard caps.
  const fifteen = fluidBudget('detailed', 15 * 60_000);
  assert.equal(fifteen.keyframes, 24);
  assert.equal(fifteen.crops, 8);
  assert.equal(fifteen.motionFrames, 240);
  assert.ok(fifteen.motionSheets <= 24);
  // Glance stays a glance: one sheet, a few more keyframes.
  const glance = fluidBudget('glance', 5 * 60_000);
  assert.equal(glance.keyframes, 4);
  assert.equal(glance.motionFrames, 12);
  assert.equal(fluidBudget('nonsense', 60_000).keyframes, FLUID_DETAILS.standard.keyframes);
});

test('many short movements share motion sheets instead of overflowing the storyboard', () => {
  // 80 separate one-second movements across ten minutes.
  const durationMs = 10 * 60_000;
  const motion = [];
  const lowres = [];
  for (let i = 0; i < 80; i += 1) {
    const from = 2000 + i * 7000;
    motion.push({ from, to: from + 1000 });
    for (let t = from; t <= from + 1000; t += 250) lowres.push({ t, w: 448, h: 280, change: 0.05, burst: true, sig: Array.from({ length: 40 }, (_, k) => (k * 7 + t / 50) % 256) });
  }
  const plan = planStoryboard({
    durationMs, width: 1280, height: 800, detail: 'standard',
    candidates: [{ t: 0, w: 1280, h: 800, reasons: ['start'], change: 0 }, { t: durationMs, w: 1280, h: 800, reasons: ['end'], change: 0.1 }],
    lowres, motion, segments: [], events: [],
  });
  const budget = fluidBudget('standard', durationMs);
  assert.ok(plan.motion.length <= budget.motionSheets, `${plan.motion.length} sheets`);
  assert.ok(plan.motion.every(sheet => sheet.frames.length <= 12));
  for (let i = 1; i < plan.motion.length; i += 1) assert.ok(plan.motion[i].from >= plan.motion[i - 1].to, 'sheets stay in time order');
});
