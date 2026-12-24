import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Window } from 'happy-dom';
import { getForegroundAppId, launchInstance, resetInstancesForTests, showWorkspaces } from '../../src/os/instances.ts';
import { resetOsRouterForTests } from '../../src/os/router.ts';
import { seedMinimalSession } from './dom-helpers.mts';
import { sessionState } from '../../src/state/sessions.ts';

function setupShellDom() {
  const window = new Window();
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.performance = window.performance;
  globalThis.HTMLElement = window.HTMLElement;
  return window;
}

const { isPageReload } = await import('../../src/boot/page-navigation.ts');

const {
  beginWorkspaceGateForBoot,
  finishWorkspaceGateSwitch,
  isHoldingWorkspaceGateForAppReady,
  isWorkspaceGateOpen,
  markWorkspaceGateOpening,
  mountWorkspaceGateDom,
  onWorkspaceGateChosen,
  openWorkspaceGate,
  revealAppAfterWorkspaceGate,
  resetWorkspaceGateForTests,
  shouldBlockBootOnWorkspaceGate,
  syncWorkspaceGateFromRoute,
} = await import('../../src/os/workspace-gate.ts');

const { resetWorkspaceStateForTests, setWorkspaceFromServer } = await import(
  '../../src/state/workspace.ts'
);

describe('page-navigation', () => {
  test('isPageReload is false without a navigation entry', () => {
    setupShellDom();
    assert.equal(isPageReload(), false);
  });
});

describe('workspace-gate boot', { concurrency: false }, () => {
  test('Switch project opens the switcher in a window that is already on a project', async () => {
    const win = setupShellDom();
    resetWorkspaceGateForTests();
    resetInstancesForTests();
    document.body.innerHTML = '<div id="osStage"><div id="osWorkspaceGate" hidden></div><div id="welcomeView" hidden></div></div>';
    const { destinationCommands } = await import('../../src/ui/shell-commands.ts');
    const command = destinationCommands().find((item) => item.id === 'workspace.switch')!;
    assert.equal(command.available!(), false, 'the folder gate is already the switcher');
    (win as unknown as { minnow: unknown }).minnow = { viewContext: { workspacePath: '/repo/a' } };
    launchInstance('code');
    assert.equal(command.available!(), true);
    await command.run();
    assert.equal(isWorkspaceGateOpen(), true);
    assert.equal(document.getElementById('osWorkspaceGate')!.getAttribute('aria-modal'), 'true');
    assert.equal(getForegroundAppId(), 'code');
    (win as unknown as { minnow: unknown }).minnow = { viewContext: { workspacePath: '/repo/a', appId: 'issues' } };
    assert.equal(command.available!(), false, 'an app window stays on its folder');
    resetWorkspaceGateForTests();
    resetInstancesForTests();
  });

  test('the workspace switcher isolates covered controls and restores its opener on Escape', () => {
    const win = setupShellDom();
    resetWorkspaceGateForTests();
    document.body.innerHTML = `
      <button id="workspace-opener">Workspace</button>
      <div id="osStage">
        <div id="osWorkspaceGate" hidden></div>
        <div id="welcomeView" hidden><button id="open">Open folder</button><details><summary id="sandbox">Sandbox</summary></details></div>
        <div id="osAppsLayer"><button>Capture issue</button></div>
        <div id="inactive" inert></div>
      </div>
      <div id="picker" data-above-shell-overlay hidden></div>`;
    const opener = document.getElementById('workspace-opener')!;
    const gate = document.getElementById('osWorkspaceGate')!;
    const first = document.getElementById('open')!;
    const last = document.getElementById('sandbox')!;
    opener.focus();
    openWorkspaceGate({ switch: true, opener });
    assert.equal(document.activeElement, gate);
    assert.equal(gate.getAttribute('aria-modal'), 'true');
    assert.equal(document.getElementById('osAppsLayer')!.inert, true);
    assert.equal(document.getElementById('picker')!.inert, false);
    last.focus();
    last.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    assert.equal(document.activeElement, first);
    first.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    assert.equal(document.activeElement, last);
    markWorkspaceGateOpening(true);
    last.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(isWorkspaceGateOpen(), true);
    markWorkspaceGateOpening(false);
    last.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(isWorkspaceGateOpen(), false);
    assert.equal(document.activeElement, opener);
    assert.equal(document.getElementById('osAppsLayer')!.inert, false);
    assert.equal(document.getElementById('inactive')!.inert, true);
  });

  test('shouldBlockBootOnWorkspaceGate is false on reload', () => {
    setupShellDom();
    resetWorkspaceGateForTests();
    resetWorkspaceStateForTests();
    setWorkspaceFromServer({
      path: '/projects/app',
      label: 'app',
      isDefault: false,
    });

    performance.getEntriesByType = () => [{ type: 'reload' }];

    assert.equal(shouldBlockBootOnWorkspaceGate(), false);
  });

  test('shouldBlockBootOnWorkspaceGate is true on cold launch', () => {
    setupShellDom();
    resetWorkspaceGateForTests();
    resetWorkspaceStateForTests();
    setWorkspaceFromServer({
      path: '/projects/app',
      label: 'app',
      isDefault: false,
    });

    performance.getEntriesByType = () => [{ type: 'navigate' }];

    assert.equal(shouldBlockBootOnWorkspaceGate(), true);
  });

  test('finishWorkspaceGateSwitch closes an open gate without holding for initApp', async () => {
    const window = setupShellDom();
    resetWorkspaceGateForTests();
    // happy-dom does not pump rAF unless we shim it (finishWorkspaceGateSwitch waits for paint).
    const rafShim = (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    };
    window.requestAnimationFrame = rafShim;
    globalThis.requestAnimationFrame = rafShim;
    window.document.body.innerHTML = `
      <div id="osWorkspaceGate" hidden></div>
      <div id="welcomeView" hidden></div>
    `;
    mountWorkspaceGateDom();
    openWorkspaceGate({ switch: true });
    assert.equal(isWorkspaceGateOpen(), true);
    assert.equal(document.getElementById('osWorkspaceGate')!.classList.contains('mn-occludes-preview'), true);

    await finishWorkspaceGateSwitch();

    assert.equal(isWorkspaceGateOpen(), false);
    assert.equal(document.getElementById('osWorkspaceGate')!.classList.contains('mn-occludes-preview'), false);
    assert.equal(
      document.documentElement.classList.contains('os-workspace-gate-holding'),
      false,
    );
  });

  test('late workspace pick after reload closes without holding for app ready', async () => {
    const window = setupShellDom();
    resetWorkspaceGateForTests();
    const rafShim = (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    };
    window.requestAnimationFrame = rafShim;
    globalThis.requestAnimationFrame = rafShim;
    globalThis.fetch = async () => new Response('{}');
    window.document.body.innerHTML = `
      <div id="osWorkspaceGate" hidden></div>
      <div id="welcomeView" hidden></div>
    `;
    mountWorkspaceGateDom();
    openWorkspaceGate();

    await onWorkspaceGateChosen();

    assert.equal(isHoldingWorkspaceGateForAppReady(), false);
    assert.equal(isWorkspaceGateOpen(), false);
    assert.equal(getForegroundAppId(), 'code');
    assert.equal(window.location.hash, '#/app/code/chat');
  });

  test('cold project pick opens Code under the gate without replacing its saved session', async () => {
    const window = setupShellDom();
    resetWorkspaceGateForTests(); resetInstancesForTests(); resetOsRouterForTests();
    const codeChat = seedMinimalSession('existing-project-chat');
    codeChat.name = 'Work in progress';
    window.requestAnimationFrame = globalThis.requestAnimationFrame = cb => { cb(0); return 1; };
    globalThis.fetch = async () => new Response(JSON.stringify({ path: '/projects/app', label: 'app', isDefault: false }));
    performance.getEntriesByType = () => [{ type: 'navigate' }];
    window.location.hash = '#/workspaces'; showWorkspaces();
    document.body.innerHTML = '<div id="osWorkspaceGate" hidden></div><div id="welcomeView" hidden></div>';
    const gate = await beginWorkspaceGateForBoot();
    assert.ok(gate);
    await onWorkspaceGateChosen(); await gate.whenChosen;
    assert.equal(getForegroundAppId(), 'code');
    assert.equal(window.location.hash, '#/app/code/chat');
    assert.equal(isHoldingWorkspaceGateForAppReady(), true);
    assert.equal(sessionState.activeId, codeChat.id);
    assert.deepEqual(sessionState.chats, [codeChat]);
    await revealAppAfterWorkspaceGate();
    assert.equal(isWorkspaceGateOpen(), false);
    resetInstancesForTests(); resetOsRouterForTests();
  });

  test('leaving the cold picker by route with a current workspace still releases boot', async () => {
    const window = setupShellDom();
    resetWorkspaceGateForTests(); resetInstancesForTests(); resetOsRouterForTests();
    window.requestAnimationFrame = globalThis.requestAnimationFrame = cb => { cb(0); return 1; };
    globalThis.fetch = async () => new Response(JSON.stringify({ path: '/projects/app', label: 'app', isDefault: false }));
    performance.getEntriesByType = () => [{ type: 'navigate' }];
    window.location.hash = '#/workspaces'; showWorkspaces();
    document.body.innerHTML = '<div id="osWorkspaceGate" hidden></div><div id="welcomeView" hidden></div>';
    const gate = await beginWorkspaceGateForBoot();
    assert.ok(gate);
    // Back or a typed hash: the shell routes to Issues without a pick.
    window.location.hash = '#/app/issues'; launchInstance('issues');
    syncWorkspaceGateFromRoute();
    let released = false;
    await Promise.race([gate.whenChosen.then(() => { released = true; }), new Promise(resolve => setTimeout(resolve, 50))]);
    assert.equal(released, true, 'initApp must not wait forever behind a closed gate');
    assert.equal(isHoldingWorkspaceGateForAppReady(), true);
    assert.equal(window.location.hash, '#/app/issues');
    await revealAppAfterWorkspaceGate();
    assert.equal(isWorkspaceGateOpen(), false);
    resetInstancesForTests(); resetOsRouterForTests();
  });

  test('leaving the cold picker by route without a workspace returns to the picker', async () => {
    const window = setupShellDom();
    resetWorkspaceGateForTests(); resetInstancesForTests(); resetOsRouterForTests(); resetWorkspaceStateForTests();
    globalThis.fetch = async () => new Response('{}');
    performance.getEntriesByType = () => [{ type: 'navigate' }];
    window.location.hash = '#/workspaces'; showWorkspaces();
    document.body.innerHTML = '<div id="osWorkspaceGate" hidden></div><div id="welcomeView" hidden></div>';
    const gate = await beginWorkspaceGateForBoot();
    assert.ok(gate);
    window.location.hash = '#/app/code/chat'; launchInstance('code');
    syncWorkspaceGateFromRoute();
    assert.equal(window.location.hash, '#/workspaces');
    assert.equal(isWorkspaceGateOpen(), true);
    assert.equal(isHoldingWorkspaceGateForAppReady(), false);
    resetInstancesForTests(); resetOsRouterForTests();
  });

  test('switching project from Issues returns to Code without starting another chat', async () => {
    const window = setupShellDom();
    resetWorkspaceGateForTests(); resetInstancesForTests(); resetOsRouterForTests();
    const codeChat = seedMinimalSession('existing-project-chat');
    window.requestAnimationFrame = globalThis.requestAnimationFrame = cb => { cb(0); return 1; };
    globalThis.fetch = async () => new Response('{}');
    document.body.innerHTML = '<div id="osWorkspaceGate" hidden></div><div id="welcomeView" hidden></div>';
    launchInstance('issues'); window.location.hash = '#/app/issues';
    openWorkspaceGate({ switch: true });
    await onWorkspaceGateChosen();
    assert.equal(getForegroundAppId(), 'code');
    assert.equal(window.location.hash, '#/app/code/chat');
    assert.equal(isWorkspaceGateOpen(), false);
    assert.equal(isHoldingWorkspaceGateForAppReady(), false);
    assert.equal(sessionState.activeId, codeChat.id);
    assert.deepEqual(sessionState.chats, [codeChat]);
    resetInstancesForTests(); resetOsRouterForTests();
  });
});
