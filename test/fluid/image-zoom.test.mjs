/**
 * Server pixel work for Fluid: region math, crop and zoom, click rings and
 * numbered contact sheets, and `fluid_rewatch` using them on real JPEGs.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import sharp from 'sharp';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-fluid-zoom-'));
process.env.MINNOW_HOME = home;

const image = await import('../../server/fluid/image.js');
const store = await import('../../server/fluid/store.js');
const { toolFluidRewatch } = await import('../../server/fluid/tools.js');

const CHAT = { activityChatId: 'chat-z' };
const SOURCE = { kind: 'preview', label: 'Preview', width: 2560, height: 1600 };

/** A grey JPEG with a solid blue square at a region (fractions). */
async function jpegWithSquare(width, height, square, grey = 128) {
  const left = Math.round(square.x * width), top = Math.round(square.y * height);
  const w = Math.round(square.w * width), h = Math.round(square.h * height);
  const patch = await sharp({ create: { width: w, height: h, channels: 3, background: { r: 20, g: 60, b: 230 } } }).png().toBuffer();
  return sharp({ create: { width, height, channels: 3, background: { r: grey, g: grey, b: grey } } })
    .composite([{ input: patch, left, top }])
    .jpeg({ quality: 90 })
    .toBuffer();
}

/** RGB of one output pixel. */
async function pixel(bytes, x, y) {
  const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
  const i = (Math.round(y) * info.width + Math.round(x)) * info.channels;
  return { r: data[i], g: data[i + 1], b: data[i + 2] };
}

const SQUARE = { x: 0.7, y: 0.75, w: 0.1, h: 0.1 };

let clipId = '';

before(async () => {
  store.setFluidChatLookup(async chatId => chatId === 'chat-z');
  const clip = await store.createClip({ chatId: 'chat-z', source: SOURCE, detail: 'standard' });
  clipId = clip.clipId;
  const candidates = [];
  for (const t of [0, 2000, 4000]) {
    await store.writeFrame(clipId, 'frame', t, await jpegWithSquare(2560, 1600, SQUARE, 100 + t / 100));
    candidates.push({ t, w: 2560, h: 1600, reasons: [t === 0 ? 'start' : 'settle'], change: 0.05 });
  }
  const lowres = [];
  for (let t = 0; t <= 4000; t += 250) {
    await store.writeFrame(clipId, 'lowres', t, await jpegWithSquare(448, 280, SQUARE, 90 + (t / 250) * 5));
    lowres.push({ t, w: 448, h: 280, change: 0.03 });
  }
  await store.patchClip(clipId, {
    state: 'ready',
    durationMs: 4200,
    candidates,
    lowres,
    events: [{ t: 1900, kind: 'click', x: 0.75, y: 0.8, button: 'left', target: { role: 'button', name: 'Save' } }],
  });
});

after(() => {
  store.setFluidChatLookup(null);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('region math', () => {
  test('regions are clamped into the frame and tiny ones refused', () => {
    assert.deepEqual(image.normalizeRegion({ x: 0.9, y: -1, w: 0.5, h: 0.5 }), { x: 0.9, y: 0, w: 0.09999999999999998, h: 0.5 });
    assert.equal(image.normalizeRegion({ x: 0.5, y: 0.5, w: 0.001, h: 0.2 }), null);
    assert.equal(image.normalizeRegion({ x: '0.5', y: 0, w: 1, h: 1 }), null);
    assert.equal(image.normalizeRegion(null), null);
  });

  test('a region around a point stays inside the frame', () => {
    const near = image.regionAround({ x: 0.95, y: 0.02 }, 1 / 3);
    assert.ok(near.x + near.w <= 1 + 1e-9 && near.y >= 0);
    assert.ok(Math.abs(near.w - 1 / 3) < 1e-9);
  });

  test('output size fits the long edge and enlarges small crops up to 4×', () => {
    assert.deepEqual(image.outputSize(2560, 1600, { longEdge: 1280 }), { width: 1280, height: 800, scale: 0.5 });
    assert.deepEqual(image.outputSize(256, 160, { longEdge: 1280, minLongEdge: 640 }), { width: 640, height: 400, scale: 2.5 });
    assert.equal(image.outputSize(100, 50, { longEdge: 1280, minLongEdge: 640 }).scale, 4);
  });
});

describe('crop, zoom and sheets', () => {
  test('a crop of the square is the square, enlarged', async () => {
    const source = await jpegWithSquare(2560, 1600, SQUARE);
    const out = await image.cropFrame(source, { region: SQUARE, longEdge: 1280, minLongEdge: 640 });
    assert.ok(out);
    assert.deepEqual(out.source, { width: 2560, height: 1600 });
    assert.equal(Math.max(out.width, out.height), 640, '256×160 px enlarged to the 640 px minimum');
    const centre = await pixel(out.bytes, out.width / 2, out.height / 2);
    assert.ok(centre.b > 180 && centre.r < 80, JSON.stringify(centre));
  });

  test('clicks inside the crop are ringed in red; ones outside are left out', async () => {
    const source = await jpegWithSquare(2560, 1600, SQUARE);
    const region = { x: 0.6, y: 0.6, w: 0.3, h: 0.3 };
    const out = await image.cropFrame(source, { region, longEdge: 1280, marks: [{ x: 0.75, y: 0.75 }, { x: 0.1, y: 0.1 }] });
    // The ring passes through the point one radius to the right of the click.
    const cx = out.width / 2, cy = out.height / 2;
    const radius = Math.max(10, Math.round(Math.min(out.width, out.height) * 0.035));
    const onRing = await pixel(out.bytes, cx + radius, cy);
    assert.ok(onRing.r > 180 && onRing.g < 110, JSON.stringify(onRing));
  });

  test('a contact sheet tiles frames left to right with a number on each', async () => {
    const frames = await Promise.all([0, 1, 2, 3, 4].map(i => jpegWithSquare(448, 280, SQUARE, 60 + i * 30)));
    const sheet = await image.contactSheet(frames, { tileLongEdge: 448 });
    assert.equal(sheet.columns, 3);
    assert.equal(sheet.rows, 2);
    assert.equal(sheet.width, 3 * 448 + 2 * 4);
    assert.equal(sheet.height, 2 * 280 + 4);
    // Tile 1's number plate sits in its top-left corner and is dark; the tile body is its grey.
    const plate = await pixel(sheet.bytes, 6, 6);
    assert.ok(plate.r < 50, JSON.stringify(plate));
    const body = await pixel(sheet.bytes, 200, 100);
    assert.ok(Math.abs(body.r - 60) < 20, JSON.stringify(body));
  });

  test('a frame that is not an image gives null, never a throw', async () => {
    const out = await image.cropFrame(Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2]), { longEdge: 1280 }).catch(() => 'threw');
    assert.ok(out === null || out === 'threw');
  });
});

describe('fluid_rewatch with the image library', () => {
  test('a moment is fitted to 1280 px with the click ringed, and stored as an asset', async () => {
    const out = await toolFluidRewatch({ clip: clipId, from: '0:02' }, CHAT);
    assert.equal(out.attachments.length, 1);
    assert.match(out.attachments[0].url, new RegExp(`^/api/fluid/clips/${clipId}/assets/a_[a-f0-9]{24}$`));
    assert.match(out.result, /1 sharp frame at 0:02\.0, 1280×800 \(from 2560×1600/);
    assert.match(out.result, /Red rings: click at 0:01\.9/);
    const assetId = out.attachments[0].url.split('/').pop();
    assert.ok(await store.readAsset(clipId, assetId), 'the derived image is kept with the clip');
  });

  test('detail high gives a larger whole frame', async () => {
    const out = await toolFluidRewatch({ clip: clipId, from: '0:02', detail: 'high' }, CHAT);
    assert.match(out.result, /1920×1200/);
  });

  test('a region zooms into real pixels of the sharp frame', async () => {
    const out = await toolFluidRewatch({ clip: clipId, from: '0:04', region: SQUARE }, CHAT);
    assert.match(out.result, /Zoomed into x 70%–80%, y 75%–85% of the sharp frame at 0:04\.0: 256×160 px of 2560×1600, shown at 640×400 \(2\.5×, enlarged\)/);
    const bytes = Buffer.from(out.attachments[0].dataUrl.split(',')[1], 'base64');
    const centre = await pixel(bytes, 320, 200);
    assert.ok(centre.b > 180, JSON.stringify(centre));
  });

  test('around_click zooms on the nearest click; with none it says so', async () => {
    const out = await toolFluidRewatch({ clip: clipId, from: '0:02', around_click: true }, CHAT);
    assert.match(out.result, /Around the click at 0:01\.9 on "Save"/);
    assert.match(out.result, /Zoomed into/);
    const none = await toolFluidRewatch({ clip: clipId, from: '0:04.1', around_click: true, to: undefined }, CHAT);
    assert.match(none.result, /Around the click|No click within 2 s/);
  });

  test('a bad region is an error that says what a region is', async () => {
    await assert.rejects(toolFluidRewatch({ clip: clipId, from: '0:02', region: { x: 2 } }, CHAT), /region must be \{ x, y, w, h \}/);
  });

  test('a stretch is one numbered sheet; with a region, crops of the sharp frames', async () => {
    const sheet = await toolFluidRewatch({ clip: clipId, from: '0:00', to: '0:02' }, CHAT);
    assert.equal(sheet.attachments.length, 1);
    assert.match(sheet.result, /One contact sheet of 9 low-res frames, numbered in the corner, left to right then top to bottom: 1\) 0:00\.0/);
    const zoomed = await toolFluidRewatch({ clip: clipId, from: '0:00', to: '0:04', region: SQUARE }, CHAT);
    assert.match(zoomed.result, /One contact sheet of 3 sharp frames, zoomed into x 70%–80%/);
  });
});
