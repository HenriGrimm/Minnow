/** Changing which folder is the main one, and finding a main folder that moved. */
import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, mock, test } from 'node:test';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost/' });
for (const key of ['document', 'HTMLElement', 'HTMLButtonElement', 'HTMLInputElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'MutationObserver', 'localStorage', 'location'] as const) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (win as unknown as Record<string, unknown>)[key] });
}
Object.defineProperty(globalThis, 'window', { configurable: true, value: win });

let draftsOk = true;
let picked: { cancelled: boolean; path: string | null } = { cancelled: false, path: '/new/web' };
const saved: string[] = [];
mock.module('../../src/ui/file-viewer.ts', { namedExports: { confirmWorkspaceDrafts: async () => draftsOk } });
mock.module('../../src/state/file-panel.ts', { namedExports: {
  persistFilePanelForWorkspace: async (path: string) => { saved.push(path); }, getFilePanelState: () => ({}), patchFilePanelState: () => {} } });
mock.module('../../src/config/terminal-meta.ts', { namedExports: { persistTerminalForWorkspace: async (path: string) => { saved.push(path); } } });
mock.module('../../src/ui/workspace-folder-picker.ts', { namedExports: { openWorkspaceFolderPicker: async () => picked } });
const workspace = await import('../../src/state/workspace.ts');
const { folderMenuItems, locateWorkspace, makeMainFolder, openAtNewMainFolder } = await import('../../src/ui/workspace-folder-actions.ts');
const { closeAllDialogs } = await import('../../src/ui/components/dialog.ts');

const main = { id: '.', name: 'web', path: '/code/web', isMain: true, exists: true };
const api = { id: 'api', name: 'api', path: '/code/api', isMain: false, exists: true };
let calls: string[] = [];
let switched: string[] = [];
let refusal: string | null = null;
let warnings: string[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  document.body.innerHTML = '';
  calls = []; switched = []; refusal = null; warnings = []; draftsOk = true; saved.length = 0;
  picked = { cancelled: false, path: '/new/web' };
  (win as unknown as { minnow: unknown }).minnow = { window: { switchWorkspace: async (path: string) => { switched.push(path); return { ok: true }; } } };
  workspace.setWorkspaceFromServer({ path: main.path, label: 'Shop', isDefault: false, folders: [main, api] } as never);
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push(`${init?.method ?? 'GET'} ${url} ${body.id ?? body.newPath ?? body.path ?? ''}`.trim());
    if (refusal) return new Response(JSON.stringify({ error: refusal, code: 'chats-busy' }), { status: 409 });
    const path = String(url).endsWith('/main') ? api.path : body.newPath ?? body.path;
    return new Response(JSON.stringify({ ok: true, path, label: 'Shop', name: 'Shop', customName: true, folders: [], warnings }), { status: 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => { closeAllDialogs(); globalThis.fetch = realFetch; });
after(() => win.close());

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
const press = async (text: string) => {
  await tick();
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((node) => node.textContent === text);
  assert.ok(button, `no ${text} button`);
  button.click();
  await tick();
};

test('makes an added folder the main one and reopens the window there', async () => {
  const done = makeMainFolder(api);
  await press('Make main folder');
  assert.equal(await done, true);
  assert.deepEqual(saved, ['/code/web', '/code/web'], 'panels are saved before their paths are rewritten');
  assert.deepEqual(calls, ['PUT /api/workspace/main api', 'PUT /api/workspace /code/api']);
  assert.deepEqual(switched, ['/code/api']);
});

test('cancelling, unsaved files or a refusal change nothing', async () => {
  let done = makeMainFolder(api);
  await press('Cancel');
  assert.equal(await done, false);
  draftsOk = false;
  done = makeMainFolder(api);
  await press('Make main folder');
  assert.equal(await done, false);
  assert.deepEqual(calls, []);
  draftsOk = true;
  refusal = 'Chats in this workspace are still working.';
  done = makeMainFolder(api);
  await press('Make main folder');
  assert.match(document.body.textContent ?? '', /Could not make api the main folder/);
  assert.match(document.body.textContent ?? '', /still working/);
  await press('OK');
  assert.equal(await done, false);
  assert.deepEqual(switched, []);
});

test('another window follows, and the one that asked does not go twice', async () => {
  await openAtNewMainFolder('/code/api');
  assert.deepEqual(switched, ['/code/api']);
});

test('locating a missing main folder moves the window only when it is open here', async () => {
  assert.equal(await locateWorkspace('/code/web', 'Shop'), '/new/web');
  assert.deepEqual(calls, ['POST /api/workspace/locate /new/web', 'PUT /api/workspace /new/web']);
  assert.deepEqual(switched, ['/new/web']);
  calls = []; switched = [];
  assert.equal(await locateWorkspace('/code/other', 'other'), '/new/web');
  assert.deepEqual([calls.length, switched.length], [1, 0]);
  picked = { cancelled: true, path: null };
  assert.equal(await locateWorkspace('/code/other', 'other'), null);
  assert.equal(calls.length, 1);
});

test('warnings about what could not follow are shown', async () => {
  warnings = ['One chat now works in the project folder.'];
  const done = locateWorkspace('/code/other', 'other');
  await tick();
  assert.match(document.body.textContent ?? '', /One chat now works in the project folder\./);
  await press('OK');
  assert.equal(await done, '/new/web');
});

test('the menus offer what fits the folder', () => {
  const labels = (folder: typeof main) => folderMenuItems(folder).flatMap((item) => ('label' in item ? [item.label] : []));
  assert.deepEqual(labels(main), ['New terminal here', 'Show in system explorer']);
  assert.ok(labels(api).includes('Make main folder…'));
  assert.deepEqual(labels({ ...main, exists: false }), ['Locate…']);
  assert.ok(!labels({ ...api, exists: false }).includes('Make main folder…'));
});
