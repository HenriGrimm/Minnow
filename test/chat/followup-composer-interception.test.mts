/**
 * MIN-206 — /followup is intercepted in the composer before the turn runs.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';
import {
  installHappyDomGlobals,
  setupMinimalComposerDom,
  teardownHappyDomAsync,
} from '../os/dom-helpers.mts';
import { defaultSessionState } from '../../src/config/defaults.ts';
import {
  createEmptyChatObject,
  flushScheduledSessionSaveForTests,
  getFollowupChain,
  setSessionStateForTests,
} from '../../src/state/sessions.ts';
import { getPendingMessageQueue } from '../../src/chat/message-queue.ts';
import { setStreaming } from '../../src/app-state.ts';
import { sendMessageWithTools, sendProgrammaticChatText } from '../../src/chat/messaging.ts';
import { stopFollowupRunner } from '../../src/chat/followup/runner.ts';
import { clearAttachments, getPendingAttachments, pushAttachment } from '../../src/attachments/store.ts';
import type { Chat } from '../../src/types.ts';

let win: Window | undefined;
const originalFetch = globalThis.fetch;
let commands: Array<Record<string, unknown>> = [];

function setup(options: { streaming?: boolean } = {}): Chat {
  win = new Window();
  commands = [];
  installHappyDomGlobals(win, {
    fetch: async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === '/api/chats/root/commands') {
        commands.push(JSON.parse(String(init?.body)));
        return Response.json({ receipt: { chatId: 'root', commandId: `accepted-${commands.length}`, revision: commands.length, state: 'queued' } });
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  setupMinimalComposerDom(document);

  // A server chat that already ran one turn.
  const chat = createEmptyChatObject('m1', 'C:/ws/min-206');
  chat.id = 'root';
  chat.modeId = 'build';
  chat.chatCommandVersion = 1;
  chat.history = [{ role: 'user', content: 'fix the build' }];
  chat.historyLoaded = true;

  setSessionStateForTests({
    ...defaultSessionState(),
    activeId: chat.id,
    chats: [chat],
  });

  if (options.streaming) setStreaming(true, chat.id);
  return chat;
}

function setComposerText(text: string): HTMLTextAreaElement {
  const input = document.getElementById('msgInput') as HTMLTextAreaElement;
  input.value = text;
  return input;
}

afterEach(async () => {
  clearAttachments();
  stopFollowupRunner();
  setStreaming(false);
  flushScheduledSessionSaveForTests();
  if (win) {
    await teardownHappyDomAsync(win);
    win = undefined;
  }
  setSessionStateForTests(null);
  globalThis.fetch = originalFetch;
  document.body.innerHTML = '';
});

describe('/followup composer interception', () => {
  for (const streaming of [false, true]) {
    test(`keeps composer text and pending file when send is pressed during extraction (streaming=${streaming})`, async () => {
      const chat = setup({ streaming });
      const input = setComposerText('use this file');
      pushAttachment({
        id: 'reading', name: 'draft.txt', kind: 'error', mimeType: 'text/plain',
        size: 12, error: 'Reading draft.txt…', pendingRead: true,
      });

      await sendMessageWithTools();

      assert.equal(input.value, 'use this file');
      assert.equal(getPendingAttachments()[0]?.id, 'reading');
      assert.equal(getPendingMessageQueue(chat).length, 0);
    });
  }

  test('arms the chain, clears the composer, and sends nothing', async () => {
    const chat = setup();
    const input = setComposerText('/followup 2 review the build');
    const historyBefore = chat.history.length;

    await sendMessageWithTools();

    const chain = getFollowupChain(chat);
    assert.equal(chain?.total, 2);
    assert.equal(chain?.promptText, 'review the build');
    assert.equal(chat.history.length, historyBefore);
    assert.equal(input.value, '');
    assert.deepEqual(commands, []);
  });

  test('arms even while the chat is still streaming', async () => {
    const chat = setup({ streaming: true });
    setComposerText('/followup review the build');

    await sendMessageWithTools();

    assert.equal(getFollowupChain(chat)?.total, 1);
    assert.deepEqual(commands, []);
    assert.equal(chat.history.some((row) => row.content === '/followup review the build'), false);
  });

  test('ordinary mid-turn text steers the current run', async () => {
    const chat = setup({ streaming: true });
    setComposerText('keep going with the refactor');

    await sendMessageWithTools();

    assert.equal(getFollowupChain(chat), null);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].action, 'steer');
    assert.equal(commands[0].text, 'keep going with the refactor');
  });

  test('an explicit queue action waits for the current turn', async () => {
    const chat = setup({ streaming: true });
    setComposerText('review the result afterwards');
    await sendMessageWithTools({ followupDelivery: 'queue' });
    assert.equal(commands.length, 1);
    assert.equal(commands[0].action, 'send');
    assert.equal(commands[0].mode, 'queue');
    assert.equal(commands[0].text, 'review the result afterwards');
  });

  test('strict programmatic send rejects when no model is selected', async () => {
    const chat = setup();
    // A new root: nothing has run yet, so the model binding is resolved first.
    delete chat.chatCommandVersion;
    chat.history = [];
    chat.modelId = '';

    await assert.rejects(
      sendProgrammaticChatText(chat, 'Continue this work', {
        parseSlash: false,
        requireCompletedTurn: true,
      }),
      /Select a model first/,
    );
  });
});
