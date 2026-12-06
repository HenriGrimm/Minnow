import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';
import {
  enqueueComposerMessage,
  ensurePendingMessageQueue,
  getPendingMessageQueueCount,
  pushQueuedMessageNow,
  removeQueuedMessage,
  setPendingMessageQueueChangedListener,
  updateQueuedMessage,
  preservePendingSteer,
} from '../../src/chat/message-queue.ts';
// Circular import regression: composer UI must not TDZ-crash message-queue init.
import '../../src/ui/composer-message-queue.ts';
import {
  flushScheduledSessionSaveForTests,
  setSessionStateForTests,
  createEmptyChatObject,
} from '../../src/state/sessions.ts';
import { setStreaming, setChatAbort } from '../../src/app-state.ts';
import { endChatTurnSetup } from '../../src/chat/chat-turn-guard.ts';

const FIXED_CHAT_ID = '11111111-1111-1111-1111-111111111111';
const FIXED_QUEUE_ID = '22222222-2222-2222-2222-222222222222';
const QUEUE_TEXT = 'hello';
const QUEUE_TEXT_TWO = 'follow up';

function seedChat(): ReturnType<typeof createEmptyChatObject> {
  const chat = createEmptyChatObject('m1');
  chat.id = FIXED_CHAT_ID;
  chat.modelId = 'test-model';
  setSessionStateForTests({
    version: 3,
    activeId: chat.id,
    sidebarCollapsed: false,
    chats: [chat],
  });
  return chat;
}

describe('message-queue helpers', () => {
  beforeEach(() => {
    const window = new Window();
    globalThis.document = window.document;
    globalThis.HTMLElement = window.HTMLElement;
  });

  afterEach(() => {
    setStreaming(false);
    setChatAbort(FIXED_CHAT_ID, null);
    endChatTurnSetup(FIXED_CHAT_ID);
    flushScheduledSessionSaveForTests();
    setPendingMessageQueueChangedListener(null);
    setSessionStateForTests(null);
  });

  test('ensurePendingMessageQueue validates persisted rows', () => {
    const items = ensurePendingMessageQueue([
      { id: FIXED_QUEUE_ID, text: QUEUE_TEXT, createdAt: 1 },
      { id: 'bad', text: '  ', createdAt: 2 },
    ]);
    assert.deepEqual(items, [{ id: FIXED_QUEUE_ID, text: QUEUE_TEXT, createdAt: 1 }]);
  });

  test('saved steering retains its delivery kind and images through normalization', () => {
    const images = [{ name: 'screen.png', dataUrl: 'data:image/png;base64,YWJjZA==' }];
    const item = { id: FIXED_QUEUE_ID, text: '[image: screen.png]', createdAt: 1, kind: 'steer', images };
    assert.deepEqual(ensurePendingMessageQueue([item]), [item]);
  });

  test('enqueueComposerMessage appends follow-ups', () => {
    const chat = seedChat();
    let notified = 0;
    setPendingMessageQueueChangedListener(() => {
      notified += 1;
    });
    assert.equal(enqueueComposerMessage(chat, QUEUE_TEXT), true);
    assert.equal(enqueueComposerMessage(chat, QUEUE_TEXT_TWO), true);
    assert.equal(getPendingMessageQueueCount(chat), 2);
    assert.equal(chat.pendingMessageQueue?.[0]?.text, QUEUE_TEXT);
    assert.equal(chat.pendingMessageQueue?.[1]?.text, QUEUE_TEXT_TWO);
    assert.equal(notified, 2);
    setPendingMessageQueueChangedListener(null);
  });

  test('removeQueuedMessage deletes one item', () => {
    const chat = seedChat();
    enqueueComposerMessage(chat, QUEUE_TEXT);
    const id = chat.pendingMessageQueue?.[0]?.id;
    assert.ok(id);
    let notified = 0;
    setPendingMessageQueueChangedListener(() => {
      notified += 1;
    });
    assert.equal(removeQueuedMessage(chat, id), true);
    assert.equal(getPendingMessageQueueCount(chat), 0);
    assert.equal(chat.pendingMessageQueue, undefined);
    assert.equal(notified, 1);
  });

  test('updateQueuedMessage edits text in place', () => {
    const chat = seedChat();
    enqueueComposerMessage(chat, QUEUE_TEXT);
    const id = chat.pendingMessageQueue?.[0]?.id;
    assert.ok(id);
    assert.equal(updateQueuedMessage(chat, id, 'updated text'), true);
    assert.equal(chat.pendingMessageQueue?.[0]?.text, 'updated text');
  });

  test('pushQueuedMessageNow leaves the queue alone outside a server chat', () => {
    const chat = seedChat();
    enqueueComposerMessage(chat, QUEUE_TEXT);
    const id = chat.pendingMessageQueue![0].id;
    setStreaming(true, chat.id);
    assert.equal(pushQueuedMessageNow(chat, id), false);
    assert.deepEqual(chat.pendingMessageQueue?.map(item => item.text), [QUEUE_TEXT]);
  });

  test('unapplied steering is preserved once at the front of the follow-up queue', () => {
    const chat = seedChat();
    enqueueComposerMessage(chat, QUEUE_TEXT);
    chat.pendingSteerMessage = 'correction one\n\ncorrection two';
    preservePendingSteer(chat);
    preservePendingSteer(chat);
    assert.equal(chat.pendingSteerMessage, undefined);
    assert.deepEqual(chat.pendingMessageQueue?.map(item => item.text), ['correction one\n\ncorrection two', QUEUE_TEXT]);
  });
});
