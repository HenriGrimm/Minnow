import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Window } from 'happy-dom';

const { attachStreamStatus, attachToolStartIndicator, liveProseActivityLabel, syncLiveProseActivity } = await import(
  '../../src/ui/stream-status.ts'
);

function setupDom() {
  const window = new Window();
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Node = window.Node;
  return window;
}

function makeStreamingRow() {
  const wrap = document.createElement('div');
  wrap.className = 'msg assistant msg--awaiting-prose';
  const label = document.createElement('div');
  label.className = 'msg-label';
  wrap.appendChild(label);
  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble msg-bubble--awaiting';
  const cursor = document.createElement('div');
  cursor.className = 'cursor cursor--prose';
  bubble.appendChild(cursor);
  wrap.appendChild(bubble);
  const streamStatus = attachStreamStatus(wrap);
  return { wrap, bubble, cursor, streamStatus };
}

describe('attachToolStartIndicator', { concurrency: false }, () => {
  test('show() hides caret and stream status, renders spinner label', () => {
    setupDom();
    const row = makeStreamingRow();
    const handle = attachToolStartIndicator(row);

    handle.show('read_file');
    row.streamStatus.setRuntimeDetail('128 tokens');

    assert.equal(row.cursor.style.display, 'none');
    const status = row.wrap.querySelector('.stream-status');
    assert.ok(status?.classList.contains('hidden'));

    const indicator = row.wrap.querySelector('.tool-start-indicator');
    assert.ok(indicator);
    assert.equal(indicator?.getAttribute('role'), 'status');
    assert.ok(indicator?.querySelector('.tool-call-spinner'));
    const label = indicator?.querySelector('.tool-start-indicator__label');
    assert.equal(label?.textContent, 'Calling Read file…');
    const detail = row.wrap.querySelector('.tool-start-indicator__detail');
    assert.equal(detail?.textContent?.trim(), '128 tokens');

    handle.dispose();
    row.streamStatus.dispose();
  });

  test('show() copies a token count already painted on stream-status', () => {
    setupDom();
    const row = makeStreamingRow();
    const handle = attachToolStartIndicator(row);

    row.streamStatus.setRuntimeDetail('64 tokens');
    handle.show('read_file');

    const detail = row.wrap.querySelector('.tool-start-indicator__detail');
    assert.equal(detail?.textContent?.trim(), '64 tokens');

    handle.dispose();
    row.streamStatus.dispose();
  });

  test('show() updates label when tool name changes', () => {
    setupDom();
    const row = makeStreamingRow();
    const handle = attachToolStartIndicator(row);

    handle.show('read_file');
    handle.show('list_dir');

    const label = row.wrap.querySelector('.tool-start-indicator__label');
    assert.equal(label?.textContent, 'Calling list dir…');
    assert.equal(row.wrap.querySelectorAll('.tool-start-indicator').length, 1);

    handle.dispose();
    row.streamStatus.dispose();
  });

  test('dispose() removes indicator node', () => {
    setupDom();
    const row = makeStreamingRow();
    const handle = attachToolStartIndicator(row);
    handle.show('read_file');
    handle.dispose();
    assert.equal(row.wrap.querySelector('.tool-start-indicator'), null);
    row.streamStatus.dispose();
  });
});

describe('live prose activity', { concurrency: false }, () => {
  test('names the step the model moved to after its prose', () => {
    assert.equal(liveProseActivityLabel({ phase: 'generating' }), null);
    assert.equal(liveProseActivityLabel({ phase: 'thinking' }), 'Thinking…');
    assert.equal(liveProseActivityLabel({ phase: 'tools', currentTool: 'save_file', toolProgress: { stage: 'preparing' } }),
      'Calling Save file…');
    assert.equal(liveProseActivityLabel({ phase: 'tools', currentTool: 'save_file' }), 'Calling Save file…');
    // A running tool has its own card; the caret just goes away.
    assert.equal(liveProseActivityLabel({ phase: 'tools', currentTool: 'save_file', toolProgress: { stage: 'running' } }), '');
  });

  test('thinking after prose replaces the lone caret, and writing brings it back', () => {
    setupDom();
    const row = makeStreamingRow();
    row.wrap.classList.remove('msg--awaiting-prose');
    row.streamStatus.setPhase('prose');

    syncLiveProseActivity(row, liveProseActivityLabel({ phase: 'thinking' }));
    assert.equal(row.cursor.style.display, 'none');
    const indicator = row.wrap.querySelector('.tool-start-indicator--prose');
    assert.ok(indicator);
    assert.equal(indicator.previousElementSibling, row.bubble);
    assert.equal(indicator.querySelector('.tool-start-indicator__label')?.textContent, 'Thinking…');

    syncLiveProseActivity(row, liveProseActivityLabel({ phase: 'tools', currentTool: 'read_file' }));
    assert.equal(row.wrap.querySelectorAll('.tool-start-indicator').length, 1);
    assert.equal(row.wrap.querySelector('.tool-start-indicator__label')?.textContent, 'Calling Read file…');

    syncLiveProseActivity(row, '');
    assert.equal(row.cursor.style.display, 'none');
    assert.ok(!row.wrap.querySelector('.tool-start-indicator'));

    syncLiveProseActivity(row, liveProseActivityLabel({ phase: 'generating' }));
    assert.equal(row.cursor.style.display, '');
    assert.ok(!row.wrap.querySelector('.tool-start-indicator'));
    row.streamStatus.dispose();
  });
});
