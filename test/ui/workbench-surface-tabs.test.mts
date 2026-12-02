import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Window } from 'happy-dom';

test('files and browser pages retain their content across panel changes on New thread', async () => {
  const win = new Window({ url: 'http://localhost' });
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    localStorage: win.localStorage,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    CustomEvent: win.CustomEvent,
    MutationObserver: win.MutationObserver,
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  });
  const markup = new win.DOMParser().parseFromString(
    readFileSync(new URL('../../index.html', import.meta.url), 'utf8'), 'text/html',
  );
  const stage = document.importNode(markup.getElementById('workspaceSplit')!, true) as HTMLElement;
  stage.querySelector('#mainColumn')!.classList.add('graphite-new-thread');
  Object.defineProperty(stage, 'getClientRects', { value: () => [{}] });
  document.body.append(stage);
  const { createEmptyChatObject, setSessionStateForTests } = await import('../../src/state/sessions');
  const chat = createEmptyChatObject('fixture', '/workspace');
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });

  const { mountSurfacePanels, registerSurface, openSurface, moveActiveSurface, toggleSurfacePanel } =
    await import('../../src/ui/surfaces/surfaces-column');
  const { createWorkbenchContent } = await import('../../src/ui/surfaces/workbench-content');
  const { getViewerTab, openViewerTab, snapshotViewerTabEditorContent } = await import('../../src/ui/file-viewer-tab-store');
  const { showViewerSplit } = await import('../../src/ui/file-layout');
  const { listPreviewTabs, openPreviewTab } = await import('../../src/ui/preview-tab-store');
  const { resetFilePanelStateForTests } = await import('../../src/state/file-panel');
  const { openDevServerScreen, closeDevServerScreen } = await import('../../src/ui/dev-server-screen');
  const { navigateToCodeDevServers } = await import('../../src/os/router');
  const turn = () => new Promise(resolve => setTimeout(resolve, 0));

  try {
    openPreviewTab(null);
    localStorage.setItem(`minnow.graphite.surfaces.v1.thread.${JSON.stringify(['/workspace', chat.id])}`, JSON.stringify({
      open: ['files', 'preview'],
      side: { shown: true, active: 'preview' },
    }));
    registerSurface('files', { render: () => document.getElementById('fileSidebar') });
    mountSurfacePanels(stage, { content: createWorkbenchContent(stage) });
    const side = document.getElementById('surfaceSide')!;
    const bottom = document.getElementById('surfaceBottom')!;
    const selected = (panel: HTMLElement) => panel.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
    const tabs = (panel: HTMLElement) => Array.from(panel.querySelectorAll('[role="tab"]'), node => node.textContent);
    assert.deepEqual(tabs(side), ['Files', 'New browser tab']);
    assert.equal(selected(side), 'New browser tab');
    side.querySelector<HTMLElement>('[aria-label="Close New browser tab"]')!.click();
    await turn();

    await openViewerTab('notes.md', { content: 'saved text', viewMode: 'markdown-preview' });
    showViewerSplit('notes.md');
    await turn();
    assert.deepEqual(tabs(side), ['Files', 'notes.md']);
    assert.equal(selected(side), 'notes.md');
    const viewer = side.querySelector('#fileViewerPane');
    assert.ok(viewer);
    snapshotViewerTabEditorContent('notes.md', 'unsaved text', true);
    await turn();
    assert.equal(side.querySelector('[aria-selected="true"]')?.getAttribute('aria-description'), 'Unsaved changes');

    assert.equal(openSurface('preview', { panel: 'side' }), true);
    await turn();
    assert.deepEqual(tabs(side), ['Files', 'notes.md', 'New browser tab']);
    assert.equal(selected(side), 'New browser tab');
    const preview = side.querySelector('#previewPane');
    assert.ok(preview);
    assert.equal(side.querySelector('.unified-tab-bar'), null);

    moveActiveSurface('side');
    await turn();
    assert.equal(selected(side), 'notes.md');
    assert.equal(selected(bottom), 'New browser tab');
    assert.equal(bottom.querySelector('#previewPane'), preview);
    assert.equal(side.querySelector('#fileViewerPane'), viewer);
    assert.equal(getViewerTab('notes.md')?.cachedEditorContent, 'unsaved text');

    toggleSurfacePanel('bottom');
    toggleSurfacePanel('bottom');
    await turn();
    assert.equal(bottom.querySelector('#previewPane'), preview);
    assert.equal(listPreviewTabs().length, 1);

    bottom.querySelector<HTMLElement>('[aria-label="Close New browser tab"]')!.click();
    await turn();
    assert.equal(listPreviewTabs().length, 0);
    assert.equal(selected(side), 'notes.md');
    assert.equal(document.getElementById('previewPane'), preview);

    const terminal = document.createElement('div');
    registerSurface('terminal', { render: () => terminal });
    assert.equal(openSurface('terminal'), true);
    assert.equal(openSurface('preview', { panel: 'side' }), true);
    await turn();
    const shortcut = new win.KeyboardEvent('keydown', { key: '\\', ctrlKey: true, bubbles: true, cancelable: true });
    side.querySelector('[aria-selected="true"]')!.dispatchEvent(shortcut);
    assert.equal(shortcut.defaultPrevented, true);
    const split = document.getElementById('surfaceSplit')!;
    assert.equal(split.parentElement, side);
    assert.equal(split.hidden, false);
    assert.equal(split.querySelector('#previewPane'), preview);
    assert.equal(side.querySelector('#fileViewerPane'), viewer);
    assert.equal(bottom.contains(terminal), true);

    const divider = split.querySelector('[role="separator"]')!;
    divider.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    assert.equal(divider.getAttribute('aria-valuenow'), '75');
    const savedKey = `minnow.graphite.surfaces.v1.thread.${JSON.stringify(['/workspace', chat.id])}`;
    const saved = JSON.parse(localStorage.getItem(savedKey)!);
    assert.equal(saved.split.dock, 'side');
    assert.equal(saved.split.ratio, 0.75);

    await openViewerTab('other.md', { content: 'other file', viewMode: 'markdown-preview' });
    showViewerSplit('other.md');
    await turn();
    assert.equal(selected(split), 'other.md');
    assert.match(split.querySelector('#fileViewerPaneSecondary')?.textContent ?? '', /other file/);
    assert.equal(side.querySelector('#fileViewerPane'), viewer);

    split.querySelector<HTMLElement>('[data-surface-tab^="preview:"] [role="tab"]')!.click();
    assert.equal(openSurface('preview', { panel: 'side' }), true);
    await turn();
    assert.equal(split.querySelector('#previewPane'), preview);
    assert.ok(side.querySelector(':scope > .graphite-surface-body #previewPaneSecondary'));

    assert.equal(openSurface('preview', { panel: 'bottom' }), true);
    await turn();
    assert.equal(split.querySelector<HTMLElement>('[role="status"]')?.hidden, false);
    split.querySelector<HTMLElement>('[aria-selected="true"]')!.click();
    await turn();
    assert.equal(split.querySelector<HTMLElement>('[role="status"]')?.hidden, true);
    assert.equal(bottom.querySelector<HTMLElement>('[role="status"]')?.hidden, false);

    split.querySelector<HTMLElement>('[aria-label="Close split"]')!.click();
    await turn();
    assert.equal(split.hidden, true);
    assert.equal(side.contains(split), false);
    assert.ok(tabs(side).includes('other.md'));
    assert.equal(getViewerTab('notes.md')?.cachedEditorContent, 'unsaved text');

    const bottomPreview = bottom.querySelector('.graphite-browser-host')!;
    bottom.querySelector<HTMLElement>('[aria-label="Maximize"]')!.click();
    assert.equal(stage.dataset.surfaceMax, 'bottom');
    navigateToCodeDevServers();
    assert.equal(win.location.hash, '#/app/code/dev-server');
    await openDevServerScreen();
    const devServers = stage.querySelector('#devServerScreenRoot')!;
    assert.ok(devServers.querySelector('.dev-server-screen__toolbar'));
    assert.equal(devServers.querySelector('[data-app-titlebar]'), null);
    assert.equal(stage.dataset.surfaceMax, '');
    assert.equal(bottom.querySelector('.graphite-browser-host'), bottomPreview);
    assert.equal(JSON.parse(localStorage.getItem(savedKey)!).maximized, null);

    // Reopening Dev Servers on the same route also restores the dock.
    bottom.querySelector<HTMLElement>('[aria-label="Maximize"]')!.click();
    assert.equal(stage.dataset.surfaceMax, 'bottom');
    await openDevServerScreen();
    assert.equal(stage.dataset.surfaceMax, '');
    assert.equal(stage.querySelector('#devServerScreenRoot'), devServers);
    assert.equal(bottom.querySelector('.graphite-browser-host'), bottomPreview);
  } finally {
    closeDevServerScreen({ skipNavigate: true, restoreChat: false });
    resetFilePanelStateForTests();
    setSessionStateForTests(null);
    await win.happyDOM.close();
  }
});
