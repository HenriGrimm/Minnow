/**
 * Waiting with no sign of life (usability review item 6): nothing for 5s,
 * then a clock, then Stop and Switch model after 30s.
 */

import assert from 'node:assert/strict';
import { describe, test, mock } from 'node:test';
import { Window } from 'happy-dom';
import { attachStreamStatus, formatWaitClock, stallStatus } from '../../src/ui/stream-status.ts';

describe('stall status', () => {
  test('formats the clock', () => {
    assert.equal(formatWaitClock(12_400), '0:12');
    assert.equal(formatWaitClock(65_000), '1:05');
  });

  test('stays quiet, then shows a clock, then offers a way out', () => {
    assert.equal(stallStatus(4_000), null);
    assert.deepEqual(stallStatus(12_000), { label: 'Waiting for the model', clock: '0:12', actions: false });
    assert.deepEqual(stallStatus(34_000), { label: 'Still no response', clock: '0:34', actions: true });
  });

  test('the live row shows the clock and actions, and a tool resets it', () => {
    const window = new Window();
    globalThis.document = window.document;
    globalThis.HTMLElement = window.HTMLElement;
    globalThis.Node = window.Node;
    mock.timers.enable({ apis: ['setInterval', 'Date'] });
    try {
      const wrap = document.createElement('div');
      document.body.appendChild(wrap);
      const handle = attachStreamStatus(wrap);
      const status = wrap.querySelector('.stream-status')!;
      mock.timers.tick(6_000);
      assert.match(status.textContent ?? '', /Waiting for the model/);
      assert.match(status.textContent ?? '', /0:0[56]/);
      assert.equal(status.querySelector('.stream-status__actions'), null);
      mock.timers.tick(30_000);
      assert.match(status.textContent ?? '', /Still no response/);
      const actions = [...status.querySelectorAll('.stream-status__action')].map((b) => b.textContent);
      assert.deepEqual(actions, ['Stop', 'Switch model']);
      handle.setRuntimeDetail('Running execute_command');
      mock.timers.tick(1_000);
      assert.equal(status.querySelector('.stream-status__actions'), null);
      assert.doesNotMatch(status.textContent ?? '', /Still no response/);
      handle.dispose();
    } finally {
      mock.timers.reset();
      window.close();
    }
  });
});
