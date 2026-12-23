import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { resetFilePanelStateForTests } from '../../src/state/file-panel.ts';
import {
  getActiveViewerTab,
  onViewerTabStoreChange,
  openViewerTab,
  resetViewerTabStoreForTests,
  snapshotViewerTabEditorContent,
} from '../../src/ui/file-viewer-tab-store.ts';
import { bindMarkdownWorkspace, decorateRenderedMarkdown, resetMarkdownLinkRoutingForTests } from '../../src/markdown/links.ts';
import { resetToastsForTests } from '../../src/ui/toast.ts';
import { listPreviewTabs, resetPreviewTabStoreForTests } from '../../src/ui/preview-tab-store.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';

mock.module('../../src/ui/file-layout.ts', { namedExports: {
  showViewerSplit() {}, hideViewerSplit() {}, hideViewerPaneDom() {}, isMobileLayout: () => false,
} });

let win: Window;
beforeEach(async () => {
  win = new Window({ url: 'http://localhost:9473/#/app/code/chat' });
  installHappyDomGlobals(win);
  resetFilePanelStateForTests();
  resetViewerTabStoreForTests();
  resetPreviewTabStoreForTests();
  resetMarkdownLinkRoutingForTests();
  await import('../../src/ui/file-viewer.ts');
});
afterEach(async () => {
  resetToastsForTests();
  await teardownHappyDomAsync(win);
  resetMarkdownLinkRoutingForTests();
  resetViewerTabStoreForTests();
  resetPreviewTabStoreForTests();
  resetWorkspaceStateForTests();
  resetFilePanelStateForTests();
});

async function renderReference(markup: string, source?: {
  path?: string;
  workspaceRoot: string;
}): Promise<HTMLAnchorElement> {
  const row = document.createElement('div');
  row.className = 'msg assistant';
  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble msg-bubble--md';
  if (source) {
    if (source.path) bubble.dataset.mdSourcePath = source.path;
    bindMarkdownWorkspace(row, source.workspaceRoot);
  }
  row.appendChild(bubble);
  document.body.appendChild(row);
  bubble.innerHTML = markup;
  decorateRenderedMarkdown(bubble);
  const anchor = bubble.querySelector<HTMLAnchorElement>('a[href]');
  assert.ok(anchor, 'Markdown rendered a clickable reference');
  return anchor;
}

async function activateReference(...args: Parameters<typeof renderReference>): Promise<void> {
  const anchor = await renderReference(...args);
  let unsubscribe = () => {};
  let timeout: ReturnType<typeof setTimeout>;
  const opened = new Promise<void>((resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('File reference did not open a viewer tab')), 3000);
    unsubscribe = onViewerTabStoreChange(resolve);
  });
  try {
    anchor.click();
    await opened;
    // Let the viewer finish adopting and rendering the opened tab.
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    clearTimeout(timeout!);
    unsubscribe();
  }
  assert.equal(window.location.hash, '#/app/code/chat');
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !predicate(); i++) await delay(10);
  assert.ok(predicate());
}

for (const [path, reference] of [
  ['docs/README.md', '<code>docs/README.md:1</code>'],
  ['docs/development/agents.md', '<a href="docs/development/agents.md:1-3">Setup</a>'],
  ['README.md', '<a href="README.md#L1-L3">README</a>'],
  ['docs/guide.MARKDOWN', '<code>docs/guide.MARKDOWN:1</code>'],
  ['documentation/plans/build.md', '<code>documentation/plans/build.md:1</code>'],
] as const) {
  test(`${path} reference opens a new tab in Markdown preview`, async () => {
    await activateReference(reference);
    const tab = getActiveViewerTab();
    assert.equal(tab?.path, path);
    assert.equal(tab?.viewMode, 'markdown-preview');
    assert.equal(tab?.pendingInitialLineRange, null);
  });
}

for (const href of ['docs/README.md', 'docs/README.md:1', 'docs/README.md#install']) {
  test(`${href} switches an existing editor to preview and preserves unsaved edits`, async () => {
    const path = 'docs/README.md';
    await openViewerTab(path, { asCode: true, content: '# Install\n\nSaved content' });
    snapshotViewerTabEditorContent(path, '# Install\n\nUnsaved changes', true);
    await activateReference(`<a href="${href}">Read documentation</a>`);
    const tab = getActiveViewerTab();
    assert.equal(tab?.viewMode, 'markdown-preview');
    assert.equal(tab?.cachedEditorContent, '# Install\n\nUnsaved changes');
    assert.equal(tab?.isDirty, true);
  });
}

test('source file references still open the editor at the requested lines', async () => {
  await activateReference('<code>src/main.ts:10-12</code>');
  const tab = getActiveViewerTab();
  assert.equal(tab?.path, 'src/main.ts');
  assert.equal(tab?.viewMode, 'editor');
  assert.deepEqual(tab?.pendingInitialLineRange, { startLine: 10, endLine: 12 });
});

test('a relative link inside a worktree Markdown preview stays in that worktree', async () => {
  const workspaceRoot = 'C:/project/.worktrees/task';
  await activateReference('<a href="../overview.md">Overview</a>', {
    path: workspaceRoot + '/docs/guides/guide.md',
    workspaceRoot,
  });
  const tab = getActiveViewerTab();
  assert.equal(tab?.workspaceRoot, workspaceRoot);
  assert.equal(tab?.path, workspaceRoot + '/docs/overview.md');
});

const checkout = 'C:/project/.worktrees/task';

const previewSources = () => listPreviewTabs().map(tab => tab.source).filter(Boolean);

for (const markup of [
  '<a href="site/index.html">Landing page</a>',
  '<code>site/index.html</code>',
  '<a href="C:/project/.worktrees/task/site/index.html#pricing">Pricing</a>',
]) {
  test(`an assistant index.html link renders in the browser from the chat checkout: ${markup}`, async () => {
    const anchor = await renderReference(markup, { workspaceRoot: checkout });
    anchor.click();
    await waitFor(() => previewSources().length > 0);
    assert.deepEqual(previewSources(), [{ kind: 'workspace', path: 'site/index.html', workspaceRoot: checkout }]);
    assert.equal(getActiveViewerTab(), null);
  });
}

test('a bare index.html link renders the unique match in the chat checkout', async t => {
  t.mock.method(globalThis, 'fetch', async (input: string) => String(input) === '/api/tools/workspace-files'
    ? Response.json({ result: 'Error: ENOENT: no such file or directory' })
    : Response.json({ files: ['site/index.html'] }));
  const anchor = await renderReference('<code>index.html</code>', { workspaceRoot: checkout });
  anchor.click();
  await waitFor(() => previewSources().length > 0);
  assert.deepEqual(previewSources(), [{ kind: 'workspace', path: 'site/index.html', workspaceRoot: checkout }]);
});

test('an index.html link in an added folder renders from that folder', async () => {
  setWorkspaceFromServer({ path: 'C:/project', label: 'Project', isDefault: false, folders: [
    { id: '.', name: 'project', path: 'C:/project', isMain: true },
    { id: 'web', name: 'web', path: 'D:/web', isMain: false },
  ] } as Parameters<typeof setWorkspaceFromServer>[0]);
  const anchor = await renderReference('<a href="/D:/web/site/index.html">Site</a>', { workspaceRoot: 'C:/project' });
  anchor.click();
  await waitFor(() => previewSources().length > 0);
  assert.deepEqual(previewSources(), [{ kind: 'workspace', path: 'site/index.html', workspaceRoot: 'D:/web' }]);
});

for (const href of ['site/index.html#L3-L5', 'dist/index.html', '.cache/index.html', 'src/card.component.html']) {
  test(`${href} still opens as source`, async () => {
    await activateReference(`<a href="${href}">Source</a>`, { workspaceRoot: checkout });
    assert.equal(getActiveViewerTab()?.path, `${checkout}/${href.split('#')[0]}`);
    assert.deepEqual(previewSources(), []);
  });
}

const screenshotName = 'before-detail-ordered.png';
const screenshotPath = 'docs/review-shots/purchasing/' + screenshotName;

test('an absolute Windows reference opens in the chat checkout at the requested lines', async () => {
  await activateReference('<a href="/c:/project/.worktrees/task/src/main.ts#L10-L12">Change</a>', {
    workspaceRoot: checkout,
  });
  const tab = getActiveViewerTab();
  assert.equal(tab?.path, checkout + '/src/main.ts');
  assert.deepEqual(tab?.pendingInitialLineRange, { startLine: 10, endLine: 12 });
});

for (const result of ['Error: ENOENT: no such file or directory', 'type: file', 'Error: Permission denied']) {
  test(`a basename link uses the chat checkout (metadata: ${result})`, async t => {
    let indexRequests = 0;
    const missing = result.startsWith('Error: ENOENT');
    if (missing) document.body.innerHTML = '<div id="fileViewerHost"></div>';
    t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, window.location.origin);
      if (url.pathname === '/api/tools/workspace-files') {
        assert.deepEqual(JSON.parse(String(init?.body)), {
          name: 'get_file_metadata', args: { path: screenshotName }, workspaceRoot: checkout,
        });
        return Response.json({ result });
      }
      assert.equal(url.pathname, '/api/brain/code/files');
      assert.equal(url.searchParams.get('workspaceRoot'), checkout);
      indexRequests++;
      return Response.json({ files: [screenshotPath] });
    });
    await activateReference('Screenshots in <code>docs/review-shots/purchasing/</code>: <code>before-detail-ordered.png</code>', {
      workspaceRoot: checkout,
    });
    assert.equal(indexRequests, missing ? 1 : 0);
    assert.equal(getActiveViewerTab()?.path, checkout + '/' + (missing ? screenshotPath : screenshotName));
    assert.equal(getActiveViewerTab()?.workspaceRoot, checkout);
    if (missing) {
      const src = new URL(document.querySelector<HTMLImageElement>('#fileViewerHost img')!.src);
      assert.equal(src.pathname, '/api/preview/file/' + screenshotPath);
      assert.equal(src.searchParams.get('workspaceRoot'), checkout);
    }
  });
}

test('chat file context actions preserve the checkout and line range without opening on right-click', async () => {
  const anchor = await renderReference('<code>src/main.ts:10-12</code>', { workspaceRoot: checkout });
  const menu = new win.MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true });
  anchor.querySelector('code')!.dispatchEvent(menu as unknown as MouseEvent);
  assert.ok(menu.defaultPrevented);
  await waitFor(() => document.querySelector('[role="menu"]') !== null);
  assert.equal(getActiveViewerTab() ?? null, null);
  assert.deepEqual([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(el => el.dataset.id),
    ['open', 'reveal', 'copy-path']);
  document.querySelector<HTMLButtonElement>('[data-id="open"]')!.click();
  await waitFor(() => !!getActiveViewerTab());
  assert.equal(getActiveViewerTab()?.workspaceRoot, checkout);
  assert.deepEqual(getActiveViewerTab()?.pendingInitialLineRange, { startLine: 10, endLine: 12 });
});

test('non-file links keep their context menus', async () => {
  for (const href of ['https://example.com/download.exe', '#heading', '../outside.exe', 'file:///setup.exe']) {
    const anchor = await renderReference(`<a href="${href}">link</a>`);
    const menu = new win.MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true });
    anchor.dispatchEvent(menu as unknown as MouseEvent);
    assert.equal(menu.defaultPrevented, false, href);
  }
});

test('installer links open metadata only, not a browser URL, shell, or text buffer', async t => {
  document.body.innerHTML = '<div id="fileViewerHost"></div>';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    calls.push(String(input));
    assert.deepEqual(JSON.parse(String(init?.body)), {
      name: 'get_file_metadata', args: { path: checkout + '/release/Minnow Setup.exe' }, workspaceRoot: checkout,
    });
    return Response.json({ result: 'type: file\nsize: 308281344 bytes' });
  });
  await activateReference('<code>release/Minnow Setup.exe</code>', { workspaceRoot: checkout });
  await waitFor(() => getActiveViewerTab()?.viewMode === 'binary');
  assert.deepEqual(calls, ['/api/tools/workspace-files']);
  assert.ok(getActiveViewerTab()?.readOnlyExcerpt);
  assert.equal(document.querySelector('.cm-editor'), null);
});

test('an ambiguous basename link asks for the full path instead of opening an arbitrary match', async t => {
  t.mock.method(globalThis, 'fetch', async (input: string) =>
    input === '/api/tools/workspace-files'
      ? Response.json({ result: 'Error: ENOENT: no such file or directory' })
      : Response.json({ files: [screenshotPath, 'other/' + screenshotName] }));
  const anchor = await renderReference('<code>before-detail-ordered.png</code>', { workspaceRoot: checkout });
  anchor.click();
  await waitFor(() => /More than one file.*full project-relative path/.test(document.body.textContent ?? ''));
  assert.equal(getActiveViewerTab(), null);
});

test('a missing image link reports a missing file rather than suggesting a restart', async t => {
  document.body.innerHTML = '<div id="fileViewerHost"></div>';
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    assert.equal(url.pathname, '/api/preview/file/' + screenshotPath);
    assert.equal(url.searchParams.get('workspaceRoot'), checkout);
    return new Response(null, { status: 404 });
  });
  await activateReference(`<a href="${screenshotPath}">Screenshot</a>`, { workspaceRoot: checkout });
  const img = document.querySelector('#fileViewerHost img');
  assert.ok(img);
  img.dispatchEvent(new window.Event('error'));
  await waitFor(() => document.querySelector('#fileViewerHost')?.textContent?.includes('File not found in this checkout') === true);
});
