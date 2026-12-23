import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watchPowerDemand } from '../../server/runtime/power-demand.js';

test('reports what is running at once and then only when it changes, surviving a failed read', async () => {
  const reads = [{ chatRunning: false, stayAwake: false }, { chatRunning: true, stayAwake: false }, new Error('busy'),
    { chatRunning: true, stayAwake: false }, { chatRunning: false, stayAwake: true }];
  const seen = [];
  let stop;
  // The watcher never keeps the host alive on its own.
  const alive = setInterval(() => {}, 1000);
  await new Promise(resolve => {
    stop = watchPowerDemand(demand => seen.push(demand), { intervalMs: 1, read: async () => {
      const next = reads.shift();
      if (!next) { resolve(); return { chatRunning: false, stayAwake: true }; }
      if (next instanceof Error) throw next;
      return next;
    } });
  });
  stop();
  clearInterval(alive);
  assert.deepEqual(seen, [{ chatRunning: false, stayAwake: false }, { chatRunning: true, stayAwake: false }, { chatRunning: false, stayAwake: true }]);
});
