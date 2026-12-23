// DECK_FILES=1 npx electron test/fixtures/workspace-deck-smoke.mjs
// Use Chromium's drag controller: dispatchEvent cannot exercise the isolated preload gate.
import { BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { workspaceOwner } from '../../electron/dist/workspace-owner.js';

export async function checkFileDrops({ a, home, folders: [alpha, beta], shell, waitFor, command }) {
  const name = 'brief-' + Date.now().toString().slice(-5) + '.txt';
  const content = 'Review the project milestones.';
  const output = path.join(beta, name);
  const picture = path.join(alpha, 'tile.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(picture, png);
  fs.writeFileSync(path.join(alpha, name), content);
  const capture = async (wc, label) => {
    await wc.executeJavaScript('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
    if (process.env.DECK_CAPTURE) fs.writeFileSync(path.join(home, label + '.png'), (await wc.capturePage()).toPNG());
  };
  await waitFor(() => workspaceOwner(a)?.ready);
  BrowserWindow.getAllWindows()[0].setContentSize(1180, 800);
  await command(a, { kind: 'open', path: beta, app: 'code', task: 'lead' });
  const b = await shell(beta);
  const leadId = await waitFor(() => b.executeJavaScript('document.querySelector(".sidebar-lead__row.active")?.dataset.chatId'));
  await command(b, { kind: 'activate', path: alpha, app: 'code' });
  const lead = '.sidebar-lead__row[data-chat-id="' + leadId + '"]';
  await waitFor(() => a.executeJavaScript('!!document.querySelector(' + JSON.stringify(lead) + ')'));
  await a.executeJavaScript('import("/src/ui/file-viewer.ts").then(m => m.openFileInViewer(' + JSON.stringify(name) + '))');
  const tab = '.graphite-surface-tab-wrap[data-surface-tab$="' + name + '"], .unified-tab[data-path="' + name + '"]';
  const position = selector => a.executeJavaScript(`(() => {
    const item = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(el => el.offsetWidth);
    if (!item) return;
    const r = item.getBoundingClientRect();
    return { x: Math.round(r.left + r.width * .4), y: Math.round(r.top + r.height / 2) };
  })()`);
  await a.executeJavaScript('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))');
  await waitFor(() => position(tab));
  await capture(a, 'before');
  assert.ok(await position(tab));
  assert.ok(workspaceOwner(a).ready && workspaceOwner(b).ready);
  assert.ok((await a.executeJavaScript('minnow.window.finishProjectDrag(' + JSON.stringify(beta) + ')')).error);
  a.debugger.attach();
  const send = (method, params) => a.debugger.sendCommand('Input.' + method, params);
  await send('setInterceptDrags', { enabled: true });
  async function drag(selector, label, from = tab, native = false) {
    const source = await waitFor(() => position(from));
    const target = await waitFor(() => position(selector));
    let data;
    const onMessage = (_, method, params) => { if (method === 'Input.dragIntercepted') data = params.data; };
    a.debugger.on('message', onMessage);
    // Substitute only the OS loop. Use the actual paths handed to Electron
    // and return them through Chromium's native File list, without a MIME marker.
    const start = a.startDrag;
    const notify = a.send;
    if (native) {
      a.startDrag = ({ files }) => { data = { items: [], files, dragOperationsMask: 1 }; };
      a.send = function (channel, ...args) {
        if (channel !== 'minnow:shell:file-drag-ended') return notify.call(this, channel, ...args);
      };
    }
    try {
      const mouse = (type, point, buttons) => send('dispatchMouseEvent', {
        type, ...point, button: 'left', buttons, clickCount: 1,
      });
      await mouse('mouseMoved', source, 0);
      await mouse('mousePressed', source, 1);
      await mouse('mouseMoved', { x: source.x - 12, y: source.y }, 1);
      await mouse('mouseMoved', target, 1);
      await waitFor(() => data);
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await send('dispatchDragEvent', { type, ...target, data });
        if (type === 'dragOver') {
          await waitFor(() => a.executeJavaScript('!!document.querySelector(".project-file-drop-target")'));
          await capture(a, label);
        }
      }
      await mouse('mouseReleased', target, 0);
      assert.ok((await a.executeJavaScript('minnow.window.finishProjectDrag(' + JSON.stringify(beta) + ')')).error);
    } finally {
      a.debugger.off('message', onMessage);
      if (native) { a.startDrag = start; a.send = notify; }
    }
  }
  await drag('.ws-heading:not([data-project-drop="' + alpha.replaceAll('\\', '\\\\') + '"])', 'copy');
  await waitFor(() => fs.existsSync(output) && fs.statSync(output).size === content.length);
  assert.equal(fs.readFileSync(output, 'utf8'), content);
  assert.equal(fs.readFileSync(path.join(alpha, name), 'utf8'), content);
  await drag('.chat-item-row.active', 'local');
  await waitFor(() => a.executeJavaScript('import("/src/attachments/store.ts").then(m => m.getPendingAttachments()[0]?.kind === "text")'));
  assert.equal(await a.executeJavaScript('import("/src/attachments/store.ts").then(m => m.getPendingAttachments()[0].text)'), content);
  await a.executeJavaScript('import("/src/ui/surfaces/surfaces-column.ts").then(m => m.openSurface("files"))');
  await drag('.chat-item-row.active', 'tree', '.file-tree-row[data-path="tile.png"]', true);
  await waitFor(() => a.executeJavaScript('import("/src/attachments/store.ts").then(m => m.getPendingAttachments()[1]?.kind === "image")'));
  assert.equal(await a.executeJavaScript('import("/src/attachments/store.ts").then(m => m.getPendingAttachments()[1].dataUrl)'),
    'data:image/png;base64,' + png.toString('base64'));
  await drag(lead, 'share');
  await waitFor(() => b.executeJavaScript('import("/src/attachments/store.ts").then(m => m.getPendingAttachments()[0]?.kind === "text")'));
  assert.equal(await b.executeJavaScript('import("/src/attachments/store.ts").then(m => m.getPendingAttachments()[0].text)'), content);
  assert.equal(await b.executeJavaScript('document.querySelector(".sidebar-lead__row.active")?.dataset.chatId'), leadId);
  await capture(b, 'received');
  a.debugger.detach();
}
