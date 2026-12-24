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

  test('prompt processing keeps its label beside the clock', () => {
    assert.equal(stallStatus(4_000, 'prompt_processing'), null);
    assert.deepEqual(stallStatus(15_000, 'prompt_processing'), { label: 'Processing prompt…', clock: '0:15', actions: false });
    assert.deepEqual(stallStatus(34_000, 'prompt_processing'), { label: 'Still no response', clock: '0:34', actions: true });
  });

  test('a local model that is still reading is never called unresponsive', () => {
    assert.deepEqual(stallStatus(94_000, 'prompt_processing', true), { label: 'Processing prompt…', clock: '1:34', actions: true });
    assert.equal(stallStatus(94_000, 'generating', true)?.label, 'Still no response');
  });

  test('a silent prefill shows Processing prompt with a clock, then a way out', () => {
    const window = new Window();
    globalThis.document = window.document;
    globalThis.HTMLElement = window.HTMLElement;
    globalThis.Node = window.Node;
    mock.timers.enable({ apis: ['setInterval', 'Date'] });
    try {
      const wrap = document.createElement('div');
      document.body.appendChild(wrap);
      const handle = attachStreamStatus(wrap);
      handle.setPhase('prompt_processing');
      const status = wrap.querySelector('.stream-status')!;
      mock.timers.tick(6_000);
      assert.match(status.textContent ?? '', /Processing prompt…/);
      assert.doesNotMatch(status.textContent ?? '', /Waiting for the model/);
      assert.match(status.textContent ?? '', /0:0[56]/);
      mock.timers.tick(30_000);
      assert.match(status.textContent ?? '', /Still no response/);
      assert.ok(status.querySelector('.stream-status__actions'));
      handle.dispose();
    } finally {
      mock.timers.reset();
      window.close();
    }
  });

  test('repeated live frames for the same phase keep the clock visible (MIN-1305)', () => {
    const window = new Window();
    globalThis.document = window.document;
    globalThis.HTMLElement = window.HTMLElement;
    globalThis.Node = window.Node;
    mock.timers.enable({ apis: ['setInterval', 'Date'] });
    try {
      const wrap = document.createElement('div');
      document.body.appendChild(wrap);
      const handle = attachStreamStatus(wrap);
      handle.setPhase('prompt_processing');
      const elapsed = wrap.querySelector<HTMLElement>('.stream-status__elapsed')!;
      mock.timers.tick(6_000);
      assert.equal(elapsed.hidden, false);
      // Shared/managed bridges re-sync the phase on every frame, between clock ticks.
      for (let i = 0; i < 5; i++) {
        handle.setPhase('prompt_processing');
        handle.setRuntimeDetail(null);
        assert.equal(elapsed.hidden, false, `clock hidden after frame ${i}`);
        mock.timers.tick(200);
      }
      // A real phase change still clears the clock.
      handle.setPhase('thinking');
      assert.equal(elapsed.hidden, true);
      handle.dispose();
    } finally {
      mock.timers.reset();
      window.close();
    }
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
