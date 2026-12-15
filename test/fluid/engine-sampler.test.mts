import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { diffLuma, lumaFromRgba, lumaSignature, scaleToLongEdge, type LumaThumb } from '../../src/fluid/engine/diff.ts';
import { SamplerPolicy } from '../../src/fluid/engine/sampler-policy.ts';

const W = 96;
const H = 60;

function thumb(fill = 40): LumaThumb {
  return { w: W, h: H, data: new Uint8Array(W * H).fill(fill) };
}

/** A copy with a bright rectangle painted in (pixel coordinates). */
function withRect(base: LumaThumb, x: number, y: number, w: number, h: number, value = 220): LumaThumb {
  const data = base.data.slice();
  for (let row = y; row < y + h; row += 1) for (let col = x; col < x + w; col += 1) data[row * W + col] = value;
  return { w: W, h: H, data };
}

describe('luma math', () => {
  it('weights RGB into luma', () => {
    const rgba = new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255]);
    const luma = lumaFromRgba(rgba, 3, 1);
    assert.deepEqual([...luma.data], [255, 0, 76]);
  });

  it('measures changed area and boxes the change on the 12×8 grid', () => {
    const before = thumb();
    const after = withRect(before, 48, 30, 24, 15);
    const diff = diffLuma(before, after);
    assert.equal(diff.area, (24 * 15) / (W * H));
    assert.deepEqual(diff.box, { x: 0.5, y: 0.5, w: 0.25, h: 0.25 });
  });

  it('does not box a caret-sized change but still counts its area', () => {
    const before = thumb();
    const after = withRect(before, 10, 10, 1, 2);
    const diff = diffLuma(before, after);
    assert.ok(diff.area > 0 && diff.area < 0.001);
    assert.equal(diff.box, undefined);
  });

  it('ignores luma drift under the threshold', () => {
    assert.equal(diffLuma(thumb(40), thumb(60)).area, 0);
    assert.equal(diffLuma(thumb(40), thumb(70)).area, 1);
  });

  it('signs a thumbnail with 40 cell means', () => {
    const sig = lumaSignature(withRect(thumb(0), 0, 0, 12, 12, 200));
    assert.equal(sig.length, 40);
    assert.equal(sig[0], 200);
    assert.equal(sig[1], 0);
  });

  it('scales to the long edge without upscaling, in even pixels', () => {
    assert.deepEqual(scaleToLongEdge(2560, 1600, 1280), { w: 1280, h: 800 });
    assert.deepEqual(scaleToLongEdge(801, 401, 1280), { w: 802, h: 402 });
    assert.deepEqual(scaleToLongEdge(1000, 3000, 448), { w: 150, h: 448 });
  });
});

describe('SamplerPolicy', () => {
  /** Feeds `frames(t)` every 100 ms from `from` to `to` and collects decisions. */
  function run(policy: SamplerPolicy, from: number, to: number, frame: (t: number) => LumaThumb) {
    const out: { t: number; decision: ReturnType<SamplerPolicy['sample']> }[] = [];
    for (let t = from; t < to; t += 100) out.push({ t, decision: policy.sample(t, frame(t)) });
    return out;
  }
  const candidatesOf = (decisions: ReturnType<typeof run>) =>
    decisions.filter(d => d.decision.candidate).map(d => ({ t: d.t, reasons: d.decision.candidate!.reasons }));

  it('keeps the first frame as start', () => {
    const [first] = run(new SamplerPolicy(), 0, 100, () => thumb());
    assert.deepEqual(first!.decision.candidate?.reasons, ['start']);
    assert.equal(first!.decision.lowres?.burst, false);
  });

  it('keeps a frame once the screen settles after a change, with the box of what changed', () => {
    const policy = new SamplerPolicy();
    const base = thumb();
    const changed = withRect(base, 0, 0, 48, 30);
    const decisions = run(policy, 0, 2000, t => (t < 1000 ? base : changed));
    const kept = candidatesOf(decisions);
    assert.deepEqual(kept.map(k => k.reasons), [['start'], ['settle']]);
    assert.ok(kept[1]!.t >= 1250 && kept[1]!.t <= 1300, `settles 250 ms after the change (${kept[1]!.t})`);
    const settle = decisions.find(d => d.decision.candidate?.reasons.includes('settle'))!.decision.candidate!;
    assert.deepEqual(settle.box, { x: 0, y: 0, w: 0.5, h: 0.5 });
  });

  it('keeps nothing when a change reverts before it settles (a flash)', () => {
    const policy = new SamplerPolicy();
    const base = thumb();
    const flash = withRect(base, 20, 20, 40, 20);
    const decisions = run(policy, 0, 3000, t => (t >= 1000 && t < 1300 ? flash : base));
    assert.deepEqual(candidatesOf(decisions).map(k => k.reasons), [['start']]);
    // …but the low-res track caught the flash at its onset.
    const bursts = decisions.filter(d => d.decision.lowres?.burst).map(d => d.t);
    assert.ok(bursts.includes(1000) || decisions.find(d => d.t === 1000)?.decision.lowres, 'the flash frame is in the low-res track');
  });

  it('takes a burst low-res frame at a change between clock ticks', () => {
    const policy = new SamplerPolicy({ lowresIntervalMs: 250 });
    const base = thumb();
    const changed = withRect(base, 0, 0, 96, 30);
    const decisions = run(policy, 0, 1000, t => (t >= 600 ? changed : base));
    const at600 = decisions.find(d => d.t === 600)!.decision;
    assert.ok(at600.lowres, 'a frame is taken at the onset');
    assert.ok(at600.area > 0.4);
  });

  it('keeps the frame after a click once quiet, and no later than the deadline', () => {
    const quiet = new SamplerPolicy();
    run(quiet, 0, 1000, () => thumb());
    quiet.click(1000);
    const afterQuiet = candidatesOf(run(quiet, 1000, 2000, () => thumb()));
    assert.equal(afterQuiet.length, 1);
    assert.deepEqual(afterQuiet[0]!.reasons, ['click']);
    assert.ok(afterQuiet[0]!.t >= 1150 && afterQuiet[0]!.t <= 1300, `${afterQuiet[0]!.t}`);

    const busy = new SamplerPolicy();
    run(busy, 0, 1000, () => thumb());
    busy.click(1000);
    // A spinner keeps the screen moving; the click frame is taken at 600 ms anyway.
    const spinning = run(busy, 1000, 2000, t => withRect(thumb(), (t / 100) % 50, 10, 30, 30));
    const click = candidatesOf(spinning).find(k => k.reasons.includes('click'));
    assert.ok(click && click.t <= 1600, JSON.stringify(click));
  });

  it('keeps one frame every 10 s on a static screen', () => {
    const decisions = run(new SamplerPolicy(), 0, 25_000, () => thumb());
    assert.deepEqual(candidatesOf(decisions).map(k => [k.t, k.reasons[0]]), [[0, 'start'], [10_000, 'interval'], [20_000, 'interval']]);
  });

  it('takes the low-res track every 250 ms', () => {
    const decisions = run(new SamplerPolicy({ lowresIntervalMs: 250 }), 0, 1000, () => thumb());
    assert.deepEqual(decisions.filter(d => d.decision.lowres).map(d => d.t), [0, 300, 600, 900]);
  });

  it('finishes with the last sampled frame as end, measured against the last kept one', () => {
    const policy = new SamplerPolicy();
    const base = thumb();
    run(policy, 0, 500, t => (t < 400 ? base : withRect(base, 0, 0, 96, 60)));
    const end = policy.finish();
    assert.equal(end?.t, 400);
    assert.deepEqual(end?.reasons, ['end']);
    assert.equal(end?.change, 1);
    assert.equal(new SamplerPolicy().finish(), null);
  });
});
