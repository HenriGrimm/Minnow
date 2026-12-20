// Windows: npm run electron:build && npx electron test/fixtures/workspace-preview-smoke.mjs
import { app, BrowserWindow, desktopCapturer, WebContentsView } from 'electron';
import { WorkspaceOwner } from '../../electron/dist/workspace-owner.js';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

// capturePage only sees one renderer. Sample the composed native window instead.
async function expectColor(win, expected, phase) {
  let pixel;
  for (let attempt = 0; attempt < 12; attempt++) {
    await delay(150);
    const sources = await desktopCapturer.getSources({
      types: ['window'], thumbnailSize: { width: 200, height: 180 },
    });
    const image = sources.find(source => source.id === win.getMediaSourceId())?.thumbnail;
    if (!image || image.isEmpty()) continue;
    const { width, height } = image.getSize();
    pixel = image.crop({ x: width >> 1, y: height >> 1, width: 1, height: 1 })
      .toBitmap().subarray(0, 3).toString('hex'); // BGR
    if (pixel === expected) return console.log(phase, pixel);
  }
  assert.equal(pixel, expected, phase);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 500, height: 420, frame: false });
  const workspace = new WebContentsView();
  const owner = new WorkspaceOwner(win, 'fixture', workspace);
  win.contentView.addChildView(owner.contentView);
  owner.fit();
  const guest = new WebContentsView();
  const paint = (view, color) => view.webContents.loadURL('data:text/html,<body style="background:' + color + '">');
  await paint(workspace, 'red');
  await paint(guest, 'lime');
  owner.contentView.addChildView(guest);
  guest.setBounds({ x: 100, y: 100, width: 300, height: 220 });
  await expectColor(win, '00ff00', 'live preview');
  guest.setVisible(false);
  await expectColor(win, '0000ff', 'workspace during overlay');
  guest.setVisible(true);
  await paint(guest, 'blue');
  await expectColor(win, 'ff0000', 'preview after overlay');
  owner.contentView.setVisible(false);
  await expectColor(win, 'ffffff', 'inactive workspace');
  owner.contentView.setVisible(true);
  await expectColor(win, 'ff0000', 'reactivated workspace');
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
