import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';
import { chatReadOnlyReason } from '../../src/state/chat-relationships.ts';
import { createEmptyChatObject, rememberActivatedChat, sessionState, setSessionStateForTests } from '../../src/state/sessions.ts';

afterEach(() => setSessionStateForTests(null));

test('the read-only check answers an unloaded chat from its count, never its history', () => {
  const chat = createEmptyChatObject('model');
  chat.historyLoaded = false;
  Object.defineProperty(chat, 'history', { get() { throw new Error('history read before load'); } });
  chat.messageCount = 4;
  assert.match(chatReadOnlyReason(chat) ?? '', /read-only/i);
  chat.chatCommandVersion = 1;
  assert.equal(chatReadOnlyReason(chat), null);
  chat.chatCommandVersion = undefined;
  chat.messageCount = 1;
  assert.equal(chatReadOnlyReason(chat), null);
});

test('activating a chat remembers it for its workspace so reload restores it', () => {
  const win = new Window();
  installHappyDomGlobals(win);
  const older = createEmptyChatObject('model', 'C:/work/app');
  const picked = createEmptyChatObject('model', 'C:/work/app');
  setSessionStateForTests({
    version: 2, activeId: older.id, sidebarCollapsed: false, chats: [older, picked],
    lastActiveChatIdByWorkspace: { 'C:/work/app': older.id },
  });
  rememberActivatedChat(picked);
  assert.equal(sessionState!.lastActiveChatIdByWorkspace!['C:/work/app'], older.id, 'only the active chat is recorded');
  sessionState!.activeId = picked.id;
  rememberActivatedChat(picked);
  assert.equal(sessionState!.lastActiveChatIdByWorkspace!['C:/work/app'], picked.id);
  win.close();
});
