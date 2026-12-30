// After the SPA and Electron builds: npx electron test/fixtures/backend-recovery-smoke.mjs
import { app, BrowserWindow, dialog, utilityProcess, webContents } from 'electron';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-recovery-'));
const profile = path.join(scratch, 'profile');
const folders = ['one', 'two'].map(name => path.join(scratch, name));
for (const folder of [profile, ...folders]) fs.mkdirSync(folder);
Object.assign(process.env, {
  MINNOW_HOME: path.join(scratch, 'home'), MINNOW_NETWORK: 'local', MINNOW_ELECTRON_DEV: '0', PORT: '34928',
});
app.setPath('userData', profile);
app.setPath('sessionData', profile);
fs.writeFileSync(path.join(profile, 'minnow-window-state.json'), JSON.stringify({
  version: 2, windows: [{ width: 1200, height: 800, workspacePath: folders[0], workspacePaths: folders }],
}));

// Only terminate utility processes created by this test's own desktop shell.
const children = [];
const fork = utilityProcess.fork.bind(utilityProcess);
utilityProcess.fork = (module, args, options) => {
  const child = fork(module, args, options);
  if (options?.serviceName === 'Minnow Backend') children.push(child);
  return child;
};
const prompts = [];
dialog.showMessageBox = async (...args) => {
  prompts.push(args.at(-1).buttons);
  return { response: 1 };
};
dialog.showErrorBox = (title, message) => { console.error(title, message); app.exit(1); };
BrowserWindow.prototype.show = BrowserWindow.prototype.focus = () => {};

async function until(check) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (await check()) return;
    await delay(150);
  }
  throw new Error('Timed out waiting for ' + check);
}

await import('../../electron/dist/main.js');
app.whenReady().then(async () => {
  const documents = () => webContents.getAllWebContents().filter(wc => wc.getURL().startsWith('http://127.0.0.1:'));
  await until(() => documents().length === 2);
  const views = documents();
  const everyView = async script => (await Promise.all(views.map(wc => wc.executeJavaScript(script)))).every(Boolean);
  await until(() => everyView('document.documentElement.classList.contains("app-ready")'));
  assert.ok(await everyView(`
    window.originalRoute = location.href;
    window.draft = document.getElementById('chatAppInput');
    draft.value = 'unsent draft';
    window.reconnections = 0;
    window.addEventListener('minnow:managed-chat-reconnected', () => window.reconnections++);
    true
  `));
  for (let attempt = 1; attempt <= 4; attempt++) {
    assert.equal(children.length, attempt);
    await everyView('window.reconnections = 0; window.oldToken = window.__MINNOW_SESSION_TOKEN__; true');
    children.at(-1).kill();
    if (attempt === 4) {
      await until(() => prompts.length === 1);
      assert.deepEqual(prompts, [['Try again', 'Keep window open']]);
      assert.equal(children.length, 4);
      views[0].emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'F5' });
    }
    await until(() => everyView('window.reconnections > 0 && window.oldToken !== window.__MINNOW_SESSION_TOKEN__'));
    assert.equal(prompts.length, attempt === 4 ? 1 : 0);
    assert.ok(await everyView(`(async () => {
      const response = await fetch('/api/workspace');
      return response.ok && (await response.json()).open.length === 2 &&
        location.href === originalRoute && draft.isConnected && draft.value === 'unsent draft';
    })()`));
  }
  const timeout = setTimeout(() => app.exit(1), 50_000);
  app.on('will-quit', () => {
    clearTimeout(timeout);
    assert.equal(children.length, 5);
    console.log('Backend recovery and clean shutdown passed.');
  });
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
