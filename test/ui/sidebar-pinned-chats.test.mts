/**
 * Pinned chats list in their own section above every other sidebar entry.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';
import { defaultSessionState } from '../../src/config/defaults.ts';
import { setChatPinned } from '../../src/state/chat-groups.ts';
import {
  createEmptyChatObject,
  flushScheduledSessionSaveForTests,
  setSessionStateForTests,
} from '../../src/state/sessions.ts';
import {
  resetWorkspaceStateForTests,
  setWorkspaceFromServer,
} from '../../src/state/workspace.ts';
import { renderSidebar } from '../../src/ui/sidebar.ts';
import type { Chat, ChatGroup, SessionState } from '../../src/types.ts';

const WS = 'C:\\workspace\\pinned-chats';
let activeWindow: Window | undefined;
const originalFetch = globalThis.fetch;

function setupList(): HTMLElement {
  activeWindow?.close();
  const win = new Window();
  activeWindow = win;
  installHappyDomGlobals(win);
  const list = document.createElement('div');
  list.id = 'chatList';
  document.body.appendChild(list);
  return list;
}

function listedChat(name: string, lastMessageAt: number): Chat {
  const chat = createEmptyChatObject('m1', WS);
  chat.id = name.toLowerCase();
  chat.name = name;
  chat.history = [{ role: 'user', content: 'hi' }];
  chat.historyLoaded = true;
  chat.lastMessageAt = lastMessageAt;
  chat.updatedAt = lastMessageAt;
  return chat;
}

/** Section heads and chat rows in paint order, as `#section` / chat id. */
function paintOrder(list: HTMLElement): string[] {
  return [...list.querySelectorAll<HTMLElement>(
    '.chat-list-section-head, .chat-item-row[data-chat-id], .chat-group-header',
  )].map((el) => {
    if (el.dataset.section) return `#${el.dataset.section}`;
    if (el.dataset.chatId) return el.dataset.chatId;
    return `group:${el.dataset.groupId}`;
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  flushScheduledSessionSaveForTests();
  document.body.innerHTML = '';
  activeWindow?.close();
  activeWindow = undefined;
  setSessionStateForTests(null);
  resetWorkspaceStateForTests();
});

describe('sidebar pinned chats', () => {
  test('managed pin placement is immediate and rapid unpin waits for acknowledgement', async () => {
    const list = setupList();
    setWorkspaceFromServer({ path: WS, label: 'ws', isDefault: false });
    const chat = listedChat('Managed', 100);
    chat.chatCommandVersion = 1;
    chat.history = [];
    chat.historyLoaded = false;
    chat.messageCount = 1;
    setSessionStateForTests({ ...defaultSessionState(), chats: [chat], activeId: chat.id });
    const requests: { pinned: boolean; resolve: (response: Response) => void }[] = [];
    globalThis.fetch = async (_url, options) => new Promise<Response>(resolve => {
      requests.push({ pinned: JSON.parse(String(options?.body)).pinned, resolve });
    });
    setChatPinned(chat, true);
    renderSidebar();
    assert.deepEqual(paintOrder(list), ['#pinned', 'managed']);
    const pinnedRow = list.querySelector('[data-chat-id="managed"]')!;
    assert.ok(pinnedRow.querySelector('.chat-item-pin.fi-rr-thumbtack'));
    assert.match(pinnedRow.getAttribute('aria-label')!, /\bPinned\b/);
    assert.equal(chat.pinnedAt, undefined);
    for (let i = 0; i < 100 && !requests.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(requests.length, 1);
    setChatPinned(chat, false);
    renderSidebar();
    assert.deepEqual(paintOrder(list), ['#older', 'managed']);
    assert.equal(list.querySelector('.chat-item-pin'), null);
    assert.doesNotMatch(list.querySelector('[data-chat-id="managed"]')!.getAttribute('aria-label')!, /\bPinned\b/);
    assert.equal(requests.length, 1);
    requests[0]!.resolve(Response.json({}));
    for (let i = 0; i < 100 && requests.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(requests.map(request => request.pinned), [true, false]);
    requests[1]!.resolve(Response.json({ error: 'Rejected' }, { status: 403 }));
    for (let i = 0; i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
      renderSidebar();
      if (paintOrder(list)[0] === '#pinned') break;
    }
    assert.deepEqual(paintOrder(list), ['#pinned', 'managed'], 'failed unpin restores acknowledged pin');
    assert.ok(list.querySelector('[data-chat-id="managed"] .chat-item-pin'));
    assert.equal(chat.historyLoaded, false);
    assert.deepEqual(chat.history, []);
    assert.equal(chat.updatedAt, 100);
  });

  test('no Pinned section until a chat is pinned; activity sections still head the list', () => {
    const list = setupList();
    setWorkspaceFromServer({ path: WS, label: 'ws', isDefault: false });
    const a = listedChat('A', 300);
    const b = listedChat('B', 200);
    setSessionStateForTests({ ...defaultSessionState(), chats: [a, b], activeId: a.id });
    renderSidebar();
    assert.deepEqual(paintOrder(list), ['#older', 'a', 'b']);
    assert.equal(list.querySelector('.chat-item-pin'), null);
  });

  test('a reused archived row reflects pin state changes without replacing the row', () => {
    const list = setupList();
    list.dataset.chatView = 'archive';
    setWorkspaceFromServer({ path: WS, label: 'ws', isDefault: false });
    const chat = listedChat('Archived', 100);
    chat.archivedAt = 100;
    setSessionStateForTests({ ...defaultSessionState(), chats: [chat], activeId: chat.id });
    renderSidebar();
    const row = list.querySelector('[data-chat-id="archived"]')!;
    assert.equal(row.querySelector('.chat-item-pin'), null);

    chat.pinnedAt = 101;
    renderSidebar();
    assert.equal(list.querySelector('[data-chat-id="archived"]'), row);
    assert.ok(row.querySelector('.chat-item-pin'));

    delete chat.pinnedAt;
    renderSidebar();
    assert.equal(row.querySelector('.chat-item-pin'), null);
  });

  test('pinned chats sit above newer activity and leave their group', () => {
    const list = setupList();
    setWorkspaceFromServer({ path: WS, label: 'ws', isDefault: false });
    const group: ChatGroup = {
      id: 'grp', name: 'Sprint', workspacePath: WS, collapsed: false, order: 0, createdAt: 1,
    };
    const fresh = listedChat('Fresh', 900);
    const old = listedChat('Old', 100);
    const grouped = listedChat('Grouped', 500);
    grouped.groupId = group.id;
    const state: SessionState = {
      ...defaultSessionState(), groups: [group], chats: [fresh, old, grouped], activeId: fresh.id,
    };
    setSessionStateForTests(state);

    setChatPinned(old, true);
    old.pinnedAt = 1;
    setChatPinned(grouped, true);
    grouped.pinnedAt = 2;
    renderSidebar();
    assert.deepEqual(paintOrder(list), [
      '#pinned', 'grouped', 'old', '#older', 'fresh', 'group:grp',
    ]);
    assert.equal(grouped.groupId, group.id, 'pinning keeps group membership');

    setChatPinned(grouped, false);
    setChatPinned(old, false);
    renderSidebar();
    assert.deepEqual(paintOrder(list), ['#older', 'fresh', 'group:grp', 'grouped', 'old']);
  });
});
