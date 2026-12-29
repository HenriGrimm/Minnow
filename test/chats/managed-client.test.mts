import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { createEmptyChatObject, setSessionStateForTests, resetSessionPersistenceForTests, touchChat, scheduleSaveSessions } from '../../src/state/sessions.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { sendRemoteChatCommand, shouldRelayChat } from '../../src/chat/remote-chat-client.ts';
import { setPairedDevice } from '../../src/api/session-token.ts';
import { encodeModelSelectKey } from '../../src/lib/model-select-key.ts';
import { sendProgrammaticChatText } from '../../src/chat/messaging.ts';
import { forkManagedChat, rewriteManagedChatHistory, sendManagedChatAction } from '../../src/chat/managed-chat-client.ts';
import { createTurnChanges } from '../../src/ui/chat-turn-changes.ts';
import { maybeContinueGoalAfterTurn } from '../../src/chat/goal/evaluate.ts';
import { registerPluginSlashCommand } from '../../src/chat/slash-commands/registry.ts';
import { sendMessageWithTools } from '../../src/chat/messaging.ts';
import { attachMessageActions, closeMessageActionsMenu } from '../../src/ui/message-actions.ts';
import { readAgentConversationsCapability } from '../../src/config/agent-conversations-enabled.ts';
import { startManagedChatBridge } from '../../src/chat/managed-chat-bridge.ts';
import { refreshSkillCatalog } from '../../src/skills/client.ts';
import { setLocalServerAvailable } from '../../src/tools/config.ts';
import { syncComposerPinnedSkillFromActiveChat } from '../../src/ui/composer-pinned-skill.ts';

const fetchBefore = globalThis.fetch;
Object.assign(globalThis, { sessionStorage: window.sessionStorage });
const chatId = 'managed-client-test';
function setup() {
  const chat = createEmptyChatObject('model');
  chat.id = chatId;
  chat.chatCommandVersion = 1;
  chat.profileReference = { profileId: 'profile', profileVersion: 3 };
  setSessionStateForTests({ version: 6, activeId: chatId, sidebarCollapsed: false, chats: [chat] });
  setPairedDevice(false);
  return chat;
}
afterEach(async () => {
  await import('../../src/state/issues-store.ts');
  globalThis.fetch = fetchBefore;
  resetSessionPersistenceForTests();
  setSessionStateForTests(null);
  sessionStorage.clear();
  closeMessageActionsMenu();
});

test('an idle managed child admits text/files/images once through server ownership', async () => {
  setup();
  assert.equal(shouldRelayChat(chatId), true);
  const bodies: any[] = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), `/api/chats/${chatId}/commands`);
    bodies.push(JSON.parse(options!.body as string));
    if (bodies.length === 1) throw new TypeError('lost admission receipt');
    return Response.json({ receipt: { commandId: 'admitted', chatId, state: 'running', revision: 1, disposition: 'started' } });
  };
  await sendRemoteChatCommand(chatId, 'send', { text: 'Inspect', attachments: [
    { id: 'text', name: 'file.txt', kind: 'text', size: 4, mimeType: 'text/plain', text: 'body' },
    { id: 'image', name: 'view.png', kind: 'image', size: 4, mimeType: 'image/png', dataUrl: 'data:image/png;base64,YWJjZA==' },
  ] });
  assert.deepEqual(bodies[0], bodies[1]);
  assert.match(bodies[0].text, /<file name="file.txt">\nbody/);
  assert.match(bodies[0].text, /\[image: view.png\]/);
  assert.equal(bodies[0].images[0].dataUrl, 'data:image/png;base64,YWJjZA==');
  assert.equal(bodies[0].provenance, undefined, 'server stamps authorship');
});

test('a /word that names no skill is sent as text, and a skill added since the catalog loaded still runs', async () => {
  setup();
  let skills: object[] = [];
  const bodies: any[] = [];
  globalThis.fetch = async (url, options) => {
    if (String(url) === '/api/skills') return Response.json({ skills });
    bodies.push(JSON.parse(String(options?.body)));
    return Response.json({ receipt: { commandId: 'sent', chatId, state: 'running', revision: 1 } });
  };
  setLocalServerAvailable(true);
  try {
    await sendManagedChatAction(chatId, 'send', { text: 'Switch to docs. everyone else uses /docs' });
    assert.equal(bodies[0].text, 'Switch to docs. everyone else uses /docs');
    assert.equal(bodies[0].intent.skill, null);
    skills = [{ id: 'docs', label: 'Docs', description: 'Docs', source: 'user' }];
    await sendManagedChatAction(chatId, 'send', { text: '/docs tidy up' });
    assert.equal(bodies[1].intent.skill.id, 'docs');
    assert.equal(bodies[1].intent.skill.input, 'tidy up');
  } finally {
    setLocalServerAvailable(false);
    await refreshSkillCatalog();
  }
});

test('managed steering sends image-only content with stable image bytes across a lost acknowledgement', async () => {
  setup();
  const bodies: any[] = [];
  globalThis.fetch = async (_url, options) => {
    bodies.push(JSON.parse(String(options?.body)));
    if (bodies.length === 1) throw new TypeError('lost receipt');
    return Response.json({ receipt: { commandId: 'steered-image', chatId, state: 'queued', revision: 1 } });
  };
  const dataUrl = 'data:image/png;base64,YWJjZA==';
  await sendManagedChatAction(chatId, 'steer', { text: '', attachments: [
    { id: 'image', name: 'screen.png', kind: 'image', size: 4, mimeType: 'image/png', dataUrl },
  ] });
  assert.deepEqual(bodies[0], bodies[1]);
  assert.equal(bodies[0].action, 'steer');
  assert.equal(bodies[0].text, '[image: screen.png]');
  assert.deepEqual(bodies[0].images, [{ name: 'screen.png', dataUrl }]);
});

test('the running managed composer steers image-only input instead of queueing it for another turn', async () => {
  setup();
  const { setStreaming } = await import('../../src/app-state.ts');
  const { pushAttachment, clearAttachments, getPendingAttachments } = await import('../../src/attachments/store.ts');
  const input = document.createElement('textarea'); document.body.append(input);
  const dataUrl = 'data:image/png;base64,YWJjZA=='; let body: any;
  setStreaming(true, chatId);
  pushAttachment({ id: 'image', name: 'screen.png', kind: 'image', size: 4, mimeType: 'image/png', dataUrl });
  globalThis.fetch = async (_url, options) => {
    body = JSON.parse(String(options?.body));
    return Response.json({ receipt: { chatId, commandId: 'composer-image-steer', revision: 1, state: 'queued' } });
  };
  try {
    await sendMessageWithTools({ inputEl: input });
    assert.equal(body.action, 'steer');
    assert.deepEqual(body.images, [{ name: 'screen.png', dataUrl }]);
    assert.equal(body.mode, undefined);
    assert.equal(getPendingAttachments().length, 0);
  } finally { setStreaming(false, chatId); clearAttachments(); input.remove(); }
});

test('a lost Lead steer receipt leaves a retryable draft even after completion', async () => {
  const chat = setup();
  chat.lead = { version: 1, projectId: 'project' };
  chat.history = [{ role: 'user', content: 'Start' }];
  chat.agentExecution = { executionId: 'active', status: 'waiting_for_agents', createdAt: 1, updatedAt: 1 };
  const input = document.createElement('textarea'); input.id = 'msgInput'; document.body.append(input);
  input.value = 'Change scope';
  const bodies: any[] = [];
  globalThis.fetch = async (url, options) => {
    if (!String(url).endsWith('/commands')) return Response.json({});
    bodies.push(JSON.parse(String(options?.body)));
    if (bodies.length <= 2) throw new TypeError('lost receipt');
    return Response.json({ receipt: { chatId, commandId: 'correction', revision: 2, state: 'settled' } });
  };
  try {
    await sendMessageWithTools({ inputEl: input });
    assert.equal(input.value, 'Change scope');
    const retry = [...document.querySelectorAll<HTMLButtonElement>('.mn-toast__action')].find(button => button.textContent === 'Retry');
    assert.ok(retry);
    chat.agentExecution.status = 'completed';
    retry.click();
    for (let i = 0; i < 50 && bodies.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(bodies[0].action, 'steer');
    assert.deepEqual(bodies[2], bodies[0]);
    assert.equal(input.value, '');
  } finally { input.remove(); }
});

test('managed queue edits include the observed revision and stale UI cannot manufacture one', async () => {
  const chat = setup();
  chat.pendingMessageQueue = [{ id: 'queued', text: 'Before', createdAt: 1, commandRevision: 4 }];
  let body: any;
  globalThis.fetch = async (_url, options) => { body = JSON.parse(options!.body as string); return Response.json({}); };
  await sendRemoteChatCommand(chatId, 'edit', { itemId: 'queued', text: 'After' });
  assert.equal(body.expectedRevision, 4);
  assert.equal(body.itemId, 'queued');
  assert.equal(chat.pendingMessageQueue[0].text, 'Before', 'receipt projections own queue updates');
  await assert.rejects(sendRemoteChatCommand(chatId, 'remove', { itemId: 'missing' }), /changed/);
});

test('default human Stop includes descendants and pins the current execution', async () => {
  const chat = setup();
  chat.agentExecution = { executionId: 'current-reply', status: 'waiting_for_input' };
  const bodies: any[] = [];
  globalThis.fetch = async (_url, options) => { bodies.push(JSON.parse(String(options?.body))); return Response.json({}); };
  await sendRemoteChatCommand(chatId, 'stop');
  assert.equal(bodies[0].scope, 'tree');
  assert.equal(bodies[0].executionId, 'current-reply');

  chat.agentExecution.status = 'completed';
  await sendRemoteChatCommand(chatId, 'stop');
  assert.equal(bodies[1].scope, 'tree');
  assert.equal(bodies[1].executionId, undefined, 'an idle parent can still stop its running agents');
});

test('managed configuration captures a complete pair without writing a remembered default or stopping work', async () => {
  setup();
  const calls: { url: string; body: any; method: string }[] = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options!.body as string), method: options!.method! });
    return Response.json({});
  };
  await sendRemoteChatCommand(chatId, 'configure', { patch: { modelSelectValue: encodeModelSelectKey('provider', 'next') } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].url, `/api/chats/${chatId}/configuration`);
  assert.deepEqual(calls[0].body.selection, { providerId: 'provider', modelId: 'next', options: {} });
  assert.equal(calls[0].body.expectedProfileVersion, 3);
});

test('a programmatic completed-turn requirement waits for its own durable terminal receipt', async () => {
  const chat = setup();
  let polls = 0, accepted = false, completed = false;
  globalThis.fetch = async (url, options) => {
    if (options?.method === 'POST') return Response.json({ receipt: { commandId: 'own', chatId, revision: 1, state: 'queued' } });
    assert.equal(String(url), '/api/chat-commands/own');
    polls++;
    return Response.json({ receipt: { commandId: 'own', chatId, revision: polls + 1,
      state: polls === 1 ? 'running' : 'settled', executionId: 'own-execution', assistantFinal: 'Own answer' } });
  };
  const result = sendProgrammaticChatText(chat, 'Continue', { requireCompletedTurn: true,
    onUserMessageAccepted: async () => { accepted = true; } }).then(() => { completed = true; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(accepted, true);
  assert.equal(completed, false);
  await result;
  assert.equal(polls, 2);
});

test('aborting a programmatic send pins Stop to its own execution', async () => {
  const chat = setup();
  const abort = new AbortController();
  const controls: any[] = [];
  globalThis.fetch = async (url, options) => {
    if (options?.method === 'POST') {
      const body = JSON.parse(options.body as string);
      if (body.action === 'stop') { controls.push(body); return Response.json({}); }
    }
    return Response.json({ receipt: { commandId: 'own', chatId, revision: 2, state: 'running', executionId: 'own-execution' } });
  };
  const run = sendProgrammaticChatText(chat, 'Work', { requireCompletedTurn: true, signal: abort.signal,
    onUserMessageAccepted: async () => { abort.abort(new Error('Stopped by caller')); } });
  await assert.rejects(run, /Stopped by caller/);
  assert.equal(controls.length, 1);
  assert.equal(controls[0].executionId, 'own-execution');
  assert.equal(controls[0].scope, 'tree');
});


test('managed archive and restore use authoritative configuration without changing the local chat', async () => {
  const chat = setup();
  const calls: any[] = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), '/api/chats/' + chatId + '/configuration');
    assert.equal(options!.method, 'PATCH');
    calls.push(JSON.parse(options!.body as string));
    return Response.json({});
  };
  await sendRemoteChatCommand(chatId, 'configure', { patch: { archived: true } });
  await sendRemoteChatCommand(chatId, 'configure', { patch: { archived: false } });
  assert.deepEqual(calls.map(call => call.archived), [true, false]);
  assert.ok(calls.every(call => call.expectedProfileVersion === 3));
  assert.equal(chat.archivedAt, undefined);
});

test('archiving many unloaded background chats applies receipts without entering the transcript observer', async t => {
  const active = setup();
  const chats = Array.from({ length: 40 }, (_, i) => {
    const chat = createEmptyChatObject('model');
    Object.assign(chat, { id: `unloaded-${i}`, chatCommandVersion: 1, historyLoaded: false, messageCount: 5000 });
    return chat;
  });
  setSessionStateForTests({ version: 6, activeId: active.id, sidebarCollapsed: false, chats: [active, ...chats] });
  const source = { onopen: null as any, onmessage: null as any, close() {} };
  let transcriptFrames = 0, requests = 0;
  t.after(startManagedChatBridge({ receive: async () => { transcriptFrames++; }, reconnect() {} }, () => {}, { createSource: () => source }));
  globalThis.fetch = async (url, options) => {
    assert.equal(options?.method, 'PATCH', 'archive must not fetch the full history');
    requests++;
    const id = String(url).split('/')[3];
    return Response.json({ frame: { chatId: id, fields: { archivedAt: 100, chatCommandVersion: 1 } } });
  };
  for (const chat of chats) await sendManagedChatAction(chat.id, 'configure', { patch: { archived: true } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, chats.length);
  assert.equal(transcriptFrames, 0);
  assert.ok(chats.every(chat => chat.archivedAt === 100 && chat.historyLoaded === false && chat.history.length === 0));
});


test('managed programmatic options reach canonical admission as bounded intent rather than trusted prompts', async () => {
  const chat = setup(); let accepted = 0; const calls: any[] = [];
  globalThis.fetch = async (_url, options) => {
    calls.push(JSON.parse(String(options?.body)));
    return Response.json({ receipt: { commandId: 'context', chatId, revision: 1, state: 'queued' } });
  };
  await sendProgrammaticChatText(chat, 'Work', { ephemeralContext: 'Surface data', goalDriven: true, suppressUserEcho: true,
    titleSeed: 'Issue title', deferTitleUntilTurnEnd: true, codeMap: { question: 'Why?', title: 'Definition', kind: 'function' },
    onUserMessageAccepted: async () => { accepted++; } });
  assert.equal(calls.length, 1); assert.equal(accepted, 1);
  assert.equal(calls[0].intent.context, 'Surface data'); assert.equal(calls[0].intent.goalDriven, true);
  assert.equal(calls[0].intent.suppressUserEcho, true); assert.equal(calls[0].intent.titleSeed, 'Issue title');
  assert.equal(calls[0].intent.codeMap.title, 'Definition'); assert.equal(calls[0].systemPrompt, undefined);
  await assert.rejects(sendProgrammaticChatText(chat, 'Work', { signal: AbortSignal.abort(new Error('Already stopped')) }), /Already stopped/);
  assert.equal(calls.length, 1);
});

test('an immediate ordinary follow-up cannot overtake a debounced goal achievement', async t => {
  setStorageModeForTests('server');
  t.after(() => setStorageModeForTests(null));
  const chat = setup();
  chat.activeGoal = { conditionText: 'Verify', startedAt: 1, tokenBaseline: 0, turnCount: 1, achieved: true };
  touchChat(chat);
  scheduleSaveSessions();
  const order: string[] = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(String(options?.body));
    if (String(url).includes('/api/config/sessions')) {
      assert.equal(body.chats[0].activeGoal.achieved, true);
      order.push('achieved');
      return Response.json({ ok: true, revision: 1 });
    }
    assert.equal(String(url), `/api/chats/${chatId}/commands`);
    assert.ok(!body.intent.goalDriven);
    order.push(body.text);
    return Response.json({ receipt: { commandId: 'question', chatId, revision: 2, state: 'accepted' } });
  };
  await sendManagedChatAction(chat.id, 'send', { text: 'What is next?' });
  assert.deepEqual(order, ['achieved', 'What is next?']);
});

test('Factory sends one ordinary skill turn and preserves the current goal', async () => {
  const chat = setup();
  const intents: any[] = [];
  globalThis.fetch = async (_url, options) => {
    intents.push(JSON.parse(String(options?.body)).intent);
    return Response.json({ receipt: { commandId: 'factory', chatId, revision: 2, state: 'accepted' } });
  };
  await sendProgrammaticChatText(chat, '/factory documentation/plans/example.md');
  assert.deepEqual(intents[0].skill, { id: 'factory', source: 'slash', input: 'documentation/plans/example.md' });
  assert.equal(intents[0].goalDriven, undefined);
  assert.equal(chat.activeGoal, undefined);
  await maybeContinueGoalAfterTurn(chat);
  assert.equal(intents.length, 1);
  const goal = chat.activeGoal = { conditionText: 'Existing goal', startedAt: 1, tokenBaseline: 0, turnCount: 0 };
  await sendRemoteChatCommand(chatId, 'send', { text: '/factory again' });
  assert.equal(chat.activeGoal, goal);
});

test('reattaching a workspace plan reads the current checkout after an external edit', async t => {
  const chat = setup();
  chat.workspacePath = '/project';
  const { setLocalServerAvailable, isLocalServerAvailable } = await import('../../src/tools/config');
  const available = isLocalServerAvailable();
  setLocalServerAvailable(true);
  t.after(() => setLocalServerAvailable(available));
  const ref = { id: 'plan', name: 'build.md', kind: 'workspace' as const,
    mimeType: 'application/x-minnow-workspace-file', size: 0, workspacePath: 'frontend/docs/plans/build.md' };
  let version = 'Original plan';
  const reads: string[] = [], messages: string[] = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/api/tools')) {
      const { name, args, workspaceRoot } = JSON.parse(String(options?.body));
      assert.equal(name, 'read_file');
      assert.equal(args.path, ref.workspacePath);
      reads.push(workspaceRoot);
      return Response.json({ result: version });
    }
    if (String(url).includes('/commands')) {
      const body = JSON.parse(String(options?.body));
      messages.push(body.text);
      return Response.json({ receipt: { chatId, commandId: 'send-' + messages.length, revision: 1, state: 'accepted' } });
    }
    return Response.json({});
  };
  const send = () => sendProgrammaticChatText(chat, 'Read this plan', { validAttachments: [ref] });
  await send();
  version = 'Updated plan on disk';
  await send();
  chat.worktreeRoot = '/isolated/project';
  version = 'Plan in isolated checkout';
  await send();
  assert.deepEqual(reads, ['/project', '/project', '/isolated/project']);
  assert.match(messages[0], /Original plan/);
  assert.match(messages[1], /Updated plan on disk/);
  assert.match(messages[2], /Plan in isolated checkout/);
});

test('Run factory on a saved plan starts the skill in that chat while preserving its pin', { timeout: 5000 }, async t => {
  // Raw preview reads build an absolute URL; about:blank has no HTTP origin.
  const win = window as unknown as import('happy-dom').Window;
  const originalUrl = win.location.href;
  win.happyDOM.setURL('http://localhost/');
  t.after(() => win.happyDOM.setURL(originalUrl));
  const chat = setup();
  const planPath = 'frontend/docs/plans/example.md';
  chat.worktreeEnabled = true;
  chat.pinnedSkill = { id: 'plan' };
  chat.history.push({ role: 'tool', content: 'Saved', codeChange: { path: planPath, additions: 1, deletions: 0 } });
  let command;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('/api/preview/file/')) return new Response('An uncommitted plan.');
    command = JSON.parse(String(options?.body));
    return Response.json({ receipt: { commandId: 'plan-factory', chatId, revision: 1, state: 'accepted' } });
  };
  const card = createTurnChanges(chat, 0, 0)!;
  const button = [...card.querySelectorAll('button')].find(el => el.textContent === 'Run factory');
  assert.ok(button);
  const admitted = new Promise<void>(resolve => {
    const onChange = () => resolve();
    window.addEventListener('minnow:managed-chat-change', onChange, { once: true });
    t.after(() => window.removeEventListener('minnow:managed-chat-change', onChange));
  });
  button.click();
  await admitted;
  assert.equal(command.intent.skill.id, 'factory');
  assert.equal(command.intent.skill.input, planPath);
  assert.match(command.intent.context, /An uncommitted plan/);
  assert.equal(chat.activeGoal, undefined);
  assert.equal(chat.pinnedSkill.id, 'plan');
});

test('rejection, pins, loops and follow-up chains cannot arm a skill goal', async () => {
  const chat = setup();
  globalThis.fetch = async () => Response.json({ error: { message: 'Rejected' } }, { status: 409 });
  await assert.rejects(sendManagedChatAction(chatId, 'send', { text: '/factory run' }));
  assert.equal(chat.activeGoal, undefined);
  globalThis.fetch = async (_url, options) => {
    const { intent } = JSON.parse(String(options?.body));
    assert.equal(intent.goalDriven, undefined);
    return Response.json({ receipt: { commandId: 'accepted', chatId, revision: 2, state: 'queued' } });
  };
  chat.pinnedSkill = { id: 'factory' };
  await sendManagedChatAction(chatId, 'send', { text: 'hello' });
  chat.activeLoops = [{ id: 'loop' } as NonNullable<typeof chat.activeLoops>[number]];
  await sendManagedChatAction(chatId, 'send', { text: '/factory run' });
  delete chat.activeLoops;
  chat.followupChain = { remaining: 1 } as NonNullable<typeof chat.followupChain>;
  await sendManagedChatAction(chatId, 'send', { text: '/factory run' });
  assert.equal(chat.activeGoal, undefined);
});

test('an incomplete successful admission keeps its request identity and cannot report acceptance or fall back', async () => {
  setup(); const requests: any[] = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), `/api/chats/${chatId}/commands`);
    requests.push(JSON.parse(String(options?.body)));
    if (requests.length === 1) return Response.json({});
    return Response.json({ receipt: { commandId: 'recovered', chatId, state: 'queued', revision: 1 } });
  };
  await assert.rejects(sendManagedChatAction(chatId, 'send', { text: 'Keep identity', mode: 'queue' }), /acknowledgement is incomplete/);
  await sendManagedChatAction(chatId, 'send', { text: 'Keep identity', mode: 'queue' });
  assert.deepEqual(requests[0], requests[1]); assert.equal(requests[0].mode, 'queue');
});

test('fork retries retain the original source revision and identity after an uncertain acknowledgement', async () => {
  setup(); const requests: any[] = []; let reads = 0;
  globalThis.fetch = async (url, options) => {
    if (!options?.method) { reads++; return Response.json({ chat: { id: chatId, revision: 17 } }); }
    assert.equal(String(url), `/api/chats/${chatId}/fork`);
    requests.push(JSON.parse(String(options.body)));
    if (requests.length <= 2) throw new TypeError('lost fork acknowledgement');
    return Response.json({ receipt: { sourceChatId: chatId, sourceMessageId: 'fork-anchor', chatId: 'forked', commandId: 'fork-command' } });
  };
  await assert.rejects(forkManagedChat(chatId, 'fork-anchor'), /lost fork/);
  const result = await forkManagedChat(chatId, 'fork-anchor');
  assert.equal(result.chatId, 'forked'); assert.equal(reads, 1);
  assert.equal(requests.length, 3); assert.deepEqual(requests[0], requests[1]); assert.deepEqual(requests[0], requests[2]);
  assert.equal(requests[0].expectedRevision, 17);
});

test('managed plugin slash commands stay local and preserve attached files without a model admission', async () => {
  const chat = setup(); let invoked = '', calls = 0;
  const remove = registerPluginSlashCommand('fixture', { id: 'check', label: 'Check', description: 'Local check', run: async input => { invoked = input.args; } });
  const input = document.createElement('textarea'); input.value = '/plugin-fixture--check argument'; document.body.append(input);
  globalThis.fetch = async () => { calls++; return Response.json({}); };
  try { await sendMessageWithTools({ inputEl: input }); assert.equal(invoked, 'argument'); assert.equal(calls, 0); assert.deepEqual(chat.history, []); }
  finally { remove(); input.remove(); }
});

test('canonical root message menu offers same-chat edit, replay, and delete', () => {
  const chat = setup(); chat.history = [{ role: 'user', content: 'Original', messageId: 'saved-user', commandId: 'saved-command' }];
  const wrap = document.createElement('div'); wrap.innerHTML = '<div class="msg-bubble">Original</div>'; document.body.append(wrap);
  attachMessageActions(wrap, { chatId, historyIndex: 0, turnKind: 'user' });
  wrap.querySelector<HTMLButtonElement>('.message-actions__trigger')!.click();
  assert.deepEqual([...document.querySelectorAll('.message-actions__menu button')].map(button => button.textContent),
    ['Copy', 'Edit', 'Try again from here', 'Try again in a new chat', 'Delete message']);
  closeMessageActionsMenu(); wrap.remove();
});

test('promoted historical messages offer same-chat actions without a captured command', () => {
  const chat = setup(); chat.history = [{ role: 'user', content: 'Historical text', messageId: 'legacy-row' }];
  const wrap = document.createElement('div'); document.body.append(wrap);
  attachMessageActions(wrap, { chatId, historyIndex: 0, turnKind: 'user' });
  wrap.querySelector<HTMLButtonElement>('.message-actions__trigger')!.click();
  assert.deepEqual([...document.querySelectorAll('.message-actions__menu button')].map(button => button.textContent), ['Copy', 'Edit', 'Try again from here', 'Delete message']);
  closeMessageActionsMenu(); wrap.remove();
});

test('history changes retry the observed transcript and apply only a matching same-chat receipt', async () => {
  const chat = setup();
  const requests: any[] = [];
  const digest = 'a'.repeat(64);
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), `/api/chats/${chatId}/history`);
    const request = JSON.parse(String(options?.body));
    requests.push(request);
    if (requests.length === 1) throw new TypeError('lost acknowledgement');
    return Response.json({ receipt: { ...request, chatId, commandId: null },
      frame: { chatId, hostId: 'minnow-server', history: { start: 0, length: 0, messages: [] } } });
  };
  await rewriteManagedChatHistory(chat.id, 4, digest, { action: 'delete' });
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].expectedHistoryDigest, digest);
});

test('editing from the message menu keeps the composer draft and attached file snapshot', async () => {
  const chat = setup();
  chat.historyDigest = 'c'.repeat(64);
  chat.history = [{ role: 'user', content: 'Original\n\n<file name="saved.txt">\nfile contents\n</file>' }];
  const wrap = document.createElement('div');
  const composer = document.createElement('textarea');
  composer.id = 'msgInput'; composer.value = 'Draft for a later turn';
  document.body.append(wrap, composer);
  attachMessageActions(wrap, { chatId, historyIndex: 0, turnKind: 'user' });
  let receive!: (body: any) => void;
  const request = new Promise(resolve => { receive = resolve; });
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), `/api/chats/${chatId}/history`);
    const body = JSON.parse(String(options?.body));
    receive(body);
    return Response.json({ receipt: { ...body, chatId, commandId: 'new-command' },
      frame: { chatId, hostId: 'minnow-server', history: { start: 0, length: 0, messages: [] } } });
  };
  try {
    wrap.querySelector<HTMLButtonElement>('.message-actions__trigger')!.click();
    [...wrap.querySelectorAll<HTMLButtonElement>('.message-actions__menu button')].find(button => button.textContent === 'Edit')!.click();
    await Promise.resolve();
    const input = document.querySelector<HTMLTextAreaElement>('#appDialogPanel textarea')!;
    assert.equal(input.value, 'Original');
    assert.equal(document.activeElement, input);
    input.value = 'Edited first line\nEdited second line';
    document.querySelector<HTMLButtonElement>('#appDialogPanel [data-dialog-action="confirm"]')!.click();
    assert.deepEqual(await request, { action: 'edit', index: 0, expectedHistoryDigest: chat.historyDigest,
      clientRequestId: JSON.parse(sessionStorage.getItem(`minnow.historyRewrite.${chatId}`)!).id,
      text: input.value, message: `${input.value}\n\n<file name="saved.txt">\nfile contents\n</file>` });
    assert.equal(composer.value, 'Draft for a later turn');
  } finally { wrap.remove(); composer.remove(); }
});

test('a refused edit reopens the dialog with the typed text, and saves against the refreshed transcript', async () => {
  const chat = setup();
  chat.historyDigest = 'c'.repeat(64);
  chat.history = [{ role: 'user', content: 'Original', messageId: 'saved-user' } as typeof chat.history[number]];
  const wrap = document.createElement('div');
  document.body.append(wrap);
  attachMessageActions(wrap, { chatId, historyIndex: 0, turnKind: 'user' });
  const bodies: any[] = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(String(options?.body));
    bodies.push(body);
    if (bodies.length === 1) return Response.json({ error: { code: 'ownership_conflict', message: 'Finish the current work first', retryable: false } }, { status: 409 });
    return Response.json({ receipt: { ...body, chatId, commandId: 'new-command' },
      frame: { chatId, hostId: 'minnow-server', history: { start: 0, length: 0, messages: [] } } });
  };
  const panel = () => document.querySelector<HTMLElement>('#appDialogPanel');
  const field = () => panel()?.querySelector<HTMLTextAreaElement>('textarea');
  const until = async (ready: () => unknown) => {
    const deadline = Date.now() + 3000;
    while (!ready() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(ready());
  };
  try {
    wrap.querySelector<HTMLButtonElement>('.message-actions__trigger')!.click();
    [...wrap.querySelectorAll<HTMLButtonElement>('.message-actions__menu button')].find(button => button.textContent === 'Edit')!.click();
    await until(field);
    const first = field()!;
    first.value = 'A long, carefully typed correction';
    panel()!.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]')!.click();
    await until(() => field() && field() !== first);
    assert.equal(field()!.value, 'A long, carefully typed correction');
    assert.match(panel()!.textContent ?? '', /Not saved: Finish the current work first\./);
    chat.historyDigest = 'd'.repeat(64);
    panel()!.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]')!.click();
    await until(() => bodies.length === 2);
    assert.equal(bodies[1].expectedHistoryDigest, 'd'.repeat(64));
    assert.equal(bodies[1].text, 'A long, carefully typed correction');
  } finally { wrap.remove(); }
});

test('a chat whose context a native agent holds does not offer to change its saved messages', () => {
  const chat = setup();
  chat.history = [{ role: 'user', content: 'Original', messageId: 'saved-user' } as typeof chat.history[number]];
  chat.historyLocked = true;
  const wrap = document.createElement('div');
  document.body.append(wrap);
  attachMessageActions(wrap, { chatId, historyIndex: 0, turnKind: 'user' });
  wrap.querySelector<HTMLButtonElement>('.message-actions__trigger')!.click();
  assert.deepEqual([...wrap.querySelectorAll('.message-actions__menu button')].map(button => button.textContent), ['Copy']);
  wrap.remove();
});


test('ordinary rollout metadata cannot disable the independent released agent capability reader', () => {
  const agent = { version: 1, capability: 'agentConversationsV1', creationEnabled: true, recoveryEnabled: true, reason: 'released' };
  const envelope = { ...agent, conversationStorage: 'sqlite', clientProtocol: { version: 1, minReaderVersion: 1, minWriterVersion: 1 },
    ordinaryExecution: { version: 1, capability: 'ordinaryChatExecutionV1', admissionEnabled: false, promotionEnabled: false } };
  assert.deepEqual(readAgentConversationsCapability(envelope), agent);
  assert.equal(readAgentConversationsCapability({ ...envelope, unrelatedFutureField: true }), null);
});

test('ordinary slash and pinned sends use skill references and keep identical intent after lost receipts', async () => {
  const chat = setup(); const calls: any[] = []; let accepted = 0;
  globalThis.fetch = async (_url, options) => {
    calls.push(JSON.parse(String(options?.body)));
    if (calls.length <= 2) throw new TypeError('lost context acknowledgement');
    return Response.json({ receipt: { commandId: 'skill', chatId, revision: 1, state: 'queued' } });
  };
  const options = { ephemeralContext: 'same snapshot', onUserMessageAccepted: async () => { accepted++; } };
  await assert.rejects(sendProgrammaticChatText(chat, '/caveman ultra Inspect', options), /lost context/);
  assert.equal(chat.pinnedSkill, undefined); assert.equal(accepted, 0);
  await sendProgrammaticChatText(chat, '/caveman ultra Inspect', options);
  assert.deepEqual(calls[0], calls[1]); assert.deepEqual(calls[0], calls[2]);
  assert.deepEqual(calls[0].intent.skill, { id: 'caveman', source: 'slash', intensity: 'ultra', input: 'Inspect' });
  assert.equal(calls[0].text, 'Inspect\n\n[skill: caveman]');
  await sendProgrammaticChatText(chat, 'Continue');
  assert.equal(calls[3].intent.skill.source, 'pinned'); assert.equal(calls[3].intent.skill.intensity, 'ultra');
  await sendProgrammaticChatText(chat, 'normal mode');
  assert.equal(calls[4].intent.skill, null); assert.equal(chat.pinnedSkill, null);
});

test('ordinary composer slash context is queued rather than discarded or sent as an unscoped steer', async () => {
  setup(); const calls: any[] = [];
  const input = document.createElement('textarea'); input.value = '/git-commit Fix bug'; document.body.append(input);
  globalThis.fetch = async (_url, options) => {
    calls.push(JSON.parse(String(options?.body)));
    return Response.json({ receipt: { commandId: 'composer-context', chatId, revision: 1, state: 'queued' } });
  };
  try {
    await sendMessageWithTools({ inputEl: input, ephemeralContext: 'App snapshot', followupDelivery: 'queue' });
    assert.equal(calls.length, 1); assert.equal(calls[0].action, 'send'); assert.equal(calls[0].mode, 'queue');
    assert.equal(calls[0].intent.skill.id, 'git-commit'); assert.equal(calls[0].intent.context, 'App snapshot');
    assert.equal(input.value, '');
  } finally { input.remove(); }
});

test('composer /plan and a plain follow-up send distinct turn intents', async () => {
  const chat = setup(); const calls: any[] = [];
  const input = document.createElement('textarea'); document.body.append(input);
  globalThis.fetch = async (_url, options) => {
    calls.push(JSON.parse(String(options?.body)));
    return Response.json({ receipt: { commandId: `plan-turn-${calls.length}`, chatId, revision: calls.length, state: 'queued' } });
  };
  try {
    input.value = '/plan Design the change';
    await sendMessageWithTools({ inputEl: input });
    input.value = 'Implement it';
    await sendMessageWithTools({ inputEl: input });
    assert.deepEqual(calls.map(call => call.intent.skill), [{ id: 'plan', source: 'slash', input: 'Design the change' }, null]);
    assert.equal(calls[1].text, 'Implement it');
    assert.equal(chat.pinnedSkill, undefined);
  } finally { input.remove(); }
});

test('a saved plan pin can be dismissed in the composer during an in-flight send', async () => {
  const chat = setup(); chat.pinnedSkill = { id: 'plan' };
  const toolbar = document.createElement('div'); toolbar.id = 'composerControls'; document.body.append(toolbar);
  const calls: any[] = [];
  try {
    syncComposerPinnedSkillFromActiveChat();
    const strip = toolbar.querySelector<HTMLElement>('#pinnedSkillStrip')!;
    const dismiss = strip.querySelector<HTMLButtonElement>('button[aria-label="Unpin /plan"]')!;
    assert.equal(strip.classList.contains('hidden'), false);
    globalThis.fetch = async (_url, options) => {
      calls.push(JSON.parse(String(options?.body)));
      if (calls.length === 1) dismiss.click();
      return Response.json({ receipt: { commandId: `unpin-${calls.length}`, chatId, revision: calls.length, state: 'queued' } });
    };
    await sendRemoteChatCommand(chatId, 'send', { text: 'Finish the plan' });
    assert.equal(chat.pinnedSkill, null);
    assert.equal(strip.classList.contains('hidden'), true);
    await sendRemoteChatCommand(chatId, 'send', { text: 'Implement it' });
    assert.deepEqual(calls.map(call => call.intent.skill), [{ id: 'plan', source: 'pinned', input: 'Finish the plan' }, null]);
  } finally { toolbar.remove(); }
});

test('direct remote ordinary entry point captures pinned skills and attachment reference metadata', async () => {
  const chat = setup(); chat.pinnedSkill = { id: 'git-commit' }; let body: any;
  globalThis.fetch = async (_url, options) => {
    body = JSON.parse(String(options?.body)); return Response.json({ receipt: { chatId, commandId: 'direct-context', revision: 1, state: 'queued' } });
  };
  await sendRemoteChatCommand(chatId, 'send', { text: 'Inspect', attachments: [
    { id: 'ref', name: 'src/main.ts', kind: 'codeRef', size: 8, mimeType: 'text/plain', text: 'let x=1;', workspacePath: 'src/main.ts', lineStart: 4, lineEnd: 8 },
  ] });
  assert.equal(body.intent.skill.id, 'git-commit'); assert.equal(body.intent.skill.source, 'pinned');
  assert.equal(body.intent.attachments[0].workspacePath, 'src/main.ts'); assert.equal(body.intent.attachments[0].lineStart, 4);
  assert.match(body.text, /let x=1/); assert.equal(body.intent.skillBody, undefined);
});

test('programmatic managed sends clear only an acknowledged unchanged draft and respect clearComposerOnSend', async () => {
  const chat = setup(); chat.composerDraft = 'Original draft';
  globalThis.fetch = async () => Response.json({ receipt: { chatId, commandId: 'draft', revision: 1, state: 'queued' } });
  await sendProgrammaticChatText(chat, 'Work', { clearComposerOnSend: false });
  assert.equal(chat.composerDraft, 'Original draft');
  await sendProgrammaticChatText(chat, 'Work'); assert.equal(chat.composerDraft, undefined);
  chat.composerDraft = 'Draft before admission';
  globalThis.fetch = async () => { chat.composerDraft = 'New text while sending'; return Response.json({ receipt: { chatId, commandId: 'draft-next', revision: 1, state: 'queued' } }); };
  await sendProgrammaticChatText(chat, 'Work'); assert.equal(chat.composerDraft, 'New text while sending');
});

test('a stopped conversation surfaces as a stop, not a failure', async () => {
  const { waitForManagedCommand, isConversationStoppedError } = await import('../../src/chat/managed-chat-client.ts');
  const receipt = { commandId: 'stopped-command', state: 'running' } as unknown as Parameters<typeof waitForManagedCommand>[0];
  globalThis.fetch = (async () => new Response(JSON.stringify({ receipt: { commandId: 'stopped-command', state: 'cancelled' } }), { status: 200 })) as typeof fetch;
  await assert.rejects(waitForManagedCommand(receipt), (error: unknown) => isConversationStoppedError(error)
    && (error as Error).message === 'The conversation was stopped.');
  globalThis.fetch = (async () => new Response(JSON.stringify({ receipt: { commandId: 'stopped-command', state: 'failed' } }), { status: 200 })) as typeof fetch;
  await assert.rejects(waitForManagedCommand(receipt), (error: unknown) => !isConversationStoppedError(error));
});
