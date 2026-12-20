// DECK_EDGES=1 npx electron test/fixtures/workspace-deck-smoke.mjs
// Requires a disposable dev server and fresh desktop profile, as in the smoke test.
import { app, BrowserWindow, webContents } from 'electron';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { workspaceOwner } from '../../electron/dist/workspace-owner.js';

// Hold the next workspace at the navigation boundary instead of relying on a slow machine.
function pauseLoad() {
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  app.once('web-contents-created', (_, contents) => {
    const load = contents.loadURL.bind(contents);
    contents.loadURL = async (...args) => {
      contents.loadURL = load;
      paused.resolve(contents);
      await resume.promise;
      return load(...args);
    };
  });
  return { paused: paused.promise, resume: resume.resolve };
}

async function capture(contents, name) {
  if (!process.env.DECK_CAPTURE) return;
  await contents.executeJavaScript('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))');
  fs.writeFileSync(path.join(process.env.MINNOW_HOME, name + '.png'), (await contents.capturePage()).toPNG());
}

export async function checkWorkspaceEdges({ a, home, shell, waitFor, command }) {
  const alpha = path.join(home, 'Alpha');
  const client = path.join(home, 'client', 'website');
  const personal = path.join(home, 'personal', 'website');
  for (const folder of [client, personal]) fs.mkdirSync(folder, { recursive: true });
  const list = () => command(a, { kind: 'list' });
  const select = folder => command(a, { kind: 'activate', path: folder });
  const close = folder => command(a, { kind: 'close', path: folder });
  await waitFor(() => workspaceOwner(a)?.ready);
  BrowserWindow.getAllWindows()[0].setContentSize(1180, 800);

  const slow = pauseLoad();
  const opening = command(a, { kind: 'open', path: client });
  await slow.paused;
  await select(alpha);
  slow.resume();
  await opening;
  assert.equal((await list()).active, alpha, 'late open stole focus');
  const b = await shell(client);
  await waitFor(() => workspaceOwner(b)?.ready);
  console.log('Later selection wins');

  const boot = pauseLoad();
  const loading = command(a, { kind: 'open', path: personal });
  const child = await boot.paused;
  const closing = close(personal);
  await list(); // IPC barrier: the close arrived before loadURL.
  assert.equal(workspaceOwner(child).ready, false);
  boot.resume();
  await Promise.all([loading, closing]);
  assert.deepEqual((await list()).paths, [alpha, client], 'close during startup was ignored');
  console.log('Early close honored');

  await command(a, { kind: 'open', path: personal });
  const c = await shell(personal);
  await waitFor(() => workspaceOwner(c)?.ready);
  await select(alpha);
  const names = ['Alpha', 'client/website', 'personal/website'];
  const labels = selector => a.executeJavaScript(
    'Array.from(document.querySelectorAll(' + JSON.stringify(selector) + '), el => el.ariaLabel)');
  await waitFor(async () => (await labels('.ws-heading .ws-title')).length === 3);
  assert.deepEqual(await labels('.ws-heading .ws-title'), names);
  await capture(a, 'integrated');
  await b.executeJavaScript('localStorage.setItem("minnow.workspace-layout","tabs")');
  await waitFor(async () => (await labels('.ws-tab .ws-title')).length === 3);
  assert.deepEqual(await labels('.ws-tab .ws-title'), names);
  await capture(a, 'tabs');
  console.log('Duplicate names disambiguated in both layouts');

  await select(personal);
  const opened = await c.executeJavaScript('window.minnow.window.openAppWindow("issues")');
  assert.equal(opened.ok, true);
  const issues = await waitFor(async () => {
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.getURL().startsWith(process.env.MINNOW_DEV_URL)) continue;
      if (await wc.executeJavaScript('window.minnow?.viewContext?.appId === "issues"')) return wc;
    }
  });
  await select(alpha);
  await close(personal);
  assert.deepEqual((await list()).paths, [alpha, client]);
  const check = 'fetch("/api/workspace").then(async r => r.ok && (await r.json()).path === window.minnow.viewContext.workspacePath)';
  await waitFor(() => issues.executeJavaScript(check));
  assert.equal(await issues.executeJavaScript(check), true, 'standalone app lost its workspace');
  BrowserWindow.fromWebContents(issues).destroy();
  await waitFor(async () => (await labels('.ws-tab .ws-title')).length === 2);
  assert.deepEqual(await labels('.ws-tab .ws-title'), ['Alpha', 'website']);
  console.log('Standalone Issues retains its project');

  // Use the live tab store to leave a dirty file behind a second editor tab.
  const store = 'import(performance.getEntriesByType("resource").find(r => new URL(r.name).pathname === "/src/ui/file-viewer-tab-store.ts")?.name || "/src/ui/file-viewer-tab-store.ts")';
  await select(client);
  await b.executeJavaScript(store + '.then(async m => {await m.openViewerTab("draft.txt"); m.updateActiveTabFromEditor("not saved", true); await m.openViewerTab("other.txt")})');
  const dirty = () => b.executeJavaScript(store + '.then(m => m.isAnyViewerTabDirty())');
  assert.equal(await dirty(), true);
  await select(alpha);
  async function cancelPrompt(request, name) {
    await waitFor(() => b.executeJavaScript('document.body.innerText.includes("Save changes to")'));
    await capture(b, name);
    for (const type of ['keyDown', 'keyUp']) b.sendInputEvent({ type, keyCode: 'Escape' });
    await request;
    assert.equal((await list()).active, alpha, name + ' changed selection');
    assert.equal(await dirty(), true, name + ' lost a draft');
  }
  await cancelPrompt(close(client), 'close');
  console.log('Canceled close restores previous selection');

  // A regression must never actually relaunch the test process.
  const exit = app.exit;
  const relaunch = app.relaunch;
  let exited = false;
  try {
    app.exit = app.relaunch = () => { exited = true; };
    await cancelPrompt(a.executeJavaScript('window.minnow.app.restart()'), 'restart');
    assert.equal(exited, false);
    assert.equal(await a.executeJavaScript(check), true, 'server stopped on cancel');
  } finally {
    app.exit = exit;
    app.relaunch = relaunch;
  }
  console.log('Restart guards background drafts before shutdown');

  await b.executeJavaScript(store + '.then(m => m.snapshotViewerTabEditorContent("draft.txt", "", false))');
  await close(client);
  assert.deepEqual((await list()).paths, [alpha]);
  let pickers = 0;
  app.on('browser-window-created', () => { pickers++; });
  void a.executeJavaScript('Promise.all([1,2].map(() => window.minnow.window.workspaceDeck({kind:"close", path:window.minnow.viewContext.workspacePath})))').catch(() => {});
  await waitFor(() => a.isDestroyed());
  assert.equal(pickers, 1, 'double close created multiple pickers');
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  console.log('One picker after double close');
}
