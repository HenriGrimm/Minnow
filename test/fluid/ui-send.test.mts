import '../tools/install-dom-before-imports.mts';
import { HASH, fakeEngine, flush, installFluidGlobals, previewChoice } from './ui-fixtures.mts';
installFluidGlobals();

import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { setPairedDevice } from '../../src/api/session-token.ts';
import { clearAttachments } from '../../src/attachments/store.ts';
import { sendMessageWithTools } from '../../src/chat/messaging.ts';
import { setRemoteChatRunning } from '../../src/chat/remote-turn-state.ts';
import { getFirstMessageSubmission } from '../../src/chat/first-message-submission.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { pressFluid, resetFluidControllerForTests, setFluidControllerDepsForTests } from '../../src/fluid/ui/controller.ts';
import { FLUID_CHOICE_STORAGE_KEY, saveFluidChoice } from '../../src/fluid/ui/choice-store.ts';
import { fluidStagedCount } from '../../src/fluid/ui/hooks.ts';
import { initFluidComposerButton } from '../../src/fluid/ui/button.ts';
import { createEmptyChatObject, resetSessionPersistenceForTests, setSessionStateForTests } from '../../src/state/sessions.ts';
import { shouldAllowComposerPrimaryAction, shouldSubmitComposerOnEnter } from '../../src/ui/composer-send.ts';
import type { Chat } from '../../src/types.ts';

const originalFetch = globalThis.fetch;
Object.assign(globalThis, { sessionStorage: window.sessionStorage });

let fake: ReturnType<typeof fakeEngine>;
let bodies: Record<string, unknown>[];
let chat: Chat;

function setup(history: Chat['history']) {
  document.body.innerHTML = `
    <div id="chatArea"></div>
    <div class="input-bar">
      <div class="input-bar-composer">
        <div id="attachPreview"></div>
        <div class="input-row"><textarea id="msgInput"></textarea></div>
      </div>
      <div id="composerInsetActions"><button id="btnComposerMic" type="button"></button></div>
      <button id="sendBtn"><span id="sendIcon"></span><span id="sendStopIcon" class="hidden"></span></button>
    </div>`;
  chat = createEmptyChatObject('model', 'C:/project');
  chat.chatCommandVersion = 1;
  chat.history = history;
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
  initFluidComposerButton();
  fake = fakeEngine();
  setFluidControllerDepsForTests({
    loadEngine: async () => fake.engine,
    activeChatId: () => chat.id,
    prepareChat: async () => {},
    vision: () => true,
    destination: () => ({ local: true, label: 'Stays on this machine' }),
    toast: () => {},
    composerChanged: () => {},
    submit: () => {},
    bridge: () => undefined,
    reducedMotion: () => true,
    openModelPicker: () => {},
  });
  bodies = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/commands')) {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ receipt: { chatId: chat.id, commandId: `accepted-${bodies.length}`, revision: bodies.length, state: 'accepted' } });
    }
    return Response.json({});
  };
}

async function stageClip(): Promise<string> {
  saveFluidChoice(chat.id, previewChoice());
  await pressFluid(chat.id);
  await flush();
  await pressFluid(chat.id);
  await flush();
  assert.ok(fluidStagedCount(chat.id) > 0, 'a clip is staged');
  return fake.session().session.clipId;
}

beforeEach(() => {
  localStorage.removeItem(FLUID_CHOICE_STORAGE_KEY);
});

afterEach(async () => {
  resetFluidControllerForTests();
  setFluidControllerDepsForTests(null);
  setRemoteChatRunning(chat.id, false, 'managed');
  await Promise.all([import('../../src/ui/sidebar.ts'), import('../../src/ui/chat-app.ts')]);
  await new Promise((resolve) => setImmediate(resolve));
  globalThis.fetch = originalFetch;
  setPairedDevice(false);
  setStorageModeForTests(null);
  clearAttachments();
  resetSessionPersistenceForTests();
  setSessionStateForTests(null);
  sessionStorage.clear();
});

const EARLIER: Chat['history'] = [{ role: 'user', content: 'Earlier message' }, { role: 'assistant', content: 'Earlier reply' }];

test('a staged clip sends with empty text; the refs ride the send and the card clears', async () => {
  setup(EARLIER);
  assert.equal(shouldSubmitComposerOnEnter(''), false);
  const clipId = await stageClip();
  assert.equal(shouldSubmitComposerOnEnter(''), true);
  assert.equal(shouldAllowComposerPrimaryAction(''), true);

  await sendMessageWithTools();
  assert.equal(bodies.length, 1);
  const [body] = bodies;
  assert.equal(body!.action, 'send');
  assert.equal(body!.text, '', 'the server appends the placeholder, not the client');
  assert.deepEqual(body!.fluid, [{ clipId, storyboard: HASH }]);
  assert.equal(fake.calls.freeze, 1);
  assert.equal(fluidStagedCount(chat.id), 0);
  assert.ok(!document.querySelector('.fluid-card'));
});

test('text and a clip go together, and a steer carries the clip too', async () => {
  setup(EARLIER);
  const clipId = await stageClip();
  setRemoteChatRunning(chat.id, true, 'managed');
  const input = document.getElementById('msgInput') as HTMLTextAreaElement;
  input.value = 'the dropdown jumps here';
  await sendMessageWithTools();
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]!.action, 'steer');
  assert.equal(bodies[0]!.text, 'the dropdown jumps here');
  assert.deepEqual(bodies[0]!.fluid, [{ clipId, storyboard: HASH }]);
});

test('a freeze failure sends nothing and keeps the clip with its error', async () => {
  setup(EARLIER);
  await stageClip();
  fake.engine.freeze = async () => { throw new Error('upload failed'); };
  const input = document.getElementById('msgInput') as HTMLTextAreaElement;
  input.value = 'look';
  await sendMessageWithTools();
  assert.equal(bodies.length, 0);
  assert.equal(fluidStagedCount(chat.id), 1);
  assert.equal(document.querySelector<HTMLElement>('.fluid-card')?.dataset.status, 'error');
  assert.match(document.querySelector('.fluid-card__status')?.textContent ?? '', /upload failed/);
  assert.equal(input.value, 'look', 'the draft stays');

  fake.engine.freeze = async () => ({ storyboard: HASH });
  await sendMessageWithTools();
  assert.equal(bodies.length, 1);
  assert.equal(fluidStagedCount(chat.id), 0);
});

test('the first message shows the clip in its pending bubble while it sends', async () => {
  setup([]);
  const clipId = await stageClip();
  let pendingRefs: unknown;
  let pendingTiles = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/commands')) {
      pendingRefs = getFirstMessageSubmission(chat)?.fluid;
      pendingTiles = document.querySelectorAll('.msg .fluid-h-clip .fluid-th').length;
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ receipt: { chatId: chat.id, commandId: 'accepted', revision: 1, state: 'accepted' } });
    }
    return Response.json({});
  };
  await sendMessageWithTools();
  assert.deepEqual(pendingRefs, [{ clipId, storyboard: '' }]);
  assert.ok(pendingTiles > 0, 'the pending bubble draws the card tiles');
  assert.deepEqual(bodies[0]!.fluid, [{ clipId, storyboard: HASH }]);
});
