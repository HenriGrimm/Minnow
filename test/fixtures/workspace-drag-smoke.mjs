// Windows + Python 3: npm run electron:build && npx electron test/fixtures/workspace-drag-smoke.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { app, BrowserWindow, WebContentsView } from 'electron';
import { WorkspaceOwner } from '../../electron/dist/workspace-owner.js';

// DOM clicks bypass the native non-client hit test. Ask Windows whether the
// button and the blank space beside it are HTCLIENT (1) or HTCAPTION (2).
async function hitTest(win) {
  const handle = win.getNativeWindowHandle().readBigUInt64LE();
  const { stdout } = await promisify(execFile)('python', ['-c', `
import ctypes as c
from ctypes.wintypes import POINT
user = c.windll.user32
user.SetProcessDpiAwarenessContext(-4)
hwnd = c.c_void_p(${handle})
rect = c.wintypes.RECT()
assert user.GetClientRect(hwnd, c.byref(rect))
scale = rect.right / ${win.getContentSize()[0]}
def hit(x):
    point = POINT(round(x * scale), round(26 * scale))
    assert user.ClientToScreen(hwnd, c.byref(point))
    return user.SendMessageW(hwnd, 0x84, 0, (point.y << 16) | (point.x & 65535))
print([hit(150), hit(350)])
`]);
  return JSON.parse(stdout);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 800, height: 500, frame: false });
  async function workspace(name, selected) {
    const renderer = new WebContentsView({ webPreferences: { backgroundThrottling: false } });
    const owner = new WorkspaceOwner(win, name, renderer);
    owner.setVisible(selected);
    win.contentView.addChildView(owner.contentView);
    owner.fit();
    await renderer.webContents.loadURL('data:text/html,' + encodeURIComponent(`
      <style>
        body { margin: 0 }
        header { height: 52px; app-region: drag }
        button { position: absolute; left: 100px; width: 100px; height: 52px; app-region: no-drag }
      </style>
      <header><button>Chat</button></header>`));
    return owner;
  }
  const a = await workspace('A', true);
  const b = await workspace('B', false);
  async function expectHits(expected, phase) {
    let actual;
    for (let i = 0; i < 10; i++) {
      await delay(80);
      actual = await hitTest(win);
      if (actual.every((hit, index) => hit === expected[index])) break;
    }
    assert.deepEqual(actual, expected, phase);
  }
  await expectHits([1, 2], 'first workspace');
  a.setVisible(false);
  b.setVisible(true);
  await expectHits([1, 2], 'same app in second workspace');
  await b.webContents.executeJavaScript("document.querySelector('button').style.left = '300px'");
  await expectHits([2, 1], 'app switch moves the active button into the hidden header’s drag region');
  b.setVisible(false);
  a.setVisible(true);
  await expectHits([1, 2], 'original workspace reactivated');
  console.log('Workspace drag hit tests passed');
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
