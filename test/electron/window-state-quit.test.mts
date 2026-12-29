/** The saved window set has to survive a quit, however abruptly the app ends. */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-window-state-'));
mock.module('electron', { namedExports: { app: { getPath: () => userData } } });
// Run from source, electron/ is one level nearer to server/ than electron/dist/ is.
mock.module('../../electron/server-import.ts', { namedExports: { importServerModule: (name: string) => import(`../../server/${name}`) } });
const { markWindowBackgrounded, resetTrackedWindowStateForTests, saveWindowSetForQuit, setWindowStateQuitting, trackWindowState } =
  await import('../../electron/window-state.ts');

const file = path.join(userData, 'minnow-window-state.json');
const read = () => JSON.parse(fs.readFileSync(file, 'utf8')).windows as { x: number; workspacePath: string }[];

function openWindow(id: number, folder: string) {
  const bounds = { x: 0, y: 0, width: 900, height: 700 };
  const win = Object.assign(new EventEmitter(), {
    id, bounds, destroyed: false,
    webContents: Object.assign(new EventEmitter(), { getURL: () => 'http://localhost/' }),
    isDestroyed: () => win.destroyed, isMaximized: () => false, getBounds: () => win.bounds,
    end() { win.emit('close'); win.destroyed = true; win.emit('closed'); },
  });
  trackWindowState(win as never, () => folder);
  return win;
}

beforeEach(() => {
  resetTrackedWindowStateForTests();
  fs.rmSync(file, { force: true });
});
after(() => fs.rmSync(userData, { recursive: true, force: true }));

test('quitting saves both windows, with bounds still waiting for their timer, before the app may exit', async () => {
  const first = openWindow(1, '/repo/a');
  const second = openWindow(2, '/repo/b');
  second.bounds = { ...second.bounds, x: 40 };
  second.emit('move');
  setWindowStateQuitting(true);
  await saveWindowSetForQuit();
  assert.deepEqual(read().map((win) => [win.workspacePath, win.x]), [['/repo/a', 0], ['/repo/b', 40]]);

  // Closing the windows is the exit itself, so it must not start a write the exit would cut off.
  const saved = fs.statSync(file, { bigint: true }).mtimeNs;
  const write = mock.method(fs.promises, 'open');
  first.end();
  second.end();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(write.mock.callCount(), 0);
  assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, saved);
  write.mock.restore();
});

test('the file is only ever replaced whole', async () => {
  openWindow(1, '/repo/a');
  setWindowStateQuitting(true);
  await saveWindowSetForQuit();
  resetTrackedWindowStateForTests();

  // Every state a reader could find while later saves run.
  openWindow(1, '/repo/a');
  openWindow(2, '/repo/b');
  let done = false;
  const reading = (async () => {
    let reads = 0;
    while (!done) {
      assert.doesNotThrow(read);
      reads += 1;
      await new Promise((resolve) => setImmediate(resolve));
    }
    return reads;
  })();
  for (let i = 0; i < 20; i++) markWindowBackgrounded(1, i % 2 === 0);
  await saveWindowSetForQuit();
  done = true;
  assert.ok(await reading > 0);
  assert.deepEqual(read().map((win) => win.workspacePath), ['/repo/a', '/repo/b']);
  assert.deepEqual(fs.readdirSync(userData).sort(), [path.basename(file), path.basename(file) + '.bak']);
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), fs.readFileSync(file, 'utf8'));
});
