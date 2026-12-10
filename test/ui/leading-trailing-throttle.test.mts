import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { createLeadingTrailingThrottle } from '../../src/ui/leading-trailing-throttle.ts';

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 }));
afterEach(() => mock.timers.reset());

test('a burst of appends runs once at once and once more after the interval', () => {
  let runs = 0;
  const throttle = createLeadingTrailingThrottle({ intervalMs: 1000, run: () => { runs++; } });
  throttle.request();
  assert.equal(runs, 1);
  for (let i = 0; i < 50; i++) {
    mock.timers.tick(10);
    throttle.request();
  }
  assert.equal(runs, 1);
  mock.timers.tick(1000);
  assert.equal(runs, 2);
  mock.timers.tick(5000);
  assert.equal(runs, 2);
});

test('a hold defers the trailing run instead of dropping it', () => {
  let runs = 0;
  let typingUntil = Date.now() + 2500;
  const throttle = createLeadingTrailingThrottle({
    intervalMs: 1000,
    holdMs: () => typingUntil - Date.now(),
    run: () => { runs++; },
  });
  throttle.request();
  assert.equal(runs, 0);
  mock.timers.tick(2000);
  // Typing resumed before the quiet window ended.
  typingUntil = Date.now() + 1500;
  mock.timers.tick(600);
  assert.equal(runs, 0);
  mock.timers.tick(1000);
  assert.equal(runs, 1);
});

test('cancel drops a pending trailing run', () => {
  let runs = 0;
  const throttle = createLeadingTrailingThrottle({ intervalMs: 1000, run: () => { runs++; } });
  throttle.request();
  throttle.request();
  throttle.cancel();
  mock.timers.tick(2000);
  assert.equal(runs, 1);
  throttle.request();
  assert.equal(runs, 2);
});
