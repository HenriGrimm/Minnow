import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';

const { compactAppendedWork, indexWorkRanges } = await import('../../src/ui/history-work-range.ts');
const { getTranscriptScroller } = await import('../../src/ui/transcript-scroll.ts');

let win;
afterEach(() => teardownHappyDomAsync(win));

test('steps on screen are not folded into estimated pages until the reader leaves them', () => {
  win = new Window();
  installHappyDomGlobals(win);
  const history = [{ role: 'user', content: 'Inspect' }];
  for (let i = 0; i < 24; i++) {
    history.push(
      { role: 'assistant', content: 'Step', tool_calls: [{ id: `t${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: `t${i}`, content: 'ok' },
    );
  }
  const ranges = indexWorkRanges({ history }, new Set());
  const mount = document.body.appendChild(document.createElement('main'));
  mount.dataset.historyStart = '0';
  mount.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400 });
  history.forEach((message, index) => {
    if (message.role !== 'assistant') return;
    const row = mount.appendChild(document.createElement('div'));
    row.dataset.historyIndex = String(index);
    row.getBoundingClientRect = () => ({ top: index * 20 - 200, bottom: index * 20 - 170, height: 30 });
  });
  const fold = () => compactAppendedWork(mount, ranges, () => {}, mount);
  const scroller = getTranscriptScroller(mount);
  mount.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -40 }));
  fold();
  assert.equal(mount.querySelectorAll(':scope > .history-work-range').length, 0);
  assert.equal(mount.children.length, 24);
  scroller.pin();
  fold();
  assert.equal(mount.querySelectorAll(':scope > .history-work-range').length, 1);
  assert.equal(mount.children.length, 1);
});
