import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';

const appState = await import('../../src/app-state.ts');
const {
  setSessionStateForTests,
  createEmptyChatObject,
  flushScheduledSessionSaveForTests,
} = await import('../../src/state/sessions.ts');
const { enqueueComposerMessageForTests } = await import('../../src/chat/message-queue.ts');
const { handleComposerPrimaryAction, submitComposerFollowup } = await import('../../src/ui/composer-send.ts');
const { handleKey } = await import('../../src/ui/input.ts');
const { syncComposerFollowUpPlaceholder } = await import('../../src/ui/composer-message-queue.ts');
const { clearAttachments, pushAttachment, getPendingAttachments } = await import('../../src/attachments/store.ts');

const FIXED_CHAT_ID = '11111111-1111-1111-1111-111111111111';
const STEER_TEXT = 'Use pnpm not npm';
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalFetch = globalThis.fetch;
/** Commands the composer posted to the server for the running chat. */
let commands = [];

async function settle(count = 1) {
  for (let attempt = 0; attempt < 100 && commands.length < count; attempt++) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 5));
}

function setupDom() {
  const window = new Window();
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.window = window;

  const btn = document.createElement('button');
  btn.id = 'sendBtn';
  btn.type = 'button';
  document.body.appendChild(btn);

  const input = document.createElement('textarea');
  input.id = 'msgInput';
  document.body.appendChild(input);

  return { btn, input };
}

/** A server chat with one reply running. */
function seedStreamingChat() {
  const chat = createEmptyChatObject('m1');
  chat.id = FIXED_CHAT_ID;
  chat.chatCommandVersion = 1;
  chat.history = [{ role: 'user', content: 'Build it' }];
  commands = [];
  globalThis.fetch = async (url, init) => {
    if (String(url) === `/api/chats/${FIXED_CHAT_ID}/commands`) {
      commands.push(JSON.parse(String(init?.body)));
      return Response.json({ receipt: { chatId: FIXED_CHAT_ID, commandId: `accepted-${commands.length}`, revision: commands.length, state: 'queued' } });
    }
    return Response.json({});
  };
  setSessionStateForTests({
    version: 3,
    activeId: chat.id,
    sidebarCollapsed: false,
    chats: [chat],
  });
  appState.setStreaming(true, chat.id);
  return chat;
}

describe('composer queue vs stop', () => {
  afterEach(async () => {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
    clearAttachments();
    appState.setStreaming(false);
    flushScheduledSessionSaveForTests();
    await import('../../src/ui/hub.ts');
    await Promise.resolve();
    setSessionStateForTests(null);
    appState.setChatAbort(FIXED_CHAT_ID, null);
    globalThis.fetch = originalFetch;
    delete globalThis.window;
  });

  test('Enter steers a waiting Lead without a streaming flag, Ctrl+Enter still queues', async () => {
    const chat = seedStreamingChat();
    appState.setStreaming(false, chat.id);
    chat.agentExecution = { executionId: 'lead', status: 'waiting_for_agents' };
    chat.lead = { version: 1, projectId: 'project' };
    const { input } = setupDom();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'Win32' } });
    input.addEventListener('keydown', handleKey);
    for (const ctrlKey of [false, true]) {
      input.value = ctrlKey ? 'Later' : STEER_TEXT;
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey, bubbles: true }));
      await settle(ctrlKey ? 2 : 1);
    }
    assert.deepEqual(commands.map(row => [row.action, row.mode]), [['steer', undefined], ['send', 'queue']]);
  });

  test('streaming with text steers without abort', async () => {
    const chat = seedStreamingChat();
    const { input } = setupDom();
    input.value = STEER_TEXT;

    let aborted = false;
    const controller = new AbortController();
    controller.signal.addEventListener('abort', () => {
      aborted = true;
    });
    appState.setChatAbort(chat.id, controller);

    handleComposerPrimaryAction();
    await settle();

    assert.equal(aborted, false);
    assert.equal(commands[0]?.action, 'steer');
    assert.equal(commands[0]?.text, STEER_TEXT);
    assert.equal(input.value, '');
  });

  test('streaming with empty input stops the run on the server', async () => {
    seedStreamingChat();
    setupDom();

    handleComposerPrimaryAction();
    await settle();

    assert.deepEqual(commands.map(command => command.action), ['stop']);
  });

  test('Stop with a queued follow-up stops the run and leaves the queue untouched', async () => {
    const chat = seedStreamingChat();
    setupDom();
    enqueueComposerMessageForTests(chat, {
      id: '22222222-2222-2222-2222-222222222222',
      text: STEER_TEXT,
      createdAt: 1,
    });

    handleComposerPrimaryAction();
    await settle();

    assert.deepEqual(commands.map(command => command.action), ['stop']);
    assert.equal(chat.pendingMessageQueue?.[0]?.text, STEER_TEXT);
  });

  test('mid-turn /compact is answered locally and keeps the draft', async () => {
    seedStreamingChat();
    const { input } = setupDom();
    input.value = '/compact keep the API decisions';

    handleComposerPrimaryAction();
    await settle();

    assert.deepEqual(commands, []);
    assert.equal(input.value, '/compact keep the API decisions');
  });

  test('explicit queue action does not steer', async () => {
    seedStreamingChat();
    const { input } = setupDom();
    input.value = STEER_TEXT;
    submitComposerFollowup('queue');
    await settle();
    assert.equal(commands[0]?.action, 'send');
    assert.equal(commands[0]?.mode, 'queue');
    assert.equal(commands[0]?.text, STEER_TEXT);
    assert.equal(input.value, '');
  });

  for (const [platform, modifier, placeholder] of [
    ['MacIntel', 'metaKey', '↵ to send, ⌘↵ to queue for later'],
    ['Win32', 'ctrlKey', '↵ to send, Ctrl+↵ to queue for later'],
    ['Linux x86_64', 'ctrlKey', '↵ to send, Ctrl+↵ to queue for later'],
  ]) {
    test(`${platform} queue shortcut matches the placeholder and queues without steering`, async () => {
      seedStreamingChat();
      const { input } = setupDom();
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform } });
      syncComposerFollowUpPlaceholder(true);
      assert.equal(input.placeholder, placeholder);
      input.value = STEER_TEXT;
      input.addEventListener('keydown', handleKey);
      input.dispatchEvent(new document.defaultView.KeyboardEvent('keydown', { key: 'Enter', [modifier]: true, bubbles: true }));
      await settle();
      assert.equal(commands[0]?.action, 'send');
      assert.equal(commands[0]?.mode, 'queue');
      assert.equal(commands[0]?.text, STEER_TEXT);
      assert.equal(input.value, '');
    });

    for (const guard of ['shiftKey', 'isComposing']) {
      test(`${platform} queue shortcut respects ${guard}`, async () => {
        seedStreamingChat();
        const { input } = setupDom();
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform } });
        input.value = STEER_TEXT;
        input.addEventListener('keydown', handleKey);
        input.dispatchEvent(new document.defaultView.KeyboardEvent('keydown', { key: 'Enter', [modifier]: true, [guard]: true, bubbles: true }));
        await settle();
        assert.deepEqual(commands, []);
        assert.equal(input.value, STEER_TEXT);
      });
    }
  }

  test('Enter after a steer cannot accidentally stop the run', async () => {
    seedStreamingChat();
    const { input } = setupDom();
    input.value = STEER_TEXT;
    input.addEventListener('keydown', handleKey);
    input.dispatchEvent(new document.defaultView.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    input.dispatchEvent(new document.defaultView.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    // A repeat before the composer clears is ignored, never a Stop.
    assert.equal(commands.length, 1);
    assert.ok(commands.every(command => command.action === 'steer' && command.text === STEER_TEXT));
    assert.equal(new Set(commands.map(command => command.clientRequestId)).size, 1);
  });

  test('IME Enter keeps composing instead of sending', async () => {
    seedStreamingChat();
    const { input } = setupDom();
    input.value = 'まだ入力中';
    input.addEventListener('keydown', handleKey);
    input.dispatchEvent(new document.defaultView.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    await settle();
    assert.deepEqual(commands, []);
    assert.equal(input.value, 'まだ入力中');
  });

  test('Enter with only an attachment does not stop the current reply', async () => {
    seedStreamingChat();
    const { input } = setupDom();
    pushAttachment({ id: 'file', name: 'notes.txt', kind: 'text', mimeType: 'text/plain', size: 5, text: 'notes' });
    input.addEventListener('keydown', handleKey);
    input.dispatchEvent(new document.defaultView.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    assert.deepEqual(commands.map(command => command.action), ['steer']);
    assert.equal(getPendingAttachments().length, 0);
    assert.match(commands[0]?.text, /<file name="notes.txt">/);
  });

  test('image-only steering uses Send and Enter without interrupting the current reply', async () => {
    seedStreamingChat();
    const { input } = setupDom();
    const dataUrl = 'data:image/png;base64,YWJjZA==';
    pushAttachment({ id: 'image', name: 'screen.png', kind: 'image', mimeType: 'image/png', size: 4, dataUrl });
    await submitComposerFollowup();
    await settle();
    assert.equal(input.value, '');
    assert.equal(getPendingAttachments().length, 0);
    assert.deepEqual(commands.map(command => command.action), ['steer']);
    assert.deepEqual(commands[0]?.images, [{ name: 'screen.png', dataUrl }]);
  });

  for (const pendingRead of [false, true]) {
    test(`mid-turn primary action sends ready attachments and preserves unfinished reads (reading=${pendingRead})`, async () => {
      seedStreamingChat();
      const { input } = setupDom();
      input.value = STEER_TEXT;
      pushAttachment({ id: 'file', name: 'notes.txt', kind: pendingRead ? 'error' : 'text', mimeType: 'text/plain', size: 5, text: 'notes', pendingRead });
      handleComposerPrimaryAction();
      await settle();
      assert.equal(input.value, pendingRead ? STEER_TEXT : '');
      assert.equal(getPendingAttachments().length, pendingRead ? 1 : 0);
      assert.deepEqual(commands.map(command => command.action), pendingRead ? [] : ['steer']);
    });
  }
});
