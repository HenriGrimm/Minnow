import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { layoutContactSheet } from '../../src/lib/fluid-storyboard.mjs';
import { alignCrop } from '../../src/fluid/engine/capture.ts';
import { keyframeKey, letterbox, motionKey, tileRect } from '../../src/fluid/engine/render.ts';

describe('contact sheet placement', () => {
  it('places tiles row by row with the layout gap, and every tile inside the sheet', () => {
    for (const count of [1, 2, 3, 4, 5, 6, 7, 9, 12]) {
      const layout = layoutContactSheet(count, { width: 1280, height: 800 });
      const gap = (layout as typeof layout & { gap?: number }).gap ?? 0;
      for (let i = 0; i < count; i += 1) {
        const tile = tileRect(layout, i);
        assert.equal(tile.x, (i % layout.cols) * (layout.tileW + gap));
        assert.equal(tile.y, Math.floor(i / layout.cols) * (layout.tileH + gap));
        assert.ok(tile.x + tile.w <= layout.width, `tile ${i} of ${count} fits across`);
        assert.ok(tile.y + tile.h <= layout.height, `tile ${i} of ${count} fits down`);
      }
    }
  });

  it('letterboxes a frame inside its tile, centred', () => {
    assert.deepEqual(letterbox(448, 280, { x: 0, y: 0, w: 256, h: 160 }), { x: 0, y: 0, w: 256, h: 160 });
    assert.deepEqual(letterbox(280, 448, { x: 10, y: 20, w: 256, h: 160 }), { x: 88, y: 20, w: 100, h: 160 });
    assert.deepEqual(letterbox(448, 100, { x: 0, y: 0, w: 256, h: 160 }), { x: 0, y: 51, w: 256, h: 57 });
  });
});

describe('render cache keys', () => {
  it('differ when what is drawn differs, and match when it does not', () => {
    const keyframe = { t: 4200, reasons: ['click'], score: 3, w: 1024, h: 640, marks: { pointer: { x: 0.5, y: 0.5 } } };
    assert.equal(keyframeKey(keyframe), keyframeKey({ ...keyframe, reasons: ['click', 'speech'], score: 5 }));
    assert.notEqual(keyframeKey(keyframe), keyframeKey({ ...keyframe, w: 768, h: 480 }));
    assert.notEqual(keyframeKey(keyframe), keyframeKey({ ...keyframe, crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }));
    assert.notEqual(keyframeKey(keyframe), keyframeKey({ ...keyframe, marks: {} }));
    const sheet = layoutContactSheet(3, { width: 1280, height: 800 });
    const motion = { from: 0, to: 1000, frames: [0, 250, 500], sheet };
    assert.equal(motionKey(motion), motionKey({ ...motion, to: 1200 }));
    assert.notEqual(motionKey(motion), motionKey({ ...motion, frames: [0, 250, 750] }));
  });
});

describe('region crop alignment', () => {
  it('keeps the crop on even pixels inside the frame', () => {
    assert.deepEqual(alignCrop({ x: 101, y: 51, width: 301, height: 199 }, 1920, 1080), { x: 100, y: 50, width: 300, height: 198 });
    assert.deepEqual(alignCrop({ x: 1900, y: 1000, width: 400, height: 400 }, 1920, 1080), { x: 1900, y: 1000, width: 20, height: 80 });
  });

  it('scales a crop given in source pixels onto a smaller captured frame', () => {
    assert.deepEqual(alignCrop({ x: 200, y: 100, width: 800, height: 400 }, 1920, 1080, 0.5, 0.5), { x: 100, y: 50, width: 400, height: 200 });
  });
});
