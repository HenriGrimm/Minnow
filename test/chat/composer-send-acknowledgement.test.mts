import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setPairedDevice } from '../../src/api/session-token.ts';
import { clearAttachments, getPendingAttachments, pushAttachment } from '../../src/attachments/store.ts';
import { sendMessageWithTools, sendProgrammaticChatText } from '../../src/chat/messaging.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { createEmptyChatObject, resetSessionPersistenceForTests, setSessionStateForTests } from '../../src/state/sessions.ts';
import { initComposerSkillHighlight } from '../../src/ui/composer-skill-highlight.ts';
import { syncComposerFromStreamingState } from '../../src/ui/composer-send.ts';
import { inlineComposerForInput, syncInlineComposerReferences } from '../../src/ui/composer-inline-references.ts';
import { applyComposerDraftForChat, handleComposerDraftInput } from '../../src/ui/composer-draft.ts';
import { initComposerPaste } from '../../src/ui/composer-paste.ts';
import { IMAGE_BUDGET_ERROR, MAX_PERSISTED_IMAGE_BYTES } from '../../src/attachments/attachment-image.ts';

const originalFetch = globalThis.fetch;
Object.assign(globalThis, { sessionStorage: window.sessionStorage });

function setup() {
  document.body.innerHTML = '<div id="chatArea"></div><textarea id="msgInput"></textarea><button id="sendBtn"><span id="sendIcon"></span><span id="sendStopIcon" class="hidden"></span></button>';
  const chat = createEmptyChatObject('model', 'C:/project');
  chat.chatCommandVersion = 1;
  chat.history = [{ role: 'user', content: 'Earlier message' }, { role: 'assistant', content: 'Earlier reply' }];
  chat.composerDraft = 'How is our DB setup?';
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
  const input = document.getElementById('msgInput') as HTMLTextAreaElement;
  input.value = chat.composerDraft;
  initComposerSkillHighlight(input);
  globalThis.fetch = async url => {
    if (String(url).endsWith('/commands')) {
      // Live execution can arrive before the POST acknowledgement.
      chat.agentExecution = { executionId: 'execution', status: 'running' } as any;
      syncComposerFromStreamingState();
      return Response.json({ receipt: { chatId: chat.id, commandId: 'accepted', revision: 1, state: 'running' } });
    }
    return Response.json({});
  };
  return { chat, input, button: document.getElementById('sendBtn') as HTMLButtonElement };
}

afterEach(async () => {
  await Promise.all([import('../../src/ui/sidebar.ts'), import('../../src/ui/chat-app.ts')]);
  await new Promise(resolve => setImmediate(resolve));
  globalThis.fetch = originalFetch;
  setPairedDevice(false);
  setStorageModeForTests(null);
  clearAttachments();
  resetSessionPersistenceForTests();
  setSessionStateForTests(null);
  sessionStorage.clear();
});

test('an accepted composer send clears visible text and restores Stop during an existing conversation', async () => {
  const { chat, input, button } = setup();
  await sendMessageWithTools();
  assert.equal(chat.composerDraft, undefined);
  assert.equal(input.value, '');
  assert.equal(input.parentElement?.querySelector('.composer-skill-highlight')?.textContent, '');
  assert.equal(button.getAttribute('aria-label'), 'Stop generating');
  assert.ok(button.classList.contains('send-btn--stop'));
  assert.ok(document.getElementById('sendIcon')?.classList.contains('hidden'));
});

test('pasting and sending one oversized screenshot includes the fitted image', async (t) => {
  const { chat, input } = setup();
  input.value = '';
  document.body.insertAdjacentHTML('beforeend', '<div id="attachPreview"></div>');
  const oversizedBytes = new Uint8Array(5 * 1024 * 1024);
  assert.ok(4 * Math.ceil(oversizedBytes.length / 3) > MAX_PERSISTED_IMAGE_BYTES);
  const fittedPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2kAAAAASUVORK5CYII=';
  let closed = false;
  // happy-dom supplies clipboard/file handling, but not raster decoding and encoding.
  const globals = {
    File: window.File,
    FileReader: window.FileReader,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    createImageBitmap: async () => ({ width: 3840, height: 2160, close: () => { closed = true; } }),
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else Reflect.deleteProperty(globalThis, name); });
  }
  t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', () => ({ drawImage() {} }));
  const encodes: number[][] = [];
  t.mock.method(window.HTMLCanvasElement.prototype, 'toBlob', function (this: HTMLCanvasElement, callback: BlobCallback, type: string) {
    assert.equal(type, 'image/png');
    encodes.push([this.width, this.height]);
    callback(new window.Blob([encodes.length === 1 ? oversizedBytes : Buffer.from(fittedPng, 'base64')], { type }));
  });

  initComposerPaste();
  const file = new window.File([oversizedBytes], 'image.png', { type: 'image/png' });
  const event = new window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files: [file], getData: () => '' } });
  input.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(getPendingAttachments()[0]?.pendingRead, true);
  for (let i = 0; getPendingAttachments()[0]?.pendingRead && i < 200; i++) await delay(5);

  const [attachment] = getPendingAttachments();
  assert.equal(attachment?.kind, 'image', attachment?.error);
  assert.equal(attachment.dataUrl, `data:image/png;base64,${fittedPng}`);
  assert.equal(document.querySelector('#attachPreview img')?.getAttribute('src'), attachment.dataUrl);
  assert.deepEqual(encodes[0], [3840, 2160]);
  assert.equal(encodes.length, 2);
  assert.ok(encodes[1][0] < 3840 && encodes[1][1] < 2160);
  assert.equal(closed, true);

  let sentImages: unknown;
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/commands')) return Response.json({});
    sentImages = JSON.parse(String(init?.body)).images;
    return Response.json({ receipt: { chatId: chat.id, commandId: 'accepted-screenshot', revision: 1, state: 'accepted' } });
  };
  await sendMessageWithTools();
  assert.deepEqual(sentImages, [{ name: attachment.name, dataUrl: attachment.dataUrl }]);
  assert.deepEqual(getPendingAttachments(), []);
});

test('the combined image budget is shown before send and clears after removing an image', async () => {
  const { input } = setup();
  document.body.insertAdjacentHTML('beforeend', '<div id="attachPreview"></div>');
  const dataUrl = 'data:image/png;base64,' + 'A'.repeat(MAX_PERSISTED_IMAGE_BYTES / 2);
  const image = { id: 'first', name: 'screenshot.png', kind: 'image' as const, dataUrl, size: 1, mimeType: 'image/png' };
  pushAttachment(image);
  pushAttachment({ ...image, id: 'second' });
  assert.equal(document.querySelector('#attachPreview [role=status]')?.textContent, IMAGE_BUDGET_ERROR);
  let sent = false;
  globalThis.fetch = async url => {
    if (String(url).endsWith('/commands')) sent = true;
    return Response.json({});
  };
  await sendMessageWithTools();
  assert.equal(sent, false);
  assert.equal(input.value, 'How is our DB setup?');
  assert.equal(getPendingAttachments().length, 2);
  document.querySelector<HTMLButtonElement>('[data-attachment-id="second"] .attach-chip-remove')?.click();
  assert.equal(document.querySelector('#attachPreview [role=status]'), null);
});

test('a managed programmatic send clears its composer surface on acknowledgement', async () => {
  const { chat, input, button } = setup();
  await sendProgrammaticChatText(chat, input.value, { composerSurface: { inputEl: input, sendBtnEl: button } });
  assert.equal(chat.composerDraft, undefined);
  assert.equal(input.value, '');
  assert.equal(input.parentElement?.querySelector('.composer-skill-highlight')?.textContent, '');
  assert.equal(button.getAttribute('aria-label'), 'Stop generating');
});

test('an acknowledged first send clears the visible composer while its reply runs', async () => {
  const { chat, input, button } = setup();
  chat.history = [];
  await sendMessageWithTools();
  assert.equal(chat.composerDraft, undefined);
  assert.equal(input.value, '');
  assert.equal(input.parentElement?.querySelector('.composer-skill-highlight')?.textContent, '');
  assert.equal(button.getAttribute('aria-label'), 'Stop generating');
});

test('a paired phone persists the new chat before its first send reaches the server', async () => {
  const { chat, input } = setup();
  delete chat.chatCommandVersion;
  delete chat.composerDraft;
  chat.history = [];
  setPairedDevice(true);
  setStorageModeForTests('server');
  const requests: string[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url) === '/api/config/sessions' && init?.method === 'PATCH') {
      const saved = JSON.parse(String(init.body)).chats.find((row: { id: string }) => row.id === chat.id);
      assert.equal(saved.workspacePath, chat.workspacePath);
      assert.equal(saved.composerDraft, undefined, 'the phone draft stays local');
      requests.push('save');
      return Response.json({ ok: true, revision: 3 });
    }
    if (String(url) === `/api/chats/${chat.id}/commands`) {
      assert.deepEqual(requests, ['save']);
      assert.ok(String(init?.body).includes('How is our DB setup?'));
      requests.push('send');
      return Response.json({ receipt: { chatId: chat.id, commandId: 'accepted-phone', revision: 1, state: 'accepted' } });
    }
    return Response.json({});
  };
  await sendMessageWithTools();
  assert.deepEqual(requests, ['save', 'send']);
  assert.equal(input.value, '');
});

test('sending plain text after removing a chat chip clears the inline editor too', async () => {
  const { chat, input } = setup();
  input.value = 'See #/app/code/chat?chatId=linked-chat';
  syncInlineComposerReferences(input);
  input.value = chat.composerDraft!;
  syncInlineComposerReferences(input);
  const editor = inlineComposerForInput(input)!;
  assert.equal(editor.textContent, input.value);
  await sendMessageWithTools();
  assert.equal(input.value, '');
  assert.equal(editor.textContent, '');
});

for (const programmatic of [false, true]) {
  const label = programmatic ? 'programmatic' : 'composer';
  test(`an accepted ${label} send preserves text typed before draft tracking catches up`, async () => {
    const { chat, input, button } = setup();
    let acknowledge!: () => void;
    let dispatched!: () => void;
    const command = new Promise<void>(resolve => { dispatched = resolve; });
    globalThis.fetch = async url => {
      if (!String(url).endsWith('/commands')) return Response.json({});
      dispatched();
      await new Promise<void>(resolve => { acknowledge = resolve; });
      return Response.json({ receipt: { chatId: chat.id, commandId: 'accepted-newer', revision: 2, state: 'accepted' } });
    };
    const sending = programmatic
      ? sendProgrammaticChatText(chat, input.value, { composerSurface: { inputEl: input, sendBtnEl: button } })
      : sendMessageWithTools();
    await command;
    assert.equal(input.value, '', 'the composer clears while delivery is pending');
    assert.equal(input.parentElement?.querySelector('.composer-skill-highlight')?.textContent, '');
    input.value = 'A newer draft';
    acknowledge();
    await sending;
    assert.equal(input.value, 'A newer draft');
    handleComposerDraftInput();
    assert.equal(chat.composerDraft, 'A newer draft');
  });

  test(`a rejected ${label} send preserves its draft and attachment`, async () => {
    const { chat, input } = setup();
    const attachment = { id: 'note', name: 'note.txt', kind: 'text' as const, text: 'Details', size: 7, mimeType: 'text/plain' };
    pushAttachment(attachment);
    globalThis.fetch = async url => String(url).endsWith('/commands')
      ? Response.json({ error: { message: 'Model unavailable' } }, { status: 400 }) : Response.json({});
    if (programmatic) {
      await assert.rejects(sendProgrammaticChatText(chat, input.value, { validAttachments: [attachment] }), /Model unavailable/);
    } else {
      await sendMessageWithTools();
    }
    assert.equal(input.value, 'How is our DB setup?');
    assert.equal(chat.composerDraft, input.value);
    assert.equal(getPendingAttachments()[0]?.id, attachment.id);
    assert.match(input.parentElement?.querySelector('.composer-skill-highlight')?.textContent ?? '', /How is our DB setup\?/);
  });

  test(`a rejected ${label} send leaves a newer draft intact`, async () => {
    const { chat, input } = setup();
    let rejectDelivery!: () => void;
    let dispatched!: () => void;
    const command = new Promise<void>(resolve => { dispatched = resolve; });
    globalThis.fetch = async url => {
      if (!String(url).endsWith('/commands')) return Response.json({});
      dispatched();
      await new Promise<void>(resolve => { rejectDelivery = resolve; });
      return Response.json({ error: { message: 'Model unavailable' } }, { status: 400 });
    };
    const sending = programmatic ? sendProgrammaticChatText(chat, input.value) : sendMessageWithTools();
    const settled = programmatic ? assert.rejects(sending, /Model unavailable/) : sending;
    await command;
    assert.equal(input.value, '');
    input.value = 'Keep my new draft';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    rejectDelivery();
    await settled;
    assert.equal(input.value, 'Keep my new draft');
    assert.equal(chat.composerDraft, input.value);
  });

  test(`acknowledging a ${label} send after switching chats clears only the submitted draft`, async () => {
    const { chat, input } = setup();
    let acknowledge!: () => void;
    let dispatched!: () => void;
    const command = new Promise<void>(resolve => { dispatched = resolve; });
    globalThis.fetch = async url => {
      if (!String(url).endsWith('/commands')) return Response.json({});
      dispatched();
      await new Promise<void>(resolve => { acknowledge = resolve; });
      return Response.json({ receipt: { chatId: chat.id, commandId: 'accepted-switch', revision: 3, state: 'accepted' } });
    };
    const sending = programmatic ? sendProgrammaticChatText(chat, input.value) : sendMessageWithTools();
    await command;
    const other = createEmptyChatObject('model', 'C:/project');
    other.composerDraft = 'Other chat draft';
    setSessionStateForTests({ version: 6, activeId: other.id, sidebarCollapsed: false, chats: [chat, other] });
    applyComposerDraftForChat(other);
    acknowledge();
    await sending;
    assert.equal(input.value, 'Other chat draft');
    assert.equal(chat.composerDraft, undefined);
    setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat, other] });
    applyComposerDraftForChat(chat);
    assert.equal(input.value, '');
  });
}

test('programmatic sends can keep the active composer explicitly', async () => {
  const { chat, input } = setup();
  await sendProgrammaticChatText(chat, 'Background instruction', { clearComposerOnSend: false });
  assert.equal(chat.composerDraft, 'How is our DB setup?');
  assert.equal(input.value, chat.composerDraft);
});
