import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost/' });
for (const key of ['document', 'HTMLElement', 'HTMLButtonElement', 'HTMLInputElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'MutationObserver', 'localStorage', 'location'] as const) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (win as unknown as Record<string, unknown>)[key] });
}
Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
const workspace = await import('../../src/state/workspace.ts');
const { createFolderOffer } = await import('../../src/ui/workspace-folder-actions.ts');
const { closeAllDialogs } = await import('../../src/ui/components/dialog.ts');
const { setLocalServerAvailable } = await import('../../src/tools/config.ts');

const main = { id: '.', name: 'web', path: 'C:\\work\\web', isMain: true, exists: true };
const api = { id: 'api', name: 'api', path: 'D:\\code\\api', isMain: false, exists: true };
let posts: Array<[string, Record<string, unknown>]> = [];
let refusal = false;
const realFetch = globalThis.fetch;

beforeEach(() => {
  document.body.innerHTML = '';
  posts = [];
  refusal = false;
  setLocalServerAvailable(true);
  workspace.setWorkspaceFromServer({ path: main.path, label: 'web', isDefault: false, folders: [main] } as never);
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (init?.method === 'POST') posts.push([String(url), body]);
    if (refusal) return new Response(JSON.stringify({ error: 'no', code: 'minnow-data' }), { status: 409 });
    if (String(url).endsWith('/check')) return new Response(JSON.stringify({ ok: true, path: api.path }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, path: main.path, name: 'web', customName: false, folder: api, folders: [main, api] }), { status: 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => { closeAllDialogs(); globalThis.fetch = realFetch; });
after(() => win.close());

const edit = { outsidePath: 'D:/code/api/src/a.ts', kind: 'edit', risk: 'elevated' };
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

test('offers the folder around the file, and adding it settles an edit', async () => {
  const settled: boolean[] = [];
  const open: boolean[] = [];
  const button = await createFolderOffer(edit, (value) => settled.push(value), (value) => open.push(value));
  assert.equal(button?.textContent, 'Add api to workspace…');
  button!.click();
  await tick();
  assert.deepEqual(open, [true]);
  document.querySelector<HTMLButtonElement>('[data-dialog-action="add"]')!.click();
  await tick();
  assert.deepEqual(settled, [true]);
  assert.deepEqual(open, [true, false]);
  assert.deepEqual(workspace.getLoadedWorkspaceFolders().map((folder) => folder.id), ['.', 'api']);
});

test('a command still needs its own answer once the folder is added', async () => {
  const settled: boolean[] = [];
  const button = await createFolderOffer({ ...edit, kind: 'shell' }, (value) => settled.push(value));
  button!.click();
  await tick();
  document.querySelector<HTMLButtonElement>('[data-dialog-action="add"]')!.click();
  await tick();
  assert.deepEqual(settled, [false]);
});

test('cancelling adds nothing and keeps the offer', async () => {
  const settled: boolean[] = [];
  const button = await createFolderOffer(edit, (value) => settled.push(value));
  document.body.append(button!);
  button!.click();
  await tick();
  document.querySelector<HTMLButtonElement>('[data-dialog-action="cancel"]')!.click();
  await tick();
  assert.deepEqual(settled, []);
  assert.equal(button!.isConnected, true);
  assert.equal(posts.some(([url]) => url.endsWith('/folders')), false);
});

test('no offer for protected files, risky calls, inside paths or refused folders', async () => {
  const none = () => {};
  assert.equal(await createFolderOffer({ ...edit, floor: true }, none) === null, true);
  assert.equal(await createFolderOffer({ ...edit, risk: 'high' }, none) === null, true);
  assert.equal(await createFolderOffer({ ...edit, outsidePath: undefined }, none) === null, true);
  refusal = true;
  assert.equal(await createFolderOffer(edit, none) === null, true);
});
