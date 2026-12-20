import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';
import {
  installHappyDomGlobals,
  teardownHappyDomAsync,
} from '../os/dom-helpers.mts';

const { setSessionStateForTests, createEmptyChatObject } = await import(
  '../../src/state/sessions.ts'
);
const { resetInstancesForTests } = await import('../../src/os/instances.ts');
const { renderChatFromHistory } = await import('../../src/ui/messages.ts');
const {
  initChatScroll,
  isChatScrollPinned,
  scheduleChatFollow,
  scrollChatIfPinned,
  scrollChatToBottom,
} = await import('../../src/ui/chat-scroll.ts');

/** @type {import('happy-dom').Window | undefined} */
let domWindow;

function setupCodeTranscriptDom() {
  domWindow = new Window();
  installHappyDomGlobals(domWindow);

  resetInstancesForTests();

  const chatArea = document.createElement('div');
  chatArea.id = 'chatArea';
  Object.defineProperty(chatArea, 'scrollHeight', { value: 3000, configurable: true });
  Object.defineProperty(chatArea, 'clientHeight', { value: 400, configurable: true });
  let scrollTop = 200;
  Object.defineProperty(chatArea, 'scrollTop', {
    get: () => scrollTop,
    set: (v) => {
      scrollTop = Math.min(v, chatArea.scrollHeight - chatArea.clientHeight);
    },
    configurable: true,
  });
  document.body.appendChild(chatArea);

  const chip = document.createElement('button');
  chip.id = 'chatJumpLatest';
  chip.className = 'chat-jump-latest hidden';
  document.body.appendChild(chip);

  initChatScroll();
  chatArea.dispatchEvent(new domWindow.WheelEvent('wheel', { deltaY: -40 }));
  chatArea.dispatchEvent(new domWindow.Event('scroll'));

  const chat = createEmptyChatObject('');
  chat.id = 'history-scroll-chat';
  chat.history = [
    { role: 'user', content: 'Earlier question' },
    { role: 'user', content: 'Middle question' },
    { role: 'user', content: 'Follow-up question' },
  ];
  setSessionStateForTests({
    version: 2,
    activeId: chat.id,
    sidebarCollapsed: false,
    chats: [chat],
  });

  return { chatArea, chat, getScrollTop: () => scrollTop };
}

describe('renderChatFromHistory scroll preservation', { concurrency: false }, () => {
  afterEach(async () => {
    setSessionStateForTests(null);
    resetInstancesForTests();
    if (domWindow) {
      await teardownHappyDomAsync(domWindow);
      domWindow = undefined;
    }
  });

  test('history rebuild preserves read position when scrolled up', () => {
    const { chatArea, chat, getScrollTop } = setupCodeTranscriptDom();
    // Opening a chat lands on its latest reply; only a repaint of the chat
    // already on screen keeps the reader's place. Mount it, then read back up.
    renderChatFromHistory(chat);
    chatArea.scrollTop = 200;
    chatArea.dispatchEvent(new domWindow.WheelEvent('wheel', { deltaY: -40 }));
    chatArea.dispatchEvent(new domWindow.Event('scroll'));
    const beforeDistance =
      chatArea.scrollHeight - getScrollTop() - chatArea.clientHeight;
    assert.equal(isChatScrollPinned(), false);

    renderChatFromHistory(chat);

    const afterDistance =
      chatArea.scrollHeight - getScrollTop() - chatArea.clientHeight;
    assert.equal(afterDistance, beforeDistance);
    assert.equal(isChatScrollPinned(), false);
  });

  for (const action of ['jump', 'scroll']) {
    test(`history rebuild before queued follow preserves ${action} to latest`, () => {
      const { chatArea, chat } = setupCodeTranscriptDom();
      chat.chatCommandVersion = 1;
      renderChatFromHistory(chat);
      chatArea.dispatchEvent(new domWindow.WheelEvent('wheel', { deltaY: -100 }));
      chatArea.scrollTop -= 100;
      chatArea.dispatchEvent(new domWindow.Event('scroll'));
      assert.equal(isChatScrollPinned(), false);

      const chip = document.getElementById('chatJumpLatest');
      if (action === 'jump') chip.click();
      else {
        chatArea.dispatchEvent(new domWindow.WheelEvent('wheel', { deltaY: 100 }));
        chatArea.scrollTop += 100;
        chatArea.dispatchEvent(new domWindow.Event('scroll'));
      }
      assert.equal(isChatScrollPinned(), true);

      // A streaming row grows, then a changed history entry forces a
      // repaint before the scheduled follow frame can catch up.
      Object.defineProperty(chatArea, 'scrollHeight', { value: 3200 });
      scheduleChatFollow();
      chat.history[2] = { role: 'user', content: 'Revised question' };
      renderChatFromHistory(chat);
      Object.defineProperty(chatArea, 'scrollHeight', { value: 3400 });
      scrollChatIfPinned();
      assert.equal(chatArea.scrollTop, chatArea.scrollHeight - chatArea.clientHeight);
      assert.equal(isChatScrollPinned(), true);
      assert.ok(chip.classList.contains('hidden'));
    });
  }

  test('history rebuild follows tail when pinned near bottom', () => {
    const { chatArea, chat, getScrollTop } = setupCodeTranscriptDom();
    scrollChatToBottom();
    assert.equal(isChatScrollPinned(), true);

    renderChatFromHistory(chat);

    assert.equal(getScrollTop(), chatArea.scrollHeight - chatArea.clientHeight);
    assert.equal(isChatScrollPinned(), true);
  });
});
