import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Window } from 'happy-dom';
import { executeServerTool } from '../../server/runtime/tools-middleware.js';
import { onFileSaved } from '../../src/state/preview-events.ts';
import { openViewerTab } from '../../src/ui/file-viewer-tab-store.ts';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';

test('Ctrl+S and the toolbar save a file from the Code editor without SubtleCrypto', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-save-controls-'));
  const file = path.join(dir, 'scratch.txt');
  const win = new Window({ url: 'http://minnow.lan/' });
  const saved: string[] = [];
  const stopListening = onFileSaved((name) => saved.push(name));
  const originalFetch = globalThis.fetch;
  installHappyDomGlobals(win, { fetch: async (url, init) => {
    if (url !== '/api/tools/workspace-files') return new Response(null, { status: 404 });
    const { name, args, workspaceRoot } = JSON.parse(String(init?.body));
    return Response.json(await executeServerTool(name, args, { workspaceRoot }));
  } });
  Object.assign(globalThis, { Window: win.Window, MutationObserver: win.MutationObserver });
  t.mock.getter(globalThis, 'crypto', () => ({ subtle: undefined }) as unknown as Crypto);
  document.body.innerHTML = '<button id="btnFileViewerSave"></button><div id="fileViewerHost"></div>';
  const viewer = await import('../../src/ui/file-viewer.ts');
  const waitFor = async (predicate: () => boolean, message: string) => {
    for (let i = 0; i < 200 && !predicate(); i++) await delay(10);
    assert.ok(predicate(), message);
  };
  try {
    await fs.writeFile(file, '\ufeffbase\r\n');
    const content = await new Response(await fs.readFile(file)).text();
    const opened = await openViewerTab('scratch.txt', { content, workspaceRoot: dir });
    assert.ok(opened);
    viewer.bindFileViewerControls();
    viewer.renderActiveViewerTab();
    await waitFor(() => viewer.getFileViewerEditorView() !== null, 'editor mounted');
    const editor = viewer.getFileViewerEditorView()!;
    const button = document.querySelector<HTMLButtonElement>('#btnFileViewerSave')!;

    editor.dispatch({ changes: { from: 0, to: 4, insert: 'shortcut' } });
    const mac = /Mac/.test(navigator.platform);
    editor.contentDOM.dispatchEvent(new win.KeyboardEvent('keydown', {
      key: 's', ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true,
    }));
    await waitFor(() => saved.length === 1, 'keyboard save completed');
    assert.equal(await fs.readFile(file, 'utf8'), '\ufeffshortcut\r\n');
    assert.equal(opened.tab.isDirty, false);

    editor.dispatch({ changes: { from: 0, to: 8, insert: 'button' } });
    assert.equal(button.disabled, false);
    button.click();
    await waitFor(() => saved.length === 2, 'toolbar save completed');
    assert.equal(await fs.readFile(file, 'utf8'), '\ufeffbutton\r\n');
    assert.equal(opened.tab.isDirty, false);
    assert.equal(button.disabled, true);
  } finally {
    stopListening();
    viewer.closeFileViewerForce();
    globalThis.fetch = originalFetch;
    await teardownHappyDomAsync(win);
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
