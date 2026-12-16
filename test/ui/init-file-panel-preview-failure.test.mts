/**
 * The preview is optional: when it cannot start, the file tree, editor,
 * search and Git controls still wire, once, and the preview is retried.
 */

import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';

let previewFails = true;
let previewStarts = 0;
const bound: string[] = [];

mock.module('../../src/ui/preview-panel.ts', {
  namedExports: {
    initPreviewPanel: async () => {
      previewStarts += 1;
      if (previewFails) throw new Error('preview host unavailable');
    },
  },
});
mock.module('../../src/ui/git-panel.ts', {
  namedExports: { initGitPanel: () => bound.push('git'), syncPanelFromActiveChat: () => undefined },
});
mock.module('../../src/ui/source-control-center-entry.ts', {
  namedExports: { initSourceControlCenter: () => bound.push('scc') },
});

let win: Window;
before(() => {
  win = new Window({ url: 'http://localhost/' });
  installHappyDomGlobals(win);
  globalThis.fetch = (async () => new Response('{}', { status: 503 })) as typeof fetch;
});
after(async () => {
  await teardownHappyDomAsync(win);
});

test('a preview that cannot start leaves core controls wired once and is retried', async () => {
  const panel = await import('../../src/ui/init-file-panel.ts');
  const errors = mock.method(console, 'error', () => undefined);
  await panel.initFilePanel();
  assert.deepEqual(panel.filePanelInitStateForTests(), { coreControlsBound: true, previewInit: 'failed' });
  assert.deepEqual(bound.sort(), ['git', 'scc']);

  await panel.initFilePanel();
  assert.deepEqual(bound.sort(), ['git', 'scc'], 'core listeners bind once');

  previewFails = false;
  const before = previewStarts;
  await panel.retryPreviewPanelInitIfFailed();
  assert.equal(previewStarts, before + 1);
  assert.equal(panel.filePanelInitStateForTests().previewInit, 'ready');
  await panel.retryPreviewPanelInitIfFailed();
  assert.equal(previewStarts, before + 1, 'a started preview is not started again');
  errors.mock.restore();
});
