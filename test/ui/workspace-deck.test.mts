import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, setupMinimalComposerDom, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { defaultSessionState } from '../../src/config/defaults.ts';
import { applySharedChatFrame, createEmptyChatObject, setSessionStateForTests } from '../../src/state/sessions.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { renderSidebar } from '../../src/ui/sidebar.ts';
import { receiveProjectFiles } from '../../src/ui/project-file-drops.ts';
import { getPendingAttachments } from '../../src/attachments/store.ts';
import { mountWorkspaceDeck, projectHeader, setLayout, syncTabActivity } from '../../src/ui/workspace-deck.ts';
import type { Chat } from '../../src/types.ts';
import { appendWorkspaceAppearance } from '../../src/ui/settings-appearance.ts';
import { rememberFavicon, workspaceGlyph } from '../../src/ui/workspace-icon.ts';

test('file delivery rejects stale, foreign, and inspection-only chat targets, even during navigation', async () => {
  const win = new Window();
  installHappyDomGlobals(win);
  const destination = '/work/Beta';
  Object.assign(win, { minnow: { viewContext: { workspacePath: destination } } });
  const target = createEmptyChatObject('model', destination);
  const foreign = createEmptyChatObject('model', '/work/Alpha');
  const legacy = { ...createEmptyChatObject('model', destination), kind: 'expert' as const };
  const other = createEmptyChatObject('model', destination);
  const state = { ...defaultSessionState(), chats: [target, foreign, legacy, other], activeId: foreign.id };
  setSessionStateForTests(state);
  const delivery = (chatId: string) => receiveProjectFiles({ destination, chatId,
    attachments: [{ name: 'brief.txt', bytes: new TextEncoder().encode('draft') }] });
  try {
    for (const id of ['unavailable', foreign.id, legacy.id]) {
      await assert.rejects(delivery(id), /cannot receive/);
    }
    const stale = delivery(target.id);
    setSessionStateForTests({ ...state, activeId: other.id });
    await assert.rejects(stale, /cannot receive/);
    assert.deepEqual(getPendingAttachments(), []);
  } finally {
    setSessionStateForTests(null);
    await teardownHappyDomAsync(win);
  }
});

test('drag workspace headers and tabs to reorder without changing selection', async () => {
  const win = new Window();
  const original = globalThis.fetch;
  installHappyDomGlobals(win, { fetch: async () => Response.json({}) });
  const paths = ['/work/Alpha', '/work/Beta', '/work/Gamma'];
  const moves: unknown[] = [];
  let publish!: (state: { paths: string[]; active: string; restore: boolean }) => void;
  Object.assign(win, { minnow: { viewContext: { workspacePath: paths[0] }, window: {
    onWorkspaceDeck: (listener: typeof publish) => { publish = listener; },
    workspaceDeck: async (action: { kind: string }) => {
      if (action.kind !== 'list') moves.push(action);
      return { paths, active: paths[0], restore: true };
    },
  } } });
  const bar = document.createElement('div');
  const root = document.createElement('div');
  const list = document.createElement('div');
  root.append(bar, list);
  document.body.append(root);
  const cleanup = mountWorkspaceDeck(bar);
  try {
    await Promise.resolve();
    const headers = paths.map(path => projectHeader(list, path, false));
    list.append(...headers);
    publish({ paths, active: paths[1], restore: true });
    publish({ paths, active: paths[0], restore: true });
    assert.equal(projectHeader(list, paths[0], false), headers[0], 'selection preserves header nodes');
    function drag(source: HTMLElement, target: HTMLElement, edge: string, cancel = false) {
      const dataTransfer = new win.DataTransfer();
      const event = (name: string) => {
        const e = new win.Event(name, { bubbles: true, cancelable: true });
        return Object.defineProperty(e, 'dataTransfer', { value: dataTransfer });
      };
      assert.equal(source.draggable, true);
      source.dispatchEvent(event('dragstart'));
      target.dispatchEvent(event('dragover'));
      assert.equal(target.dataset.dropEdge, edge);
      if (!cancel) target.dispatchEvent(event('drop'));
      source.dispatchEvent(event('dragend'));
      assert.equal(target.dataset.dropEdge, undefined);
    }
    drag(headers[0], headers[1], 'after', true);
    assert.deepEqual(moves, []);
    drag(headers[0], headers[1], 'after');
    setLayout('tabs');
    const tabs = document.querySelectorAll<HTMLElement>('.ws-tab');
    drag(tabs[2], tabs[0], 'before');
    assert.deepEqual(moves, [
      { kind: 'move', path: paths[0], before: paths[2] },
      { kind: 'move', path: paths[2], before: paths[0] },
    ]);
  } finally {
    cleanup();
    globalThis.fetch = original;
    await teardownHappyDomAsync(win);
  }
});

test('Integrated lists only open projects, keeps archive separate and changes layout without losing chats', async () => {
  const win = new Window();
  const original = globalThis.fetch;
  installHappyDomGlobals(win, {fetch:async () => Response.json({})});
  const paths = ['/work/client/projects/website','/work/personal/projects/website'];
  const actions: any[] = [];
  let publish: (state: { paths: string[]; active: string; restore: boolean }) => void;
  Object.assign(win,{minnow:{viewContext:{workspacePath:paths[0]},window:{
    onWorkspaceDeck: (fn: typeof publish) => { publish = fn; },
    workspaceDeck:async (action: any) => { actions.push(action); return { paths, active:paths[0],restore:true }; }
  }}});
  setupMinimalComposerDom(document);
  const list = document.createElement('div');
  list.id = 'chatList';
  const bar = document.createElement('div');
  const root = document.createElement('div');
  root.append(bar,list);
  document.body.append(root);
  setWorkspaceFromServer({ path:paths[0],label:'website',isDefault:false });
  const chats = [...paths,'/work/Closed'].flatMap(path => Array.from({length:8},(_,i) => ({
    ...createEmptyChatObject('model',path), id:path+i, name:path+i,
    composerDraft:'draft', lastMessageAt:i+1, ...(i===0?{archivedAt:5}:{}),
    ...(i===1?{lead:{version:1 as const,projectId:path}}:{})
  })));
  setSessionStateForTests({...defaultSessionState(),chats,activeId:chats[3].id});
  const cleanup = mountWorkspaceDeck(bar);
  const cleanupAppearance = appendWorkspaceAppearance(root);
  try {
    await Promise.resolve();
    renderSidebar();
    assert.equal(list.querySelectorAll('.ws-heading').length,2);
    assert.equal(list.querySelectorAll('.sidebar-lead__row').length,2);
    const labels = ['client/projects/website', 'personal/projects/website'];
    const titles = (selector: string) => Array.from(document.querySelectorAll(selector), row => row.textContent);
    assert.deepEqual(titles('.ws-heading .ws-title'), labels);
    assert.deepEqual(titles('.sidebar-lead__name'), labels);
    assert.equal(list.querySelectorAll('.chat-item-row').length,10);
    assert.equal(list.textContent?.includes('Closed'),false);
    const visible = () => Array.from(list.querySelectorAll<HTMLElement>('.chat-item-row'), row => row.dataset.chatId);
    const before = visible();
    const running = (i: number, time: number) => applySharedChatFrame(chats[i].id, {
      chatCommandVersion: 1, startedByLead: chats[1].id, agentExecution: { executionId: 'e' + i, status: 'running' },
      sidebarActivityAt: i + 1, updatedAt: time, lastMessageAt: time,
    });
    running(2, 100); // Behind Show more.
    running(4, 110);
    renderSidebar();
    assert.deepEqual(visible(), before);
    assert.match(list.querySelector('.sidebar-lead__row')!.textContent, /2 working/);
    applySharedChatFrame(chats[2].id, { sidebarActivityAt: 120, agentExecution: { executionId: 'e2', status: 'completed' } });
    running(4, 130);
    renderSidebar();
    assert.deepEqual(visible(), [chats[2].id, ...before.slice(0, 4), ...before.slice(5)]);
    assert.equal(list.querySelectorAll('.sidebar-lead__row').length, 2);
    list.querySelectorAll<HTMLButtonElement>('.ws-title')[1].click();
    assert.equal(actions.at(-1).path,paths[1]);
    assert.equal(actions.at(-1).app,'code');
    // Any listed project takes a folder from its own menu, not only the one on screen.
    Object.assign(win.HTMLElement.prototype, { showPopover() {}, hidePopover() {} });
    list.querySelectorAll<HTMLButtonElement>('[aria-label^="Workspace actions for"]')[1].click();
    [...document.querySelectorAll<HTMLButtonElement>('.ws-menu button')].find(row => row.textContent === 'Add folder…')!.click();
    assert.deepEqual(actions.at(-1), { kind: 'activate', path: paths[1], task: 'folder', app: 'code' });
    document.querySelector('.ws-menu')!.remove();
    const working = chats[4]!; // Still running after the ordering check above.
    const foldFirst = () => list.querySelector<HTMLButtonElement>('.ws-heading [aria-expanded]')!.click();
    foldFirst();
    renderSidebar();
    assert.equal(list.querySelectorAll('.chat-item-row').length, 6);
    assert.equal(list.querySelector<HTMLElement>('.chat-item-row')!.dataset.chatId, working.id);
    applySharedChatFrame(working.id, { agentExecution: { executionId: 'e4', status: 'completed' } });
    renderSidebar();
    assert.equal(list.querySelectorAll('.chat-item-row').length, 5);
    // A pinned chat stays listed while its project is folded.
    chats[5]!.pinnedAt = 1;
    renderSidebar();
    assert.deepEqual(visible()[0], chats[5]!.id);
    assert.equal(list.querySelectorAll('.chat-item-row').length, 6);
    delete chats[5]!.pinnedAt;
    foldFirst();
    renderSidebar();
    list.querySelector<HTMLButtonElement>('.ws-more')!.click();
    renderSidebar();
    assert.equal(list.querySelectorAll('.chat-item-row').length,11);
    document.querySelector<HTMLButtonElement>('button[data-chat-view="archive"]')!.click();
    assert.ok(list.querySelector('#chatArchiveSearch'));
    assert.equal(list.querySelectorAll('.ws-heading').length,0);
    document.querySelector<HTMLButtonElement>('button[data-chat-view="working"]')!.click();
    const layouts = root.querySelector('[aria-label="Workspace layout"]')!;
    const selected = () => layouts.querySelector('[aria-checked="true"]')?.textContent;
    const restore = root.querySelector<HTMLInputElement>('#restoreWorkspaceViews')!;
    assert.equal(selected(), 'Integrated');
    assert.equal(restore.checked, true);
    const first = layouts.querySelector<HTMLButtonElement>('[data-value="integrated"]')!;
    first.focus();
    first.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    assert.equal(selected(), 'Tabs');
    assert.match(root.querySelector('#workspaceLayoutHint')!.textContent, /own tab/);
    restore.click();
    assert.deepEqual(actions.at(-1), { kind: 'restore', restore: false });
    publish!({ paths, active: paths[0], restore: false });
    assert.equal(restore.checked, false);
    assert.equal(selected(), 'Tabs');
    renderSidebar();
    assert.equal(document.querySelectorAll('.ws-tab').length,2);
    assert.deepEqual(titles('.ws-tab .ws-title > span:last-of-type'), labels);
    assert.ok(document.querySelector('[aria-label="Close personal/projects/website"]'));
    assert.equal(list.querySelectorAll('.ws-heading').length,0);
    assert.equal(list.querySelectorAll('.chat-item-row').length,6);
    setLayout('integrated');
    assert.equal(selected(), 'Integrated');
    assert.equal(restore.checked, false);
    rememberFavicon(paths[0],'data:image/png;base64,AA==');
    for (let redraw = 0; redraw < 2; redraw++) {
      const glyph = workspaceGlyph(paths[0], 'Minnow');
      const image = glyph.querySelector('img')!;
      assert.equal(image.hidden, false);
      assert.equal(glyph.textContent, '');
      image.dispatchEvent(new win.Event('error') as unknown as Event);
      assert.equal(glyph.textContent, 'M');
      assert.equal(glyph.dataset.kind, 'initial');
      assert.equal(glyph.querySelector('img'), null);
    }
    assert.equal(workspaceGlyph(paths[1],'Coltiva').textContent,'C');
    assert.equal(workspaceGlyph(paths[1],'-api service').textContent,'A');
    assert.match(workspaceGlyph(paths[1],'Coltiva').style.getPropertyValue('--ws-tint'), /^var\(--mn-label-[a-z]+\)$/);
    publish!({ paths: [paths[0]], active: paths[0], restore: false });
    renderSidebar();
    assert.deepEqual(titles('.ws-heading .ws-title'), ['website']);
  } finally {
    cleanupAppearance?.();
    cleanup();
    setSessionStateForTests(null);
    resetWorkspaceStateForTests();
    globalThis.fetch = original;
    await teardownHappyDomAsync(win);
  }
});

test('tabs mark only what the sidebar lists', async () => {
  const win = new Window();
  const original = globalThis.fetch;
  installHappyDomGlobals(win, { fetch: async () => Response.json({}) });
  const paths = ['/work/Alpha', '/work/Beta', '/work/Gamma'];
  Object.assign(win, { minnow: { viewContext: { workspacePath: paths[0] }, window: {
    workspaceDeck: async () => ({ paths, active: paths[0], restore: true }),
  } } });
  const bar = document.createElement('div');
  const root = document.createElement('div');
  root.append(bar);
  document.body.append(root);
  const cleanup = mountWorkspaceDeck(bar);
  try {
    await Promise.resolve();
    setLayout('tabs');
    const chat = (path: string, id: string, extra: object = {}) =>
      ({ ...createEmptyChatObject('model', path), id, name: id, ...extra }) as unknown as Chat;
    const marks = () => paths.map(path =>
      document.querySelector<HTMLElement>(`.ws-tab .ws-title[title="${path}"] small`)?.dataset.status ?? '');
    // Nothing here is a row the user can open and find new: the chat on screen,
    // archived chats (and their agents) and automation runs.
    const quiet = [
      chat(paths[0], 'open', { unread: true }),
      chat(paths[1], 'archived', { unread: true, archivedAt: 5 }),
      chat(paths[1], 'archived-agent', { unread: true, agentConversation: { version: 1, childChatId: 'archived-agent', parentChatId: 'archived' } }),
      chat(paths[1], 'automation', { unread: true, automation: { jobId: 'job', runId: 'run' } }),
    ];
    syncTabActivity(quiet, 'open');
    assert.equal(document.querySelectorAll('.ws-tab').length, 3);
    assert.deepEqual(marks(), ['', '', '']);
    syncTabActivity([
      ...quiet,
      chat(paths[0], 'asking', { agentRequestSummary: [{ requestId: 'r', kind: 'question' }] }),
      chat(paths[1], 'running', { agentExecution: { executionId: 'e', status: 'running' } }),
      chat(paths[2], 'replied', { unread: true }),
    ], 'open');
    assert.deepEqual(marks(), ['Needs you', 'Working', 'New reply']);
    assert.equal(document.querySelector('.ws-tab .ws-title[aria-label="Gamma, New reply"]')?.getAttribute('title'), paths[2]);
  } finally {
    cleanup();
    globalThis.fetch = original;
    await teardownHappyDomAsync(win);
  }
});
