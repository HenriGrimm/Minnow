import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectFileGesture } from '../../electron/project-file-gesture.ts';

test('preload binds both ends to a live trusted drag, matching row, and single drop', async t => {
  const listeners = {};
  const host = { addEventListener: (type, listener) => { listeners[type] = listener; } };
  class Row {
    dataset = { chatId: 'selected' };
    closest() { return this; }
  }
  globalThis.Element = Row;
  t.after(() => { delete globalThis.Element; });
  const posted = [];
  const bridge = projectFileGesture(host, file => file.path, request => {
    posted.push(request);
    return Promise.resolve({});
  });
  const event = () => {
    let nonce;
    return { target: new Row(), isTrusted: true, eventPhase: 2,
      dataTransfer: { files: [], getData: () => nonce, setData: (_, value) => { nonce = value; } } };
  };
  const finish = (id = 'selected') => bridge.finishProjectDrag('beta', id);
  const start = e => { listeners.dragstart(e); bridge.beginProjectDrag(['file.txt'], 'alpha'); };
  const drag = event();
  start({ ...drag, isTrusted: false });
  listeners.drop(drag);
  assert.ok((await finish()).error);
  start(drag);
  listeners.drop({ ...drag, isTrusted: false });
  assert.ok((await finish()).error);
  start(drag);
  listeners.drop({ ...drag, eventPhase: 0 });
  assert.ok((await finish()).error);
  start(drag);
  listeners.drop(event());
  assert.ok((await finish()).error);
  start(drag);
  listeners.drop(drag);
  assert.ok((await finish('other')).error);
  start(drag);
  listeners.dragend();
  listeners.drop(drag);
  assert.ok((await finish()).error);
  assert.equal(posted.length, 0);
  start(drag);
  listeners.drop(drag);
  await finish();
  assert.ok((await finish()).error);
  assert.deepEqual(posted, [{ paths: ['file.txt'], root: 'alpha', destination: 'beta', chatId: 'selected' }]);
  start(drag);
  const native = event();
  native.dataTransfer.files.push({ path: 'alpha/file.txt' });
  listeners.drop(native);
  await finish();
  assert.deepEqual(posted[1].nativePaths, ['alpha/file.txt']);
});
