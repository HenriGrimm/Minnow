import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkspaceDeck } from '../../electron/workspace-deck.ts';
import { parseWindowSet } from '../../electron/window-state-schema.ts';

test('order survives selection, closing picks a neighbor and duplicate roots are rejected', () => {
  const deck = new WorkspaceDeck(path => path.toLowerCase());
  const a = { path: 'A' }, b = { path: 'B' }, c = { path: 'C' };
  deck.add(a); deck.add(b); deck.add(c);
  deck.active = b;
  assert.throws(() => deck.add({path:'a'}), /already open/);
  deck.move(c,a);
  assert.deepEqual(deck.snapshot(), { paths:['C','A','B'], active:'B', restore:true });
  deck.remove(a);
  assert.equal(deck.active,b);
  deck.remove(b);
  assert.equal(deck.active,c);
  deck.remove(c);
  assert.equal(deck.active,undefined);
  deck.add(a);
  assert.deepEqual(deck.snapshot().paths,['A']);
});

test('the latest selection wins even when the earlier open resolves last', async () => {
  const deck = new WorkspaceDeck(path => path);
  const a = { path: 'A' }, b = { path: 'B' };
  deck.add(a);
  const current = deck.requestSelection();
  const loading = Promise.resolve().then(() => {
    deck.add(b);
    if (current()) deck.active = b;
  });
  const later = deck.requestSelection();
  await loading;
  assert.equal(later(), true);
  assert.deepEqual(deck.snapshot().paths, ['A', 'B']);
  assert.equal(deck.active, a);
});

test('double close waits for one decision and cancellation permits a new attempt', async () => {
  const deck = new WorkspaceDeck(path => path);
  const view = { path: 'A' };
  deck.add(view);
  let calls = 0;
  const close = async () => ++calls > 1;
  const first = deck.closeOnce(view, close);
  const second = deck.closeOnce(view, close);
  assert.equal(deck.isClosing(view), true);
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(calls, 1);
  assert.equal(deck.isClosing(view), false);
  assert.equal(await deck.closeOnce(view, close), true);
});

test('window state keeps workspace order and drops malformed path entries', () => {
  const { windows } = parseWindowSet({ version:2, windows:[{workspacePath:'B',workspacePaths:['A',null,'B',0,'']}] });
  assert.deepEqual(windows[0].workspacePaths,['A','B']);
});
