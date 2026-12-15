/**
 * Step rows name the thing an id points at (a command, a page), learned from
 * earlier rows in the same transcript, instead of printing the raw id.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';

const { renderToolCall, renderToolResult } = await import('../../src/ui/tool-messages.ts');

const RUN = '3f2a9b1c-7d4e-4f6a-9b2c-1e5d8a7f6c3b';
const TAB = '9c1e4b2a-1111-4222-8333-944455556666';

function setupDom() {
  const window = new Window();
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Node = window.Node;
  document.body.innerHTML = '<main id="chatArea"></main>';
  return window;
}

function targetText(wrap) {
  return wrap.querySelector('.tool-call-target')?.textContent ?? '';
}

describe('tool step handle labels', () => {
  /** @type {import('happy-dom').Window | undefined} */
  let window;
  afterEach(() => { window?.close(); window = undefined; });

  test('stopping a background command names the command, not its run id', () => {
    window = setupDom();
    const start = renderToolCall('start_background_command', { command: 'npm run dev' });
    renderToolResult(start, JSON.stringify({ ok: true, background: true, runId: RUN, pid: 1, startedAt: 1, output: '' }), undefined, { command: 'npm run dev' });
    const stop = renderToolCall('stop_background_command', { run_id: RUN });
    renderToolResult(stop, 'Stopped', undefined, { run_id: RUN });
    assert.equal(targetText(stop), 'npm run dev');
    assert.equal(stop.querySelector('.tool-call-action')?.textContent, 'Stop');
    assert.equal(stop.querySelector('.tool-call-summary')?.getAttribute('aria-label')?.includes(RUN), false);
  });

  test('a screenshot names the page its tab was sent to', () => {
    window = setupDom();
    const nav = renderToolCall('browser_navigate', { surface: 'agent', tab_id: TAB, url: 'http://localhost:5173/settings?tab=2' });
    renderToolResult(nav, 'Navigated', undefined, { surface: 'agent', tab_id: TAB, url: 'http://localhost:5173/settings?tab=2' });
    const shot = renderToolCall('browser_screenshot', { surface: 'agent', tab_id: TAB });
    renderToolResult(shot, 'Captured', undefined, { surface: 'agent', tab_id: TAB });
    assert.equal(targetText(shot), 'localhost:5173/settings');
  });

  test('an unknown id leaves the label in plain words', () => {
    window = setupDom();
    const stop = renderToolCall('stop_background_command', { run_id: 'ffffffff-7d4e-4f6a-9b2c-1e5d8a7f6c3b' });
    renderToolResult(stop, 'Stopped', undefined, { run_id: 'ffffffff-7d4e-4f6a-9b2c-1e5d8a7f6c3b' });
    assert.equal(stop.querySelector('.tool-call-action')?.textContent, 'Stop command');
    assert.equal(targetText(stop), '');
  });

  test('the id map stays bounded, dropping the oldest names first', async () => {
    const labels = await import('../../src/ui/tool-handle-labels.ts');
    labels.resetToolHandleLabelsForTests();
    for (let i = 0; i < 650; i++) labels.rememberToolHandle('run', `run-${i}`, `cmd ${i}`);
    assert.equal(labels.toolHandleLabelCountForTests(), 500);
    assert.equal(labels.resolveToolHandle('run', 'run-0'), undefined);
    assert.equal(labels.resolveToolHandle('run', 'run-649'), 'cmd 649');
  });
});
