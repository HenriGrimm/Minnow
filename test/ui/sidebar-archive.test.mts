import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { installFetchAuth } from '../../src/api/install-fetch-auth.ts';
import { sendRemoteChatCommand } from '../../src/chat/remote-chat-client.ts';
import { mountWorkspaceDeck } from '../../src/ui/workspace-deck.ts';
import { installHappyDomGlobals, setupMinimalComposerDom, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { defaultSessionState } from '../../src/config/defaults.ts';
import { setChatArchived } from '../../src/state/chat-archive.ts';
import {
  createEmptyChatObject, flushScheduledSessionSaveForTests, getSessionDirtyTrackingForTests,
  parseSessionStateFromJson, sessionState, setSessionStateForTests,
} from '../../src/state/sessions.ts';
import { isEphemeralEmptyChat, pruneEphemeralEmptyChats } from '../../src/state/session-workspace-scope.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { createChatWithMode, renderSidebar, setChatsArchivedWithUndo } from '../../src/ui/sidebar.ts';
import { beginFirstMessageSubmission, acceptFirstMessageSubmission, finishFirstMessageSubmission } from '../../src/chat/first-message-submission.ts';
import type { Chat } from '../../src/types.ts';

const WS = 'C:/workspace/archive';
let win: Window;
const originalFetch = globalThis.fetch;

function setup(chats: Chat[]): HTMLElement {
  win = new Window();
  installHappyDomGlobals(win, { fetch: async () => Response.json({}) });
  setupMinimalComposerDom(document);
  const list = document.createElement('div');
  list.id = 'chatList';
  document.body.appendChild(list);
  setWorkspaceFromServer({ path: WS, label: 'Archive tests', isDefault: false });
  setSessionStateForTests({ ...defaultSessionState(), chats, activeId: chats[0]?.id });
  renderSidebar();
  return list;
}

function chat(id: string, workspace = WS): Chat {
  const value = createEmptyChatObject('model', workspace);
  value.id = id;
  value.name = id;
  value.history = [{ role: 'user', content: `Message in ${id}` }];
  value.updatedAt = 10;
  value.lastMessageAt = 5;
  return value;
}

function ids(list: HTMLElement): string[] {
  return [...list.querySelectorAll<HTMLElement>('[data-chat-id]')].map(row => row.dataset.chatId!);
}

function view(name: 'working' | 'archive'): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(`#chatListViews [data-chat-view="${name}"]`)!;
}

function menuAction(id: string, label: string): void {
  const row = document.querySelector<HTMLElement>(`[data-chat-id="${id}"]`)!;
  row.dispatchEvent(new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  const action = [...document.querySelectorAll<HTMLButtonElement>('#chatItemContextMenu button')]
    .find(button => button.textContent === label);
  assert.ok(action, `Expected ${label}`);
  action.click();
}

afterEach(async () => {
  flushScheduledSessionSaveForTests();
  await teardownHappyDomAsync(win);
  setSessionStateForTests(null);
  resetWorkspaceStateForTests();
  globalThis.fetch = originalFetch;
});

test('archiving a long chat title shows a short confirmation with Undo', () => {
  const value = chat('A very long chat title that should not appear in the archive confirmation');
  const list = setup([value]);
  setChatsArchivedWithUndo([value], true);
  assert.equal(document.querySelector('.chat-list-toast__text')?.textContent, 'Chat archived.');
  assert.equal(document.getElementById('chatListToast')?.parentElement?.id, 'chatListViews',
    'toast is anchored inside the view bar, not a flex sibling in the footer');
  assert.equal(ids(list).includes(value.id), false);
  document.querySelector<HTMLButtonElement>('.chat-list-toast__undo')!.click();
  assert.ok(ids(list).includes(value.id));
});

test('a new chat stays in the list when left before acknowledgement or the first response', () => {
  const other = chat('other');
  const sending = createEmptyChatObject('model', WS);
  sending.id = 'sending';
  sending.chatCommandVersion = 1;
  const list = setup([other, sending]);
  assert.equal(ids(list).includes(sending.id), false);

  sessionState!.activeId = sending.id;
  beginFirstMessageSubmission(sending, { id: 'submission', text: 'First message', createdAt: 1 });
  assert.ok(ids(list).includes(sending.id), 'submission refreshes the list immediately');
  sessionState!.activeId = other.id;
  renderSidebar();
  pruneEphemeralEmptyChats(sessionState!, other.id);
  assert.ok(ids(list).includes(sending.id), 'navigation keeps the sending row');
  assert.ok(sessionState!.chats.includes(sending));

  acceptFirstMessageSubmission(sending, 'submission', 'command', 'running');
  finishFirstMessageSubmission(sending, 'submission');
  assert.ok(ids(list).includes(sending.id), 'acknowledgement does not hide the row');
  sending.agentExecution = { executionId: 'execution', commandId: 'command', status: 'running' };
  renderSidebar();
  assert.ok(ids(list).includes(sending.id), 'background activity needs no transcript');
  sending.history.push({ role: 'user', content: 'First message', commandId: 'command' });
  sending.agentExecution.status = 'completed';
  renderSidebar();
  assert.ok(ids(list).includes(sending.id), 'the transcript keeps the settled row');
});

test('a rejected attachment-only first send removes its temporary list row', () => {
  const other = chat('other');
  const sending = createEmptyChatObject('model', WS);
  const list = setup([other, sending]);
  beginFirstMessageSubmission(sending, { id: 'submission', text: '', createdAt: 1,
    images: [{ name: 'screen.png', dataUrl: 'data:image/png;base64,YQ==' }] });
  assert.ok(ids(list).includes(sending.id));
  finishFirstMessageSubmission(sending, 'submission');
  assert.equal(ids(list).includes(sending.id), false);
});

test('bottom views count the current workspace and Unassigned, including legacy chats and excluding other workspaces', () => {
  const working = chat('working');
  const archived = chat('archived'); archived.archivedAt = 100;
  const unassigned = chat('legacy', ''); unassigned.archivedAt = 200;
  const elsewhere = chat('elsewhere', 'C:/different'); elsewhere.archivedAt = 300;
  const board = chat('board'); board.boardGroupId = 'board'; board.archivedAt = 400;
  const list = setup([working, archived, unassigned, elsewhere, board]);
  assert.deepEqual(ids(list), ['working']);
  assert.equal(view('working').getAttribute('aria-label'), 'Working (1)');
  assert.equal(view('archive').getAttribute('aria-label'), 'Archive (3)');
  assert.equal(list.nextElementSibling?.id, 'chatListViews');
  view('archive').click();
  assert.deepEqual(ids(list), ['board', 'legacy', 'archived']);
  assert.equal(view('archive').getAttribute('aria-pressed'), 'true');
  assert.equal(list.getAttribute('aria-label'), 'Archived chats');
  renderSidebar();
  assert.equal(document.querySelectorAll('#chatListViews').length, 1);
  assert.deepEqual(ids(list), ['board', 'legacy', 'archived']);
});

test('right-click archive and restore preserve transcript, active chat, pin, group and activity across reload', () => {
  const value = chat('pinned');
  value.pinnedAt = 30; value.groupId = 'sprint'; value.worktreeRoot = 'C:/trees/sprint';
  const list = setup([value]);
  sessionState!.groups = [{ id: 'sprint', name: 'Sprint', workspacePath: WS, order: 0, createdAt: 1, collapsed: false }];
  const transcript = value.history;
  menuAction(value.id, 'Archive chat');
  assert.ok(value.archivedAt! > 0);
  assert.equal(value.history, transcript);
  assert.equal(sessionState!.activeId, value.id);
  assert.equal(value.updatedAt, 10);
  assert.equal(value.lastMessageAt, 5);
  assert.equal(value.pinnedAt, 30);
  assert.equal(value.groupId, 'sprint');
  assert.equal(value.worktreeRoot, 'C:/trees/sprint');
  assert.ok(getSessionDirtyTrackingForTests().dirtyChatIds.includes(value.id));
  assert.deepEqual(ids(list), []);
  assert.equal(view('working').getAttribute('aria-label'), 'Working (0)');

  const restored = parseSessionStateFromJson(JSON.parse(JSON.stringify(sessionState)));
  setSessionStateForTests(restored);
  view('archive').click();
  assert.deepEqual(ids(list), [value.id]);
  assert.equal(restored.chats[0].archivedAt, value.archivedAt);
  menuAction(value.id, 'Restore chat');
  assert.deepEqual(ids(list), []);
  assert.match(list.textContent!, /No archived chats/);
  assert.equal(restored.chats[0].archivedAt, undefined);
  view('working').click();
  assert.deepEqual(ids(list), [value.id]);
  assert.ok(list.querySelector('[data-section="pinned"]'));
});

test('group members move out of Working and return to their group', () => {
  const value = chat('grouped'); value.groupId = 'sprint';
  const list = setup([value]);
  sessionState!.groups = [{ id: 'sprint', name: 'Sprint', workspacePath: WS, order: 0, createdAt: 1, collapsed: false }];
  renderSidebar();
  assert.ok(list.querySelector('.chat-group-members [data-chat-id="grouped"]'));
  menuAction(value.id, 'Archive chat');
  assert.deepEqual(ids(list), []);
  view('archive').click();
  assert.deepEqual(ids(list), ['grouped']);
  assert.equal(list.querySelector('.chat-group-header'), null);
  menuAction(value.id, 'Restore chat');
  view('working').click();
  assert.ok(list.querySelector('.chat-group-members [data-chat-id="grouped"]'));
});

test('multi-selection can archive and restore chats together', () => {
  const list = setup([chat('one'), chat('two')]);
  for (const row of list.querySelectorAll<HTMLElement>('[data-chat-id]')) {
    row.dispatchEvent(new win.MouseEvent('click', { bubbles: true, ctrlKey: true }));
  }
  menuAction('one', 'Archive 2 chats');
  assert.deepEqual(ids(list), []);
  view('archive').click();
  for (const row of list.querySelectorAll<HTMLElement>('[data-chat-id]')) {
    row.dispatchEvent(new win.MouseEvent('click', { bubbles: true, ctrlKey: true }));
  }
  menuAction('one', 'Restore 2 chats');
  assert.deepEqual(ids(list), []);
  view('working').click();
  assert.deepEqual(ids(list), ['one', 'two']);
});

test('keyboard context menu offers archiving and an empty archive survives ephemeral pruning', () => {
  const value = chat('keyboard');
  const list = setup([value]);
  list.querySelector<HTMLElement>('[data-chat-id]')!.dispatchEvent(
    new win.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }),
  );
  const action = document.querySelector<HTMLButtonElement>('#chatItemContextMenu button')!;
  assert.equal(action.textContent, 'Archive chat');
  action.click();
  value.history = [];
  assert.equal(isEphemeralEmptyChat(value), false);
  pruneEphemeralEmptyChats(sessionState!, 'other');
  assert.equal(sessionState!.chats.length, 1);
  view('archive').click();
  assert.deepEqual(ids(list), [value.id]);
});

test('New chat returns to Working without reusing an archived empty chat', async () => {
  const value = chat('archived-empty'); value.history = []; value.archivedAt = 100;
  const list = setup([value]);
  view('archive').click();
  const result = await createChatWithMode({ modeId: 'general' });
  assert.equal(result.ok, true);
  assert.notEqual(result.chatId, value.id);
  assert.equal(list.dataset.chatView, 'working');
  assert.equal(view('working').getAttribute('aria-pressed'), 'true');
  assert.ok(sessionState!.chats.includes(value));
  assert.equal(value.archivedAt, 100);
});

test('archiving an unloaded chat needs no transcript hydration', () => {
  const value = chat('unloaded'); value.history = []; value.historyLoaded = false; value.messageCount = 10;
  const list = setup([value]);
  setChatArchived(value, true);
  renderSidebar();
  assert.equal(value.historyLoaded, false);
  assert.deepEqual(value.history, []);
  assert.deepEqual(ids(list), []);
  view('archive').click();
  assert.deepEqual(ids(list), ['unloaded']);
});

test('managed archive leaves immediately and Undo is serialized behind its acknowledgement', async () => {
  const value = chat('managed-undo'); value.chatCommandVersion = 1; value.historyLoaded = false; value.history = [];
  const list = setup([value]);
  const requests: { archived: boolean; resolve: (response: Response) => void }[] = [];
  globalThis.fetch = async (_url, options) => new Promise<Response>(resolve => {
    requests.push({ archived: JSON.parse(String(options?.body)).archived, resolve });
  });
  list.querySelector<HTMLButtonElement>('.chat-item-archive')!.click();
  assert.deepEqual(ids(list), [], 'placement updates before any network acknowledgement');
  assert.equal(value.archivedAt, undefined, 'pending UI state is not serialized as a saved change');
  for (let i = 0; i < 100 && requests.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(requests.length, 1);
  document.querySelector<HTMLButtonElement>('.chat-list-toast__undo')!.click();
  assert.deepEqual(ids(list), [value.id]);
  assert.equal(requests.length, 1, 'Undo waits for the first write');
  requests[0]!.resolve(Response.json({}));
  for (let i = 0; i < 100 && requests.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(requests.map(request => request.archived), [true, false]);
  requests[1]!.resolve(Response.json({}));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(value.archivedAt, undefined);
  assert.equal(value.historyLoaded, false);
  assert.deepEqual(ids(list), [value.id]);
});

test('a rejected managed archive restores its row and leaves the transcript unloaded', async () => {
  const value = chat('managed-reject'); value.chatCommandVersion = 1; value.historyLoaded = false; value.history = [];
  const list = setup([value]);
  globalThis.fetch = async () => Response.json({ error: 'Archive failed' }, { status: 403 });
  list.querySelector<HTMLButtonElement>('.chat-item-archive')!.click();
  assert.deepEqual(ids(list), []);
  for (let i = 0; i < 100 && ids(list).length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(ids(list), [value.id]);
  assert.equal(value.archivedAt, undefined);
  assert.equal(value.historyLoaded, false);
});

test('Integrated archives and undoes in the owning workspace without switching views', async () => {
  const active = chat('active');
  const other = 'C:/workspace/other';
  const target = chat('background', other);
  target.chatCommandVersion = 1;
  target.historyLoaded = false;
  target.history = [];
  target.messageCount = 3;
  target.worktreeRoot = 'C:/worktrees/background';
  const closed = chat('closed', 'C:/workspace/closed');
  closed.chatCommandVersion = 1;
  const lead = chat('lead', other);
  lead.chatCommandVersion = 1;
  lead.lead = { version: 1, projectId: 'other' };
  const list = setup([active, target, closed, lead]);
  const actions: string[] = [];
  Object.assign(win, { minnow: { viewContext: { workspacePath: WS }, window: {
    workspaceDeck: async ({ kind }: { kind: string }) => {
      actions.push(kind);
      return { paths: [WS, other], active: WS, restore: true };
    },
  } } });
  const writes: unknown[] = [];
  globalThis.fetch = async (url, init) => {
    const workspace = new Headers(init?.headers).get('X-Minnow-Workspace');
    if (init?.method === 'DELETE') writes.push({ url, workspace });
    if (init?.method === 'PATCH') {
      const { archived } = JSON.parse(String(init.body));
      writes.push({ url, workspace, archived });
      if (workspace !== other) return Response.json({ error: 'Wrong project' }, { status: 403 });
      return Response.json({ frame: { fields: { archivedAt: archived ? 42 : null } } });
    }
    return Response.json({ workspace });
  };
  installFetchAuth();
  const cleanup = mountWorkspaceDeck(document.createElement('div'));
  try {
    await Promise.resolve();
    renderSidebar();
    list.querySelector<HTMLButtonElement>('[data-chat-id="background"] .chat-item-archive')!.click();
    assert.deepEqual(ids(list), [lead.id, active.id]);
    const url = '/api/chats/background/configuration';
    for (let i = 0; i < 100 && !writes.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(writes, [{ url, workspace: other, archived: true }]);
    assert.ok(target.archivedAt);
    document.querySelector<HTMLButtonElement>('.chat-list-toast__undo')!.click();
    for (let i = 0; i < 100 && writes.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(writes[1], { url, workspace: other, archived: false });
    assert.equal(target.archivedAt, undefined);
    assert.ok(ids(list).includes(target.id));
    assert.equal(target.historyLoaded, false);
    assert.equal(sessionState!.activeId, active.id);
    assert.deepEqual(actions, ['list']);
    const ordinary = await fetch('/api/workspace', { headers: { 'X-Minnow-Workspace': other } });
    assert.deepEqual(await ordinary.json(), { workspace: WS });
    await assert.rejects(sendRemoteChatCommand(target.id, 'configure', { patch: { name: 'Rename', archived: true } }));
    await assert.rejects(sendRemoteChatCommand(closed.id, 'configure', { patch: { archived: true } }));
    assert.deepEqual(writes.slice(2), [
      { url, workspace: WS, archived: true },
      { url: '/api/chats/closed/configuration', workspace: WS, archived: true },
    ]);

    menuAction(lead.id, 'Archive chat');
    for (let i = 0; i < 100 && !lead.archivedAt; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(writes.slice(4), [
      { url: '/api/chats/lead/lead', workspace: other },
      { url: '/api/chats/lead/configuration', workspace: other, archived: true },
    ]);
    assert.equal(lead.lead, undefined);
    assert.ok(lead.archivedAt);
  } finally {
    cleanup();
  }
});


test('archiving a parent keeps its nested agent conversations out of Working and together in Archive', () => {
  const parent = chat('parent');
  const child = chat('child');
  child.agentConversation = { version: 1, childChatId: child.id, parentChatId: parent.id, rootChatId: parent.id,
    journalOwnerId: parent.id, initialRunId: 'child-task', origin: 'delegated', createdAt: 1,
    capabilities: { canSend: true, canStop: true, canChooseModel: true } };
  const list = setup([parent, child]);
  assert.equal(view('working').getAttribute('aria-label'), 'Working (2)');
  menuAction(parent.id, 'Archive chat');
  assert.deepEqual(ids(list), []);
  assert.equal(view('archive').getAttribute('aria-label'), 'Archive (2)');
  view('archive').click();
  assert.equal(list.querySelectorAll('[data-chat-id="parent"]').length, 1);
  assert.ok(list.querySelector('[data-chat-id="parent"] .chat-agent-toggle'));
  assert.equal(child.archivedAt, undefined, 'a parent archive does not rewrite child metadata');
  menuAction(parent.id, 'Restore chat');
  assert.deepEqual(ids(list), []);
  view('working').click();
  assert.ok(ids(list).includes('parent'));
  assert.equal(view('working').getAttribute('aria-label'), 'Working (2)');
});
