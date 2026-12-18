import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Window } from 'happy-dom';
import { executeServerTool } from '../../server/runtime/tools-middleware.js';
import { getViewerTab, openViewerTab } from '../../src/ui/file-viewer-tab-store.ts';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';

test('the editor opens non-UTF-8 files read-only and never saves over them', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-viewer-encoding-'));
  const files: Record<string, Buffer> = {
    'latin1.txt': Buffer.from('café crème\n', 'latin1'),
    'utf16.txt': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('wörld\r\n', 'utf16le')]),
    'utf8.txt': Buffer.from('café ✓\n', 'utf8'),
  };
  for (const [name, bytes] of Object.entries(files)) await fs.writeFile(path.join(dir, name), bytes);

  const win = new Window({ url: 'http://minnow.lan/' });
  const originalFetch = globalThis.fetch;
  installHappyDomGlobals(win, { fetch: async (url, init) => {
    const href = String(url);
    if (href === '/api/tools/workspace-files') {
      const { name, args, workspaceRoot } = JSON.parse(String(init?.body));
      return Response.json(await executeServerTool(name, args, { workspaceRoot }));
    }
    const preview = /\/api\/preview\/file\/([^?]+)\?/.exec(href);
    if (preview) return new Response(await fs.readFile(path.join(dir, decodeURIComponent(preview[1]!))));
    return new Response(null, { status: 404 });
  } });
  Object.assign(globalThis, { Window: win.Window, MutationObserver: win.MutationObserver });
  document.body.innerHTML = '<button id="btnFileViewerSave"></button><div id="fileViewerHost"></div>';
  const viewer = await import('../../src/ui/file-viewer.ts');
  const load = async (name: string) => {
    assert.ok(await openViewerTab(name, { workspaceRoot: dir }));
    await viewer.ensureViewerTabLoaded(name);
    const tab = getViewerTab(name)!;
    assert.equal(tab.loadStatus, 'ready', `${name}: ${tab.loadError ?? ''}`);
    return tab;
  };
  try {
    for (const [name, shown, label] of [
      ['latin1.txt', 'café crème\n', /legacy 8-bit encoding \(probably Latin-1 or Windows-1252\)/],
      ['utf16.txt', 'wörld\n', /UTF-16 LE text/],
    ] as const) {
      const tab = await load(name);
      assert.equal(tab.readOnlyExcerpt, true, name);
      assert.match(tab.readOnlyBannerText ?? '', label);
      assert.match(tab.readOnlyBannerText ?? '', /not UTF-8, and saving it from here would damage it/);
      // Shown readably, but only for reading.
      assert.equal(tab.originalContent, shown);
      tab.cachedEditorContent = 'edited';
      tab.isDirty = true;
      assert.equal(await viewer.saveViewerTabByPath(name), false);
      assert.deepEqual(await fs.readFile(path.join(dir, name)), files[name]);
    }

    const tab = await load('utf8.txt');
    assert.equal(tab.readOnlyExcerpt, false);
    assert.equal(tab.readOnlyBannerText, null);
    assert.equal(tab.originalContent, 'café ✓\n');
    const mounted = () => viewer.getFileViewerEditorView()?.state.doc.toString() === tab.originalContent;
    for (let i = 0; i < 200 && !mounted(); i++) await delay(10);
    assert.ok(mounted(), 'editor mounted for the UTF-8 file');
    const editor = viewer.getFileViewerEditorView()!;
    editor.dispatch({ changes: { from: 0, to: 4, insert: 'naïve' } });
    assert.equal(await viewer.saveViewerTabByPath('utf8.txt'), true);
    assert.equal(await fs.readFile(path.join(dir, 'utf8.txt'), 'utf8'), 'naïve ✓\n');
  } finally {
    viewer.closeFileViewerForce();
    globalThis.fetch = originalFetch;
    await teardownHappyDomAsync(win);
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
