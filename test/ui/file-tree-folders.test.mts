import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost/' });
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'location', 'localStorage', 'CSS', 'CustomEvent', 'MutationObserver'] as const) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (win as unknown as Record<string, unknown>)[key] });
}
Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
globalThis.requestAnimationFrame = ((fn: FrameRequestCallback) => setTimeout(() => fn(0), 0)) as unknown as typeof requestAnimationFrame;

const MAIN = 'C:/work/web';
const API = 'D:/code/api';
const listings: Record<string, string> = {
  '.': 'Contents of .:\n[dir] src\n[file] package.json',
  src: 'Contents of src:\n[file] index.ts',
  [API]: `Contents of ${API}:\n[dir] src`,
  [`${API}/src`]: `Contents of ${API}/src:\n[file] index.ts`,
};
let listed: string[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const path = String(url);
  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  if (init?.method === 'POST' && path.includes('/api/tools')) {
    const body = JSON.parse(String(init.body));
    const target = body.args?.path ?? body.arguments?.path;
    listed.push(target);
    return reply({ result: listings[target] ?? `Error: ENOENT: no such file or directory, ${target}` });
  }
  return reply({});
}) as unknown as typeof fetch;

const workspace = await import('../../src/state/workspace.ts');
const panel = await import('../../src/state/file-panel.ts');
const folders = await import('../../src/ui/file-tree-folders.ts');
const tree = await import('../../src/ui/file-tree.ts');
const selection = await import('../../src/ui/file-tree-selection.ts');
const { parseListDirectoryResult } = await import('../../src/lib/list-directory-parse.ts');
const { setFileTreeServerAvailable: setLocalServerAvailable } = await import('../../src/ui/file-tree-server.ts');

function open(added: Array<{ id: string; name: string; path: string; exists?: boolean }>): void {
  workspace.setWorkspaceFromServer({ path: MAIN, label: 'web', isDefault: false, folders: [
    { id: '.', name: 'web', path: MAIN, isMain: true, exists: true },
    ...added.map((folder) => ({ exists: true, ...folder, isMain: false })),
  ] } as never);
}
const api = { id: 'api', name: 'api', path: 'D:\\code\\api' };
const rows = () => [...document.querySelectorAll<HTMLElement>('#fileTreeHost .file-tree-row')].map((row) => row.dataset.path);
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(() => {
  document.body.innerHTML = '<div id="fileTreeHost"></div>';
  setLocalServerAvailable(true);
  listed = [];
  panel.patchFilePanelState({ expandedDirs: [], mainFolderCollapsed: undefined } as never);
  folders.resetTreeFoldersForTests();
});
after(() => win.close());

test('the stub speaks the listing format', () => {
  assert.deepEqual(parseListDirectoryResult(listings.src!), { dirs: [], files: ['index.ts'] });
});

test('one folder has no section', async () => {
  open([]);
  await tree.refreshFileTree();
  assert.deepEqual(rows(), ['src', 'package.json']);
  assert.equal(document.querySelectorAll('.file-tree-row--folder, .file-tree-add-folder').length, 0);
});

test('the same file name in two folders has two keys', async () => {
  open([api]);
  panel.patchFilePanelState({ expandedDirs: ['src', API, `${API}/src`] });
  await tree.refreshFileTree();
  assert.deepEqual(rows(), ['.', 'src', 'src/index.ts', 'package.json', API, `${API}/src`, `${API}/src/index.ts`]);
  const sections = [...document.querySelectorAll('.file-tree-row--folder')];
  assert.deepEqual(sections.map((row) => row.getAttribute('aria-level')), ['1', '1']);
  assert.deepEqual(sections.map((row) => row.getAttribute('aria-expanded')), ['true', 'true']);
  assert.equal(document.querySelector(`[data-path="${API}/src/index.ts"]`)?.getAttribute('aria-level'), '3');
});

test('closing the main section is remembered and leaves the other open', async () => {
  open([api]);
  panel.patchFilePanelState({ expandedDirs: [API] });
  await tree.refreshFileTree();
  document.querySelector<HTMLElement>('[data-path="."]')!.click();
  await settle();
  assert.deepEqual(rows(), ['.', API, `${API}/src`]);
  assert.equal(panel.getFilePanelState().mainFolderCollapsed, true);
});

test('sections are never part of a selection', async () => {
  open([api]);
  panel.patchFilePanelState({ expandedDirs: [API] });
  await tree.refreshFileTree();
  assert.deepEqual(selection.visibleTreeRowEntries().map((entry) => entry.path), ['src', 'package.json', `${API}/src`]);
  assert.deepEqual(selection.visibleTreeRowEntries({ folders: true }).map((entry) => entry.path), ['.', 'src', 'package.json', API, `${API}/src`]);
});

test('a missing folder says so, is not read, and leaves the rest alone', async () => {
  open([{ ...api, exists: false }]);
  panel.patchFilePanelState({ expandedDirs: [API] });
  await tree.refreshFileTree();
  assert.deepEqual(rows(), ['.', 'src', 'package.json', API]);
  assert.match(document.querySelector(`[data-path="${API}"]`)!.textContent!, /Not found.*Locate/);
  assert.equal(listed.includes(API), false);
});

test('a removed folder leaves nothing expanded behind', async () => {
  open([api]);
  panel.patchFilePanelState({ expandedDirs: ['src', API, `${API}/src`] });
  await tree.refreshFileTree();
  open([]);
  await tree.syncFileTreeFolders();
  assert.deepEqual(panel.getFilePanelState().expandedDirs, ['src']);
  assert.deepEqual(rows(), ['src', 'src/index.ts', 'package.json']);
});

test('tool paths become tree paths in every spelling', () => {
  open([api]);
  for (const path of ['@api/src/index.ts', 'd:\\code\\api\\src\\index.ts', `${API}/src/index.ts`]) {
    assert.equal(folders.treePathFromTool(path), `${API}/src/index.ts`);
  }
  assert.equal(folders.treePathFromTool('C:\\work\\web\\src\\index.ts'), 'src/index.ts');
  assert.equal(folders.treePathFromTool('src/index.ts'), 'src/index.ts');
  assert.equal(folders.treePathFromTool('@types/node.d.ts'), '@types/node.d.ts');
  assert.equal(folders.addedFolderRootFor(`${API}/src/index.ts`), 'D:\\code\\api');
  assert.equal(folders.addedFolderRootFor('src/index.ts'), undefined);
});
