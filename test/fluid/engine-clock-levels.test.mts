import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ClipClock, EpochMap } from '../../src/fluid/engine/clock.ts';
import { LevelTracker, splitTextAcrossBursts } from '../../src/fluid/engine/levels.ts';
import { mergePips } from '../../src/fluid/engine/pips.ts';

describe('ClipClock', () => {
  it('leaves paused stretches out of clip time', () => {
    const clock = new ClipClock();
    clock.start(1000);
    assert.equal(clock.toClip(1500), 500);
    assert.equal(clock.pause(2000), true);
    assert.equal(clock.toClip(2500), null, 'a moment inside the pause is dropped');
    assert.equal(clock.elapsed(2500), 1000, 'elapsed holds still while paused');
    assert.equal(clock.resume(4000), true);
    assert.equal(clock.toClip(4500), 1500);
    assert.equal(clock.elapsed(5000), 2000);
  });

  it('drops moments before the start and maps late ones to the end within the slack', () => {
    const clock = new ClipClock();
    clock.start(100);
    assert.equal(clock.toClip(50), null);
    clock.stop(1100);
    assert.equal(clock.elapsed(5000), 1000);
    assert.equal(clock.toClip(1300, 500), 1000);
    assert.equal(clock.toClip(1700, 500), null);
  });

  it('closes an open pause when stopped', () => {
    const clock = new ClipClock();
    clock.start(0);
    clock.pause(1000);
    clock.stop(3000);
    assert.equal(clock.elapsed(3000), 1000);
    assert.equal(clock.paused, false);
  });

  it('ignores a second pause and a resume without a pause', () => {
    const clock = new ClipClock();
    clock.start(0);
    assert.equal(clock.resume(10), false);
    assert.equal(clock.pause(100), true);
    assert.equal(clock.pause(200), false);
    clock.resume(300);
    assert.equal(clock.elapsed(400), 200);
  });
});

describe('EpochMap', () => {
  it('maps epoch stamps onto the window clock with the offset measured at start', () => {
    // The window clock runs 5 s behind the epoch (drift after sleep).
    const epoch = new EpochMap(1_700_000_010_000, 1_700_000_005_000);
    const clock = new ClipClock();
    clock.start(1_700_000_005_000);
    clock.pause(1_700_000_006_000);
    clock.resume(1_700_000_007_000);
    // An Electron click stamped 2.5 s after the start in epoch time: 2.5 s minus the 1 s pause.
    assert.equal(clock.toClip(epoch.toWall(1_700_000_012_500)), 1500);
    // A late batch: an older click still maps to its own time.
    assert.equal(clock.toClip(epoch.toWall(1_700_000_010_400)), 400);
    assert.equal(clock.toClip(epoch.toWall(1_700_000_011_500)), null, 'inside the pause');
  });
});

describe('LevelTracker', () => {
  const feed = (tracker: LevelTracker, from: number, to: number, level: number) => {
    for (let t = from; t < to; t += 33) tracker.push(t, level);
  };

  it('keeps the peak level per 100 ms bucket', () => {
    const tracker = new LevelTracker();
    tracker.push(10, 0.2);
    tracker.push(60, 0.5);
    tracker.push(150, 0.1);
    assert.deepEqual(tracker.levels, [0.5, 0.1]);
  });

  it('opens a burst after sustained speech and closes it after the hangover', () => {
    const tracker = new LevelTracker();
    feed(tracker, 0, 500, 0);
    feed(tracker, 500, 1500, 0.5);
    feed(tracker, 1500, 2500, 0);
    const bursts = tracker.finish();
    assert.equal(bursts.length, 1);
    assert.ok(Math.abs(bursts[0]!.from - 500) <= 33, `starts at the first loud reading (${bursts[0]!.from})`);
    assert.ok(bursts[0]!.to >= 1450 && bursts[0]!.to < 1500, `ends at the last loud reading (${bursts[0]!.to})`);
  });

  it('ignores a click of noise shorter than the opening time', () => {
    const tracker = new LevelTracker();
    tracker.push(0, 0.9);
    tracker.push(33, 0.9);
    tracker.push(66, 0);
    feed(tracker, 99, 1000, 0);
    assert.deepEqual(tracker.finish(), []);
  });

  it('keeps a breath inside one burst and separate sentences apart', () => {
    const tracker = new LevelTracker();
    feed(tracker, 0, 1000, 0.5);
    feed(tracker, 1000, 1300, 0);
    feed(tracker, 1300, 2000, 0.5);
    feed(tracker, 2000, 4000, 0);
    feed(tracker, 4000, 5000, 0.5);
    const bursts = tracker.finish();
    assert.equal(bursts.length, 2, JSON.stringify(bursts));
    assert.ok(bursts[0]!.to > 1900);
    assert.ok(bursts[1]!.from >= 4000);
  });

  it('closes an open burst on finish', () => {
    const tracker = new LevelTracker();
    feed(tracker, 0, 800, 0.5);
    assert.equal(tracker.speaking, true);
    assert.equal(tracker.snapshotBursts().length, 1);
    assert.equal(tracker.finish().length, 1);
  });
});

describe('splitTextAcrossBursts', () => {
  it('splits words in proportion to burst length', () => {
    const segments = splitTextAcrossBursts('one two three four five six', [
      { from: 0, to: 1000 },
      { from: 3000, to: 5000 },
    ], 6000);
    assert.deepEqual(segments, [
      { from: 0, to: 1000, text: 'one two' },
      { from: 3000, to: 5000, text: 'three four five six' },
    ]);
  });

  it('sizes a burst-less transcript by its word count, ending at the clip end', () => {
    const [segment] = splitTextAcrossBursts('a b c d e f g h i j k l m', [], 10_000);
    assert.equal(segment!.to, 10_000);
    assert.equal(segment!.from, 5000);
  });

  it('returns nothing for empty text', () => {
    assert.deepEqual(splitTextAcrossBursts('   ', [{ from: 0, to: 1 }], 100), []);
  });
});

describe('mergePips', () => {
  it('merges moments within 700 ms and keeps every reason once', () => {
    assert.deepEqual(mergePips([
      { t: 4200, reasons: ['speech'] },
      { t: 0, reasons: ['start'] },
      { t: 4100, reasons: ['click'] },
      { t: 4600, reasons: ['change', 'click'] },
      { t: 7000, reasons: ['change'] },
    ]), [
      { t: 0, reasons: ['start'] },
      { t: 4100, reasons: ['click', 'speech', 'change'] },
      { t: 7000, reasons: ['change'] },
    ]);
  });
});
