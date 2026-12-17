import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPaintThrottle } from '../../src/ui/paint-throttle.ts';

test('a burst of streaming frames paints at once, then at most once per interval', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let time = 1_000;
  const paints: number[] = [];
  const schedule = createPaintThrottle(200, () => paints.push(time), () => time);

  schedule();
  t.mock.timers.tick(0);
  assert.deepEqual(paints, [1_000], 'the first change after a quiet spell paints on the next task');

  // A frame every 40 ms for 400 ms: ten frames, three paints, each at the end of an interval.
  for (let i = 0; i < 10; i++) {
    time += 40;
    t.mock.timers.tick(40);
    schedule();
  }
  time += 200;
  t.mock.timers.tick(200);
  assert.deepEqual(paints, [1_000, 1_200, 1_400, 1_600]);

  // After a quiet spell longer than the interval, the next change paints at once again.
  time += 1_000;
  t.mock.timers.tick(1_000);
  schedule();
  t.mock.timers.tick(0);
  assert.equal(paints.length, 5);
  assert.equal(paints.at(-1), time);
});
