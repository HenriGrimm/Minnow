import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createChatTurnRegistry } from '../../server/chat-turns/middleware.js';
import { acquireChatTurn, isChatOwnedElsewhere, refreshRemoteChatTurns } from '../../src/chat/turn-ownership.ts';
import { isChatRunningRemotely, setRemoteChatTurns } from '../../src/chat/remote-turn-state.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { createEmptyChatObject, setSessionStateForTests } from '../../src/state/sessions.ts';
import { syncComposerFromStreamingState } from '../../src/ui/composer-send.ts';
import { streamingChatIds } from '../../src/app-state.ts';

const CHAT = '11111111-1111-1111-1111-111111111111';
const originalFetch = globalThis.fetch;
const originalNow = Date.now;

function installRegistry(registry: ReturnType<typeof createChatTurnRegistry>): void {
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), '/api/chat-turns');
    if (!init?.body) return Response.json({ turns: registry.list() });
    const { action, chatId, ownerId } = JSON.parse(String(init.body));
    if (action === 'release') { registry.release(chatId, ownerId); return Response.json({ ok: true }); }
    const ok = action === 'claim' ? registry.claim(chatId, ownerId) : registry.renew(chatId, ownerId);
    return Response.json({ ok, leaseMs: 30_000 }, { status: ok ? 200 : 409 });
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  setStorageModeForTests('localStorage');
  setSessionStateForTests(null);
  setRemoteChatTurns([]);
});

test('lease client renews/releases on the server and excludes its own turn from observer status', async () => {
  const registry = createChatTurnRegistry({ generations: () => [] });
  setStorageModeForTests('server');
  installRegistry(registry);
  const lease = await acquireChatTurn(CHAT);
  try {
    assert.ok(lease);
    await refreshRemoteChatTurns();
    assert.equal(isChatRunningRemotely(CHAT), false);
    assert.equal(await isChatOwnedElsewhere(CHAT), false);
    assert.equal(registry.claim(CHAT, 'phone'), false);
    await lease.check();
  } finally {
    await lease?.release();
    await lease?.release();
    assert.deepEqual(registry.list(), []);
  }
});

test('remote streaming retains composer controls without creating a local runner', () => {
  const chat = createEmptyChatObject('m1');
  chat.id = CHAT;
  setSessionStateForTests({ version: 6, activeId: CHAT, chats: [chat], sidebarCollapsed: false });
  const input = document.createElement('textarea');
  input.id = 'msgInput';
  const send = document.createElement('button');
  send.id = 'sendBtn';
  document.body.replaceChildren(input, send);
  setRemoteChatTurns([CHAT]);
  syncComposerFromStreamingState();
  assert.equal(input.disabled, false);
  assert.equal(send.disabled, false);
  assert.equal(send.getAttribute('aria-label'), 'Stop generating');
  assert.equal(streamingChatIds.has(CHAT), false);
  setRemoteChatTurns([]);
  syncComposerFromStreamingState();
  assert.equal(input.disabled, false);
  assert.equal(send.disabled, false);
  assert.equal(send.getAttribute('aria-label'), 'Send message');
});
