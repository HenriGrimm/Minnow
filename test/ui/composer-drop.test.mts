/**
 * Composer drop: OS files as this-turn attachments; editor/browser tabs as durable chat links.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { CHAT_DRAG_MIME } from '../../src/attachments/chat-drag.ts';
import { CODE_SELECTION_MIME } from '../../src/attachments/code-selection-drag.ts';
import { WORKSPACE_FILE_MIME } from '../../src/attachments/workspace-ref.ts';
import { resetSessionPersistenceForTests, sessionState } from '../../src/state/sessions.ts';
import { clearAttachments, getPendingAttachments } from '../../src/attachments/store.ts';
import { PREVIEW_TAB_MIME, VIEWER_TAB_MIME, resetTabDragForTests } from '../../src/attachments/tab-drag.ts';
import { bindNewThreadDrop, initComposerDrop, type ComposerDrop } from '../../src/ui/composer-drop.ts';
import { syncChatLinkChipsFromChat } from '../../src/ui/chat-link-chips.ts';
import {
  createEmptyChatObject,
  setSessionStateForTests,
} from '../../src/state/sessions.ts';

function setupNestedCodeComposerDom(): { input: HTMLTextAreaElement; window: Window } {
  const window = new Window();
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.window = window as unknown as Window & typeof globalThis.window;
  globalThis.File = window.File;
  globalThis.FileReader = window.FileReader;
  globalThis.DragEvent = window.DragEvent;

  const viewport = document.createElement('div');
  viewport.className = 'chat-viewport';
  const chatArea = document.createElement('main');
  chatArea.id = 'chatArea';
  viewport.appendChild(chatArea);
  document.body.appendChild(viewport);

  const inputBar = document.createElement('div');
  inputBar.className = 'input-bar';

  const composer = document.createElement('div');
  composer.className = 'input-bar-composer';

  const chips = document.createElement('div');
  chips.id = 'chatLinkChips';
  chips.className = 'chat-link-chips hidden';

  const input = document.createElement('textarea');
  input.id = 'msgInput';

  composer.appendChild(chips);
  const wrap = document.createElement('div');
  wrap.className = 'input-wrap';
  wrap.append(input);
  composer.appendChild(wrap);
  inputBar.append(composer);
  document.body.appendChild(inputBar);

  return { input, window };
}

function seedChat() {
  const chat = createEmptyChatObject('');
  chat.id = 'chat-drop-links';
  setSessionStateForTests({
    version: 6,
    activeId: chat.id,
    sidebarCollapsed: false,
    chats: [chat],
  });
  return chat;
}

/** Minimal DataTransfer for drop simulation (happy-dom lacks full DnD APIs). */
function makeFileDropTransfer(...items: File[]): DataTransfer {
  const files = Object.assign([...items], {
    item: (index: number) => items[index] ?? null,
  });
  return {
    types: ['Files'],
    files: files as unknown as FileList,
    getData: () => '',
    dropEffect: 'none',
    effectAllowed: 'all',
  } as DataTransfer;
}

function makeTypedTransfer(data: Record<string, string>): DataTransfer {
  return {
    types: Object.keys(data),
    files: [] as unknown as FileList,
    getData: (type: string) => data[type] ?? '',
    dropEffect: 'none',
    effectAllowed: 'copyMove',
  } as DataTransfer;
}

function drag(target: Element, type: string, transfer: DataTransfer): void {
  const event = new DragEvent(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: transfer });
  target.dispatchEvent(event);
}

describe('initComposerDrop', () => {
  let testWindow: Window | undefined;

  afterEach(() => {
    clearAttachments();
    resetTabDragForTests();
    resetSessionPersistenceForTests();
    setSessionStateForTests(null);
    document.body.replaceChildren();
    testWindow?.close();
    testWindow = undefined;
  });

  it('keeps one cue across nested targets and sibling roots, then attaches once without editing the draft', async () => {
    const { input, window } = setupNestedCodeComposerDom(); testWindow = window;
    seedChat();
    input.value = 'Keep this draft';
    input.setSelectionRange(2, 5);
    initComposerDrop();
    const area = document.getElementById('chatArea')!;
    const names = ['a.md', 'b.md', 'c.md'];
    const transfer = makeFileDropTransfer(...names.map(name => new File([name], name, { type: 'text/markdown' })));
    drag(area, 'dragenter', transfer);
    const hint = document.querySelector('.composer-drop-hint')!;
    assert.equal(hint.textContent, 'Drop to attach');
    assert.ok(hint.querySelector('.fi-rr-clip'));
    assert.deepEqual([...document.querySelectorAll('.composer-drop-active')], [input.closest('.input-bar')]);
    drag(input, 'dragenter', transfer);
    drag(area, 'dragleave', transfer);
    drag(input, 'dragover', transfer);
    assert.equal(document.querySelector('.composer-drop-hint'), hint);
    drag(area, 'dragenter', transfer);
    drag(input, 'dragleave', transfer);
    assert.equal(document.querySelector('.composer-drop-hint'), hint);
    drag(area, 'drop', transfer);
    assert.equal(document.querySelector('.composer-drop-active, .composer-drop-hint'), null);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(getPendingAttachments().map(file => file.name), names);
    assert.equal(input.value, 'Keep this draft');
    assert.deepEqual([input.selectionStart, input.selectionEnd], [2, 5]);
  });

  it('targets the moved composer from a newly mounted transcript, not a nested edit field', () => {
    const { input, window } = setupNestedCodeComposerDom(); testWindow = window;
    initComposerDrop();
    const shell = document.createElement('section');
    const viewport = document.createElement('div');
    viewport.className = 'chat-viewport';
    const editor = document.createElement('textarea');
    editor.readOnly = true;
    viewport.append(editor);
    shell.append(viewport, input.closest('.input-bar')!);
    document.body.append(shell);
    initComposerDrop(shell);
    const transfer = makeFileDropTransfer(new File(['text'], 'a.md'));
    drag(viewport, 'dragenter', transfer);
    assert.equal(document.querySelector('.composer-drop-active'), input.closest('.input-bar'));
    drag(viewport, 'dragleave', transfer);
    assert.equal(document.querySelector('.composer-drop-hint'), null);
  });

  it('clears on exit, cancellation, outside drop and read-only changes; sidebar feedback stays separate', () => {
    const { input, window } = setupNestedCodeComposerDom(); testWindow = window;
    initComposerDrop();
    const button = document.createElement('button');
    document.body.append(button);
    bindNewThreadDrop(button, () => assert.fail('unexpected drop'));
    const transfer = makeFileDropTransfer(new File(['text'], 'a.md'));
    for (const cancel of [
      () => drag(input, 'dragleave', transfer),
      () => drag(document.body, 'dragend', transfer),
      () => drag(document.body, 'drop', transfer),
      () => window.dispatchEvent(new window.Event('blur')),
      () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })),
      () => { input.readOnly = true; drag(input, 'dragover', transfer); },
    ]) {
      drag(input, 'dragover', transfer);
      assert.ok(document.querySelector('.composer-drop-hint'));
      cancel();
      assert.equal(document.querySelector('.composer-drop-active, .composer-drop-hint'), null);
    }
    input.readOnly = false;
    drag(input, 'dragenter', transfer);
    drag(button, 'dragenter', transfer);
    drag(input, 'dragleave', transfer);
    assert.equal(document.querySelector('.composer-drop-active'), button);
    assert.equal(document.querySelector('.composer-drop-hint'), null);
    drag(button, 'dragleave', transfer);
    assert.equal(document.querySelector('.composer-drop-active'), null);
  });

  it('labels internal references and links without promising an OS file attachment', () => {
    const { input, window } = setupNestedCodeComposerDom(); testWindow = window;
    initComposerDrop();
    for (const [type, label] of [
      [WORKSPACE_FILE_MIME, 'Drop to reference file'],
      [CODE_SELECTION_MIME, 'Drop to reference code'],
      [CHAT_DRAG_MIME, 'Drop to link chat'],
      [VIEWER_TAB_MIME, 'Drop to pin link'],
    ] as const) {
      const transfer = makeTypedTransfer({ [type]: '' });
      drag(input, 'dragover', transfer);
      assert.equal(document.querySelector('.composer-drop-hint')?.textContent, label);
      assert.equal(transfer.dropEffect, type === CHAT_DRAG_MIME ? 'link' : 'copy');
      drag(input, 'dragleave', transfer);
    }
    drag(input, 'dragover', makeTypedTransfer({ 'text/plain': 'plain text' }));
    assert.equal(document.querySelector('.composer-drop-active'), null);
  });

  it('captures dropped file bytes before opening a thread, even from a read-only chat', async () => {
    const { input, window } = setupNestedCodeComposerDom(); testWindow = window;
    const source = seedChat();
    input.readOnly = true;
    const button = document.createElement('button');
    const captured: ComposerDrop[] = [];
    bindNewThreadDrop(button, drop => captured.push(drop));
    const dispatchDrop = (transfer: DataTransfer) => {
      const event = new DragEvent('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: transfer });
      button.dispatchEvent(event);
      return event.defaultPrevented;
    };

    assert.equal(dispatchDrop(makeTypedTransfer({ 'text/plain': 'not an attachment' })), false);
    assert.equal(dispatchDrop(makeTypedTransfer({ [VIEWER_TAB_MIME]: '{}' })), true);
    assert.equal(captured.length, 0);
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    const transfer = makeFileDropTransfer(file);
    assert.equal(dispatchDrop(transfer), true);
    assert.equal(captured.length, 1);
    assert.equal(getPendingAttachments().length, 0);
    Object.defineProperty(transfer, 'files', { value: [] });
    const target = createEmptyChatObject('');
    sessionState!.chats.push(target);
    sessionState!.activeId = target.id;
    input.readOnly = false;
    captured[0]!(input);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(getPendingAttachments()[0]?.name, 'note.txt');
    // A user attachment is first-party: marker-escaped, not fenced (ddf79e572).
    assert.equal(getPendingAttachments()[0]?.text, 'hello');
    assert.equal(source.history.length, 0);
    assert.equal(target.history.length, 0);
  });

  it('a disabled inspect-only composer rejects files and durable tab links before any mutation', async () => {
    const setup = setupNestedCodeComposerDom(); testWindow = setup.window;
    const chat = seedChat(); setup.input.disabled = true; initComposerDrop();
    const target = setup.input.closest('.input-bar')!;
    for (const transfer of [makeFileDropTransfer(new File(['text'], 'a.txt', { type: 'text/plain' })),
      makeTypedTransfer({ [VIEWER_TAB_MIME]: JSON.stringify({ kind: 'file', path: 'src/a.ts', label: 'a.ts' }) })]) {
      const event = new window.DragEvent('drop', { bubbles: true, cancelable: true }); Object.defineProperty(event, 'dataTransfer', { value: transfer });
      target.dispatchEvent(event); assert.equal(event.defaultPrevented, true);
    }
    await Promise.resolve();
    assert.deepEqual(getPendingAttachments(), []); assert.equal(chat.links, undefined);
    assert.equal(target.classList.contains('composer-drop-active'), false);
  });

  it('links a sidebar chat in the unsent draft from the composer or transcript', () => {
    const { input, window } = setupNestedCodeComposerDom(); testWindow = window;
    const chat = seedChat();
    const source = createEmptyChatObject(''); source.id = 'source-chat'; source.name = 'Source chat';
    sessionState!.chats.push(source);
    input.value = 'Before after'; input.setSelectionRange(7, 7);
    initComposerDrop();
    const transfer = makeTypedTransfer({ [CHAT_DRAG_MIME]: source.id, 'text/plain': source.id });
    const over = new DragEvent('dragover', { bubbles: true, cancelable: true });
    Object.defineProperty(over, 'dataTransfer', { value: { ...transfer, getData: () => '' } });
    input.dispatchEvent(over);
    assert.equal(over.defaultPrevented, true);
    assert.equal(document.querySelector('.input-bar')!.classList.contains('composer-drop-active'), true);
    for (const target of [input, document.querySelector('.chat-viewport')!]) {
      const event = new DragEvent('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: transfer }); target.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
    }
    assert.equal(input.value, 'Before #/app/code/chat?chatId=source-chat\nafter');
    assert.equal(chat.composerDraft, input.value);
    assert.equal(chat.history.length, 0);
    assert.equal(source.composerDraft, undefined);
    assert.equal(getPendingAttachments().length, 0);
    assert.equal(document.querySelector('.input-bar')!.classList.contains('composer-drop-active'), false);
  });

  it('rejects self, missing and disabled chat-reference drops', () => {
    const { input, window } = setupNestedCodeComposerDom(); testWindow = window;
    const chat = seedChat(); initComposerDrop();
    const source = createEmptyChatObject(''); source.id = 'source'; sessionState!.chats.push(source);
    for (const id of [chat.id, 'missing', source.id]) {
      input.disabled = id === source.id;
      const event = new DragEvent('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: makeTypedTransfer({ [CHAT_DRAG_MIME]: id }) });
      input.dispatchEvent(event);
    }
    assert.equal(input.value, ''); assert.equal(chat.composerDraft, undefined);
  });

  it('adds one attachment when an external file is dropped on a nested composer', async () => {
    const { input, window } = setupNestedCodeComposerDom();
    testWindow = window;
    initComposerDrop();

    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    const transfer = makeFileDropTransfer(file);
    const event = new DragEvent('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: transfer });

    input.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(getPendingAttachments().length, 1);
    assert.equal(getPendingAttachments()[0]?.name, 'note.txt');
  });

  it('pins a file chip when an editor tab is dropped on the composer', () => {
    const { input, window } = setupNestedCodeComposerDom();
    testWindow = window;
    const chat = seedChat();
    initComposerDrop();

    const transfer = makeTypedTransfer({
      [VIEWER_TAB_MIME]: JSON.stringify({
        kind: 'file',
        path: 'src/main.ts',
        label: 'main.ts',
      }),
      'text/plain': 'file:src/main.ts',
    });
    const event = new DragEvent('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: transfer });
    input.dispatchEvent(event);

    assert.equal(chat.links?.length, 1);
    assert.equal(chat.links?.[0]?.kind, 'file');
    assert.equal(chat.links?.[0]?.path, 'src/main.ts');
    assert.equal(getPendingAttachments().length, 0);
    const chip = document.querySelector('#chatLinkChips .code-ref-link');
    assert.ok(chip);
    assert.match(chip.textContent ?? '', /main\.ts/);
  });

  it('pins a URL chip when a browser tab is dropped on the transcript', () => {
    const { window } = setupNestedCodeComposerDom();
    testWindow = window;
    const chat = seedChat();
    initComposerDrop();

    const transfer = makeTypedTransfer({
      [PREVIEW_TAB_MIME]: JSON.stringify({
        kind: 'url',
        url: 'https://example.com/docs',
        label: 'example.com',
      }),
      'text/plain': 'preview:tab-1',
    });
    const event = new DragEvent('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: transfer });
    document.querySelector('.chat-viewport')!.dispatchEvent(event);

    assert.equal(chat.links?.length, 1);
    assert.equal(chat.links?.[0]?.kind, 'url');
    assert.equal(chat.links?.[0]?.url, 'https://example.com/docs');
    const chip = document.querySelector('#chatLinkChips .code-ref-link');
    assert.ok(chip);
    assert.match(chip.textContent ?? '', /example\.com/);
  });

  it('paints persisted links after a simulated reload', () => {
    const { window } = setupNestedCodeComposerDom();
    testWindow = window;
    const chat = seedChat();
    chat.links = [
      {
        id: '11111111-1111-1111-1111-111111111111',
        kind: 'file',
        path: 'src/main.ts',
        label: 'main.ts',
        addedAt: 1,
      },
    ];
    syncChatLinkChipsFromChat(chat);
    const chip = document.querySelector('#chatLinkChips .code-ref-link');
    assert.ok(chip);
    assert.match(chip.textContent ?? '', /main\.ts/);
    assert.equal(document.getElementById('chatLinkChips')?.classList.contains('hidden'), false);
  });
});
