import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { stripTypeScriptTypes } from 'node:module';
import { ShellWindowRegistry } from '../../electron/shell-window-registry.ts';
import { StartupTimeline } from '../../electron/startup.ts';
import { WorkspaceDeck } from '../../electron/workspace-deck.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-restore-'));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const file = path.join(home, 'minnow-window-state.json');
const [A, B, C, D, E] = [...'ABCDE'].map(name => path.join(home, name));
const entry = (workspacePath: string, workspacePaths: string[]) => ({
  width: 900, height: 700, workspacePath, workspacePaths,
});
const original = [entry(B, [A, B, C]), entry(D, [D, E])];
const read = (name = file) => JSON.parse(fs.readFileSync(name, 'utf8')).windows
  .map(({ workspacePath, workspacePaths }) => entry(workspacePath, workspacePaths));

let id = 0;
class View {
  addChildView() {}
  removeChildView() {}
  setBounds() {}
  setVisible() {}
  getVisible() { return true; }
}
class Contents extends EventEmitter {
  id = ++id;
  send() {}
  focus() {}
  close() {}
  isDestroyed() { return false; }
  isCrashed() { return false; }
  getURL() { return 'http://localhost/'; }
  async loadURL() { this.emit('did-navigate-in-page', {}, this.getURL(), true); }
  async executeJavaScript() { return true; }
}
class Window extends EventEmitter {
  id = ++id;
  contentView = new View();
  webContents = new Contents();
  destroyed = false;
  isDestroyed() { return this.destroyed; }
  isVisible() { return true; }
  isMinimized() { return false; }
  isMaximized() { return false; }
  getBounds() { return { width: 900, height: 700 }; }
  getContentSize() { return [900, 700]; }
  show() { this.emit('show'); }
  focus() {}
  destroy() { this.destroyed = true; this.emit('closed'); }
  async loadURL() { this.show(); }
}
const electron = {
  app: { getPath: () => home }, BrowserWindow: Window, View,
  WebContentsView: class extends View { webContents = new Contents(); },
};
mock.module('electron', { namedExports: electron });
mock.module('../../electron/server-import.ts', { namedExports: {
  importServerModule: (name: string) => import(`../../server/${name}`),
} });
const owner = await import('../../electron/workspace-owner.ts');
const state = await import('../../electron/window-state.ts');

// Run the main-process restore, deck and quit functions without starting Electron
// or importing any service that could access the real profile.
const source = fs.readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8');
const script = stripTypeScriptTypes(source.slice(source.indexOf('let desktopBackend:'), source.indexOf('// ── App lifecycle')), { mode: 'transform' });
function boot(claim = async (_folder: string) => {}, shutdown = async () => {}, early = false) {
  const env = {
    ...electron, ...owner, ...state, ShellWindowRegistry, WorkspaceDeck, StartupTimeline, path, fs, early,
    __dirname: home, DEFAULT_SHELL_ZOOM_PERCENT: 100, devUserData: '', channels: {}, console: { warn() {} },
    codeCommandReady: new Set(), pendingCodeCommands: new Map(), chatPowerGuard: { dispose() {} },
    shellZoomFactorFromPercent: () => 1, macTrafficLightPosition: () => ({}),
    disposeUpdater() {}, disposeFluidCapture() {}, appIconPath: () => '',
    claim, shutdown, readPersistedDefaultWorkspace: () => '', os: { homedir: () => home },
  };
  return new Function(...Object.keys(env), script + `
    shellLoadUrlPromise = Promise.resolve('http://localhost/');
    if (early) desktopBackend = { endpoint: () => undefined };
    claimWorkspaceOnServer = claim;
    releaseWorkspaceOnServer = async () => {};
    shutdownRuntime = shutdown;
    ensureTrayManager = () => ({ wireWindowClose() {} });
    wireWorkspaceRenderer = notifyWorkspaceWindowsChanged = () => {};
    return { restoreShellWindows, prepareDesktopQuit, decks, handleDeck, openShellWindow };
  `)(...Object.values(env));
}

beforeEach(() => {
  state.resetTrackedWindowStateForTests();
  for (const folder of [A, B, C, D, E]) fs.mkdirSync(folder, { recursive: true });
  fs.rmSync(file + '.bak', { force: true });
  fs.writeFileSync(file, JSON.stringify({ version: 2, windows: original }));
});

test('a chat selection reveals only the prepared view and yields to newer navigation', async () => {
  const main = boot();
  await main.restoreShellWindows();
  const [deck] = main.decks.values();
  const source = deck.find(B), target = deck.find(A), other = deck.find(C);
  target.ready = other.ready = true;
  const held = Promise.withResolvers<boolean>();
  target.webContents.executeJavaScript = async () => held.promise;
  const first = deck.selectChat(source, target, 'slow');
  assert.equal(deck.active, source);
  await deck.selectChat(source, other, 'fast');
  held.resolve(true);
  await first;
  assert.equal(deck.active, other);

  target.webContents.executeJavaScript = async () => false;
  assert.equal((await deck.selectChat(other, target, 'missing')).ok, false);
  assert.equal(deck.active, other);

  const late = Promise.withResolvers<boolean>();
  target.webContents.executeJavaScript = async () => late.promise;
  const opening = deck.selectChat(other, target, 'old');
  await main.handleDeck(other.webContents, { kind: 'cancel-chat' });
  late.resolve(true);
  await opening;
  assert.equal(deck.active, other);
});

test('a crash during a delayed extra claim still finds both complete decks', async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const main = boot(async folder => {
    if (folder === A) { started.resolve(); await resume.promise; }
  });
  const restoring = main.restoreShellWindows();
  await Promise.race([started.promise, restoring]);
  await delay(350);
  const during = read();
  resume.resolve();
  await restoring;
  await main.prepareDesktopQuit();
  assert.deepEqual(during, original);
  assert.deepEqual(read(), original);
});

test('quit with the early splash open freezes the complete set before teardown', async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let saved;
  const main = boot(async folder => {
    if (folder === B) { started.resolve(); await resume.promise; }
  }, async () => { saved = read(file + '.bak'); }, true);
  const restoring = main.restoreShellWindows();
  await Promise.race([started.promise, restoring]);
  const [deck] = main.decks.values();
  deck.active.webContents.emit('did-navigate-in-page');
  deck.win.emit('resize');
  await main.prepareDesktopQuit();
  resume.resolve();
  await restoring;
  assert.deepEqual(saved, original);
  assert.deepEqual(read(), original);
});

test('failed primary and extra claims and a whole offline window recover in place on restart', async () => {
  fs.rmdirSync(D);
  fs.rmdirSync(E);
  const main = boot(async folder => {
    if (folder === B || folder === C) throw new Error('offline');
  });
  await main.restoreShellWindows();
  assert.deepEqual([...main.decks.values()].map(d => d.snapshot().paths), [[A]]);
  await main.prepareDesktopQuit();
  assert.deepEqual(read(), original);
  fs.mkdirSync(D);
  fs.mkdirSync(E);
  state.resetTrackedWindowStateForTests();
  const next = boot();
  await next.restoreShellWindows();
  assert.deepEqual([...next.decks.values()].map(d => entry(d.active.path, d.snapshot().paths)), original);
  await next.prepareDesktopQuit();
});

test('an all-failed restore uses a temporary gate without overwriting either deck', async () => {
  const main = boot(async () => { throw new Error('offline'); });
  await main.restoreShellWindows();
  assert.equal(main.decks.size, 0);
  await main.prepareDesktopQuit();
  assert.deepEqual(read(), original);
  assert.deepEqual(read(file + '.bak'), original);
});

test('closing only the visible siblings leaves the offline selection, without an extra gate', async () => {
  fs.rmdirSync(B);
  const main = boot();
  await main.restoreShellWindows();
  const [one] = main.decks.values();
  for (const view of one.views) view.ready = true;
  await main.handleDeck(one.active.webContents, { kind: 'close', path: A });
  await state.flushWindowState();
  assert.deepEqual(read(), [entry(B, [B, C]), original[1]]);
  await main.handleDeck(one.active.webContents, { kind: 'close', path: C });
  await main.prepareDesktopQuit();
  assert.deepEqual(read(), [entry(B, [B]), original[1]]);
});

test('a manual retry in a different window consumes the reservation even if later closed', async () => {
  fs.rmdirSync(B);
  const main = boot();
  await main.restoreShellWindows();
  const [one, two] = main.decks.values();
  await main.handleDeck(one.active.webContents, { kind: 'activate', path: C });
  fs.mkdirSync(B);
  await main.handleDeck(two.active.webContents, { kind: 'open', path: B });
  two.active.ready = true;
  await main.handleDeck(two.active.webContents, { kind: 'close', path: B });
  await main.prepareDesktopQuit();
  assert.deepEqual(read(), [entry(C, [A, C]), entry(E, [D, E])]);
});

test('quit cancellation leaves saves enabled; deliberate changes win over recovery', async () => {
  let shutdowns = 0;
  const main = boot(async folder => {
    if (folder === C) throw new Error('offline');
  }, async () => { shutdowns++; });
  await main.restoreShellWindows();
  const [one, two] = main.decks.values();
  const wc = one.active.webContents;
  one.active.ready = true;
  wc.executeJavaScript = async () => false;
  assert.equal(await main.prepareDesktopQuit(), false);
  assert.equal(shutdowns, 0);
  wc.executeJavaScript = async () => true;
  await main.handleDeck(wc, { kind: 'activate', path: A });
  await main.handleDeck(wc, { kind: 'close', path: B });
  two.win.destroy();
  // Drain the queue without asking quit to resnapshot the windows.
  await state.flushWindowState();
  assert.deepEqual(read(), [entry(A, [A, C])]);
  assert.deepEqual(read(file + '.bak'), read());
  await main.prepareDesktopQuit();
  assert.equal(shutdowns, 1);
  fs.writeFileSync(file, '{');
  state.resetTrackedWindowStateForTests();
  const next = boot();
  await next.restoreShellWindows();
  assert.deepEqual([...next.decks.values()].map(d => d.snapshot().paths), [[A, C]]);
  await next.prepareDesktopQuit();
});

test('move and selection during a stalled later window are promptly durable', async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const main = boot(async folder => {
    if (folder === D) { started.resolve(); await resume.promise; }
  });
  const restoring = main.restoreShellWindows();
  await Promise.race([started.promise, restoring]);
  const [one] = main.decks.values();
  const wc = one.active.webContents;
  await main.handleDeck(wc, { kind: 'move', path: C, before: A });
  await main.handleDeck(wc, { kind: 'activate', path: C });
  await state.flushWindowState();
  const during = read();
  resume.resolve();
  await restoring;
  await main.prepareDesktopQuit();
  assert.deepEqual(during, [entry(C, [C, A, B]), original[1]]);
  assert.deepEqual(read(), during);
});

test('a stalled draft prompt never persists its temporary selection', async () => {
  const main = boot();
  await main.restoreShellWindows();
  const [one] = main.decks.values();
  const prompt = one.find(C);
  prompt.ready = true;
  const shown = Promise.withResolvers<void>();
  const cancel = Promise.withResolvers<boolean>();
  prompt.webContents.executeJavaScript = async (_code, focused) => {
    if (!focused) return false;
    shown.resolve();
    return cancel.promise;
  };
  const quitting = main.prepareDesktopQuit();
  await Promise.race([shown.promise, quitting]);
  assert.equal(one.active.path, C);
  await state.flushWindowState();
  assert.deepEqual(read(), original);
  cancel.resolve(false);
  assert.equal(await quitting, false);
  assert.equal(one.active.path, B);
  await state.flushWindowState();
});

test('detach publishes both halves together and closing the detached window is final', async () => {
  const main = boot();
  await main.restoreShellWindows();
  const [one] = main.decks.values();
  await main.handleDeck(one.active.webContents, { kind: 'detach', path: C });
  await state.flushWindowState();
  const remaining = [entry(B, [A, B]), original[1]];
  assert.deepEqual(read(), [...remaining, entry(C, [C])]);
  const detached = [...main.decks.values()].at(-1);
  detached.win.destroy();
  await main.prepareDesktopQuit();
  assert.deepEqual(read(file + '.bak'), remaining);
});

test('restore-off and tray hiding do not resurrect extras via backup', async () => {
  const main = boot();
  await main.restoreShellWindows();
  const [one, two] = main.decks.values();
  await main.handleDeck(one.active.webContents, { kind: 'restore', restore: false });
  two.win.emit('hide');
  await main.prepareDesktopQuit();
  fs.rmSync(file);
  state.resetTrackedWindowStateForTests();
  const next = boot();
  await next.restoreShellWindows();
  assert.deepEqual([...next.decks.values()].map(d => d.snapshot()), [{ paths: [B], active: B, restore: false }]);
  await next.prepareDesktopQuit();
});

test('last deliberate window close writes an explicit gate and boot-time quit leaves the original alone', async () => {
  await boot().prepareDesktopQuit();
  assert.deepEqual(read(), original);
  state.resetTrackedWindowStateForTests();
  const main = boot();
  await main.restoreShellWindows();
  for (const deck of main.decks.values()) deck.win.destroy();
  await main.prepareDesktopQuit();
  assert.deepEqual(read(), [entry('', [])]);
  assert.deepEqual(read(file + '.bak'), read());
});

test('invalid shapes fall back to a validated backup; unreadable or wholly bad state is not overwritten by the gate', async t => {
  fs.copyFileSync(file, file + '.bak');
  for (const bad of [{}, { version: 2, windows: [] }, { version: 3, windows: original },
    { version: 2, windows: [original[0], null] }, { version: 2, windows: [entry(B, [A])] }]) {
    fs.writeFileSync(file, JSON.stringify(bad));
    const set = await state.loadWindowSet();
    assert.deepEqual(set.windows.map(w => w.workspacePaths), [[A, B, C], [D, E]]);
  }
  fs.writeFileSync(file + '.bak', 'null');
  const bad = fs.readFileSync(file, 'utf8');
  const main = boot();
  await main.restoreShellWindows();
  await main.prepareDesktopQuit();
  assert.equal(fs.readFileSync(file, 'utf8'), bad);
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), 'null');
  state.resetTrackedWindowStateForTests();
  fs.writeFileSync(file, JSON.stringify({ version: 2, windows: original }));
  const readFile = fs.promises.readFile;
  t.mock.method(fs.promises, 'readFile', async (p, ...args) => {
    if (p === file) throw Object.assign(new Error('locked'), { code: 'EACCES' });
    return readFile(p, ...args);
  });
  const locked = boot();
  await locked.restoreShellWindows();
  await locked.prepareDesktopQuit();
  assert.deepEqual(read(), original);
});
