/**
 * MIN-584 — keyed sidebar reuse so tool-batch rerenders do not restart CSS animations.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';
import { defaultSessionState } from '../../src/config/defaults.ts';
import {
  createEmptyChatObject,
  setSessionStateForTests,
} from '../../src/state/sessions.ts';
import {
  resetWorkspaceStateForTests,
  setWorkspaceFromServer,
} from '../../src/state/workspace.ts';
import { renderSidebar } from '../../src/ui/sidebar.ts';
import { mountWorkspaceDeck } from '../../src/ui/workspace-deck.ts';
import { setStreaming } from '../../src/app-state.ts';
import {
  maybeMarkChatUnreadAfterLeave,
  recordAssistantReplyOnChat,
  recordChatOpened,
  syncChatItemDotsInDom,
} from '../../src/ui/chat-item-dot.ts';
import { acknowledgeChatViewed } from '../../src/notifications/acknowledge.ts';
import type { Chat, SessionState } from '../../src/types.ts';

const WS = 'C:\\workspace\\min-584-sidebar';
let activeWindow: Window | undefined;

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

function listedChat(name: string, id: string): Chat {
  const chat = createEmptyChatObject('m1', WS);
  chat.id = id;
  chat.name = name;
  chat.history = [{ role: 'user', content: 'hi' }];
  chat.historyLoaded = true;
  chat.lastMessageAt = 1;
  chat.updatedAt = 1;
  return chat;
}

afterEach(() => {
  setStreaming(false);
  document.body.innerHTML = '';
  activeWindow?.close();
  activeWindow = undefined;
  setSessionStateForTests(null);
  resetWorkspaceStateForTests();
});

describe('sidebar keyed reuse (MIN-584)', () => {
  for (const managed of [false, true]) {
    test(`a continued ${managed ? 'managed' : 'local'} parent shows working despite an unread completed agent`, () => {
      const list = setupList();
      setWorkspaceFromServer({ path: WS, label: 'ws', isDefault: false });
      const parent = listedChat('Parent', 'parent');
      const child = listedChat('Completed agent', 'child');
      child.chatCommandVersion = 1;
      child.agentConversation = { version: 1, childChatId: child.id, parentChatId: parent.id,
        rootChatId: parent.id, journalOwnerId: parent.id, origin: 'delegated', createdAt: 1 };
      child.agentExecution = { executionId: 'child-execution', status: 'completed' };
      child.unread = true;
      if (managed) {
        parent.chatCommandVersion = 1;
        parent.agentExecution = { executionId: 'parent-execution', status: 'completed' };
      }
      setSessionStateForTests({ ...defaultSessionState(), chats: [parent, child], activeId: parent.id });
      renderSidebar();
      const row = list.querySelector<HTMLElement>('[data-chat-id="parent"]')!;
      const dot = row.querySelector<HTMLElement>('.chat-item-dot')!;
      assert.equal(dot.dataset.dotState, 'unread');

      if (managed) parent.agentExecution = { executionId: 'follow-up', status: 'running' };
      else setStreaming(true, parent.id);
      syncChatItemDotsInDom();
      assert.equal(dot.dataset.dotState, 'working');
      assert.equal(row.getAttribute('aria-busy'), 'true');
      assert.ok(dot.querySelector('.chat-item-dot__spinner'));
      renderSidebar();
      assert.equal(list.querySelector('[data-chat-id="parent"]'), row);
      assert.equal(dot.dataset.dotState, 'working', 'a full repaint agrees with the live update');
      assert.equal(child.unread, true, 'showing live work must not acknowledge the child reply');

      if (managed) parent.agentExecution!.status = 'completed';
      else setStreaming(false, parent.id);
      syncChatItemDotsInDom();
      assert.equal(dot.dataset.dotState, 'unread', 'the pending reply reappears after the turn settles');
      assert.equal(row.hasAttribute('aria-busy'), false);
      assert.equal(dot.querySelector('.chat-item-dot__spinner'), null);
    });
  }

  test('waiting stays busy without a working spinner and clears when settled', () => {
    const list = setupList();
    setWorkspaceFromServer({ path: WS, label: 'ws', isDefault: false });
    const chat = listedChat('Waiting', 'waiting');
    chat.chatCommandVersion = 1;
    chat.agentExecution = { executionId: 'run', status: 'waiting_for_capacity' };
    setSessionStateForTests({ ...defaultSessionState(), chats: [chat], activeId: chat.id });
    renderSidebar();
    const row = list.querySelector<HTMLElement>('[data-chat-id="waiting"]')!;
    assert.equal(row.dataset.dotState, 'waiting');
    assert.equal(row.getAttribute('aria-busy'), 'true');
    assert.equal(row.querySelector('.chat-item-dot__spinner'), null);
    chat.agentExecution.status = 'running';
    syncChatItemDotsInDom();
    assert.ok(row.querySelector('.chat-item-dot__spinner'));
    chat.agentExecution.status = 'completed';
    chat.agentTaskAttention = { status: 'waiting_for_agents', pendingCount: 1 };
    syncChatItemDotsInDom();
    assert.equal(row.dataset.dotState, 'waiting');
    assert.equal(row.querySelector('.chat-item-dot__spinner'), null);
    delete chat.agentTaskAttention;
    syncChatItemDotsInDom();
    assert.equal(row.dataset.dotState, undefined);
    assert.equal(row.hasAttribute('aria-busy'), false);
  });

  test('a completed chat replaces its spinner with an unread dot until opened', () => {
    const list = setupList();
    setWorkspaceFromServer({ path: WS, label: 'ws', isDefault: false });
    const active = listedChat('Active', 'active');
    const other = listedChat('Other', 'other');
    const state: SessionState = {
      ...defaultSessionState(), chats: [active, other], activeId: active.id,
    };
    setSessionStateForTests(state);
    setStreaming(true, other.id);
    renderSidebar();
    const row = list.querySelector<HTMLElement>(`[data-chat-id="${other.id}"]`)!;
    const dot = row.querySelector<HTMLElement>('.chat-item-dot')!;
    assert.equal(dot.dataset.dotState, 'working');
    assert.ok(dot.querySelector('.chat-item-dot__spinner'));

    recordAssistantReplyOnChat(other);
    syncChatItemDotsInDom();
    assert.equal(dot.dataset.dotState, 'working', 'keep the spinner until the turn ends');
    setStreaming(false, other.id);
    syncChatItemDotsInDom();
    assert.equal(dot.dataset.dotState, 'unread');
    assert.equal(dot.hidden, false);
    assert.equal(dot.querySelector('.chat-item-dot__spinner'), null);
    renderSidebar();
    assert.equal(list.querySelector(`[data-chat-id="${other.id}"]`), row);
    assert.equal(dot.dataset.dotState, 'unread');

    state.activeId = other.id;
    acknowledgeChatViewed(other.id);
    assert.equal(other.unread, false);
    assert.equal(dot.hidden, true);
    state.activeId = active.id;
    maybeMarkChatUnreadAfterLeave(other);
    syncChatItemDotsInDom();
    assert.equal(dot.hidden, true, 'returning to another chat must not restore the dot');
  });

  test('a reply seen in the active chat stays read after switching away', (t) => {
    setupList();
    const active = listedChat('Active', 'seen');
    const other = listedChat('Other', 'next');
    const state: SessionState = {
      ...defaultSessionState(), chats: [active, other], activeId: active.id,
    };
    setSessionStateForTests(state);
    t.mock.method(Date, 'now', () => 100);
    recordChatOpened(active.id);
    t.mock.method(Date, 'now', () => 200);
    recordAssistantReplyOnChat(active);
    state.activeId = other.id;
    maybeMarkChatUnreadAfterLeave(active);
    assert.notEqual(active.unread, true);
  });

  test('second renderSidebar keeps the same chat row element', () => {
    const list = setupList();
    setWorkspaceFromServer({ path: WS, label: 'ws', isDefault: false });
    const a = listedChat('Alpha', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    const b = listedChat('Beta', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
    const state: SessionState = {
      ...defaultSessionState(),
      chats: [a, b],
      activeId: a.id,
    };
    setSessionStateForTests(state);

    renderSidebar();
    const first = list.querySelector<HTMLElement>(`[data-chat-id="${a.id}"]`);
    assert.ok(first, 'expected a row for Alpha');

    a.name = 'Alpha renamed';
    renderSidebar();
    const second = list.querySelector<HTMLElement>(`[data-chat-id="${a.id}"]`);
    assert.equal(second, first, 'row element must be reused, not recreated');
    assert.equal(second?.querySelector('.chat-item-name')?.textContent, 'Alpha renamed');
    assert.equal(list.querySelectorAll('.chat-item-row').length, 2);
  });

  test('Integrated keeps animated rows connected through starts, replies and Lead updates', async () => {
    const list = setupList();
    setWorkspaceFromServer({ path: WS, label: 'ws', isDefault: false });
    const other = 'C:/workspace/other';
    Object.assign(activeWindow!, { minnow: { viewContext: { workspacePath: WS }, window: {
      workspaceDeck: async () => ({ paths: [WS, other], active: WS, restore: true }),
    } } });
    const [lead, pinned, child, ...rest] = Array.from({ length: 10 }, (_, i) => {
      const chat = listedChat('Chat ' + i, 'chat' + i);
      chat.chatCommandVersion = 1;
      chat.agentExecution = { executionId: 'run' + i, status: 'running' };
      chat.sidebarActivityAt = 100 - i;
      if (i >= 8) chat.workspacePath = other;
      return chat;
    });
    lead.lead = { version: 1, projectId: 'project' };
    pinned.pinnedAt = 1;
    child.startedByLead = lead.id;
    child.agentExecution!.status = 'completed';
    rest[0].agentExecution!.status = 'waiting_for_capacity';
    setSessionStateForTests({ ...defaultSessionState(), chats: [lead, pinned, child, ...rest], activeId: lead.id });
    const cleanup = mountWorkspaceDeck(document.createElement('div'));
    const observer = new activeWindow!.MutationObserver(() => {});
    try {
      await Promise.resolve();
      renderSidebar();
      assert.ok(list.querySelector('.ws-more'));
      const icons = [...list.querySelectorAll('.chat-item-dot__spinner, .sidebar-lead__icon, [data-dot-state="waiting"] .chat-item-logo')];
      assert.ok(icons.length >= 6);
      observer.observe(list, { childList: true, subtree: true });
      const assertConnected = () => {
        // insertBefore can return the same node to the same parent and still reset CSS time.
        const removed = observer.takeRecords().flatMap(record => Array.from(record.removedNodes) as unknown as Node[]);
        assert.deepEqual(icons.filter(icon => removed.some(node => node.contains(icon)))
          .map(icon => icon.closest<HTMLElement>('[data-chat-id]')?.dataset.chatId), []);
        assert.ok(icons.every(icon => icon.isConnected));
      };
      renderSidebar();
      assertConnected();
      child.agentExecution!.status = 'running';
      renderSidebar();
      assert.equal(list.querySelector('.sidebar-lead__status')?.textContent, '1 working');
      assertConnected();
      child.agentExecution!.status = 'completed';
      child.unread = true;
      child.sidebarActivityAt = 120;
      rest[1].agentExecution!.resolvedModel = { providerId: 'anthropic', modelId: 'claude' };
      renderSidebar();
      assert.equal(list.querySelector('.sidebar-lead__status')?.textContent, '1 ready');
      assert.equal(list.querySelector('[data-chat-id="chat2"]')?.getAttribute('data-dot-state'), 'unread');
      assertConnected();
    } finally {
      observer.disconnect();
      cleanup();
    }
  });

  test('a real reorder uses a connected move when the renderer supports it', () => {
    const list = setupList();
    setWorkspaceFromServer({ path: WS, label: 'ws', isDefault: false });
    const a = listedChat('First', 'first');
    const b = listedChat('Second', 'second');
    a.lastMessageAt = 2;
    setSessionStateForTests({ ...defaultSessionState(), chats: [a, b], activeId: a.id });
    renderSidebar();
    const moves: string[] = [];
    Object.assign(list, { moveBefore(node: HTMLElement, before: ChildNode | null) {
      assert.ok(node.isConnected);
      moves.push(node.dataset.chatId!);
      list.insertBefore(node, before);
    } });
    b.lastMessageAt = 3;
    renderSidebar();
    assert.deepEqual(moves, [b.id]);
    assert.equal(list.querySelector('.chat-item-row')?.getAttribute('data-chat-id'), b.id);
  });

  test('repainting rows that have not changed writes nothing to them', () => {
    const list = setupList();
    setWorkspaceFromServer({ path: WS, label: 'ws', isDefault: false });
    const idle = listedChat('Idle', 'idle');
    const running = listedChat('Running', 'running');
    running.chatCommandVersion = 1;
    running.agentExecution = { executionId: 'run', status: 'running', startedAt: Date.now() - 5_000 } as Chat['agentExecution'];
    const agent = listedChat('Agent', 'agent');
    agent.chatCommandVersion = 1;
    agent.agentConversation = { version: 1, childChatId: agent.id, parentChatId: running.id,
      rootChatId: running.id, journalOwnerId: running.id, origin: 'delegated', createdAt: 1 };
    agent.agentExecution = { executionId: 'agent-run', status: 'running', startedAt: Date.now() - 2_000 } as Chat['agentExecution'];
    setSessionStateForTests({ ...defaultSessionState(), chats: [idle, running, agent], activeId: idle.id });
    renderSidebar();
    syncChatItemDotsInDom();
    const agentRow = list.querySelector<HTMLElement>('[data-chat-id="agent"]')!;
    const agentLabel = agentRow.getAttribute('aria-label');
    const observer = new activeWindow!.MutationObserver(() => {});
    observer.observe(list, { subtree: true, attributes: true, childList: true, characterData: true });
    renderSidebar();
    syncChatItemDotsInDom();
    // happy-dom's classList.toggle rewrites `class` even when nothing changes; Chromium does not.
    const writes = observer.takeRecords().filter(record => record.attributeName !== 'class')
      .map(record => `${(record.target as unknown as Element).className} ${record.type} ${record.attributeName ?? ''}`);
    observer.disconnect();
    assert.deepEqual(writes, [], 'a streaming chat re-syncs every row several times a second');
    assert.equal(agentRow.getAttribute('aria-label'), agentLabel);
    assert.equal(agentLabel?.split('Agent, ').length, 2, 'the agent description is added once');
  });
});
