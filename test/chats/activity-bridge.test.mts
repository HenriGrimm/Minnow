import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createEmptyChatObject, resetSessionPersistenceForTests, setSessionStateForTests, sessionState, applySharedChatFrame } from '../../src/state/sessions.ts';
import { startManagedChatBridge } from '../../src/chat/managed-chat-bridge.ts';
import { claimEmbeddedManagedChatView, notifyManagedChatView, resetEmbeddedManagedChatViewsForTests, subscribeManagedChatMetadata } from '../../src/chat/managed-chat-view.ts';
import { createManagedChatNotificationProducer } from '../../src/notifications/managed-chat.ts';
import type { PushNotificationInput } from '../../src/notifications/types.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { isChatRunningRemotely, setRemoteChatTurns } from '../../src/chat/remote-turn-state.ts';

afterEach(() => { notifyManagedChatView(''); resetEmbeddedManagedChatViewsForTests(); setRemoteChatTurns([], 'managed'); resetSessionPersistenceForTests(); setSessionStateForTests(null); });

test('a replacement host refreshes the mounted and embedded chats without changing selection', () => {
  const parent = createEmptyChatObject('model'), side = createEmptyChatObject('model');
  parent.chatCommandVersion = side.chatCommandVersion = 1;
  setSessionStateForTests({ version: 6, activeId: parent.id, sidebarCollapsed: false, chats: [parent, side] });
  const release = claimEmbeddedManagedChatView(side.id);
  const opened: string[] = [], closed: string[] = [];
  const stop = startManagedChatBridge({ receive: async () => {}, reconnect() {} }, () => {}, {
    createSource(url) {
      opened.push(url);
      return { onopen: null, onmessage: null, close() { closed.push(url); } };
    },
  });
  const original = [...opened];
  assert.equal(original.length, 2);
  window.dispatchEvent(new window.Event('minnow-host-reconnected'));
  assert.deepEqual(closed, original);
  assert.deepEqual(opened, [...original, ...original]);
  assert.equal(sessionState?.activeId, parent.id);
  stop();
  release();
  window.dispatchEvent(new window.Event('minnow-host-reconnected'));
  assert.equal(opened.length, 4);
});

test('the Agents panel watches only its selected child without replacing the main transcript subscription', async t => {
  const parent = createEmptyChatObject('model'), child = createEmptyChatObject('model');
  parent.chatCommandVersion = child.chatCommandVersion = 1;
  setSessionStateForTests({ version: 6, activeId: parent.id, sidebarCollapsed: false, chats: [parent, child] });
  const sources: { url: string; onopen: any; onmessage: any; closed: boolean; close(): void }[] = [];
  const received: string[] = [];
  t.after(startManagedChatBridge({ receive: async frame => { received.push(frame.chatId); }, reconnect() {} }, () => {}, {
    createSource: url => {
      const source = { url, onopen: null, onmessage: null, closed: false, close() { this.closed = true; } };
      sources.push(source);
      return source;
    },
  }));
  const release = claimEmbeddedManagedChatView(child.id);
  assert.deepEqual(sources.map(source => source.url), [`/api/chats/events?chatId=${parent.id}`, `/api/chats/events?chatId=${child.id}&framesOnly=1`]);
  const frame = (chatId: string) => ({ data: JSON.stringify({ kind: 'frame', frame: { chatId, running: true } }) });
  sources[1].onmessage(frame(parent.id));
  sources[1].onmessage(frame(child.id));
  await new Promise(done => setImmediate(done));
  assert.deepEqual(received, [child.id]);
  assert.equal(sessionState?.activeId, parent.id);

  release();
  assert.equal(sources[1].closed, true);
  assert.equal(sources[0].closed, false);
  sources[1].onmessage(frame(child.id));
  await new Promise(done => setImmediate(done));
  assert.deepEqual(received, [child.id], 'a hidden panel ignores late output');
});

test('a side chat and the Agents panel each watch their own chat while both are open', async t => {
  const parent = createEmptyChatObject('model'), side = createEmptyChatObject('model'), agent = createEmptyChatObject('model');
  parent.chatCommandVersion = side.chatCommandVersion = agent.chatCommandVersion = 1;
  setSessionStateForTests({ version: 6, activeId: parent.id, sidebarCollapsed: false, chats: [parent, side, agent] });
  const sources: { url: string; onopen: any; onmessage: any; closed: boolean; close(): void }[] = [];
  const received: string[] = [];
  const released: string[] = [];
  t.after(startManagedChatBridge({ receive: async frame => { received.push(frame.chatId); }, reconnect() {}, releaseManaged: id => { released.push(id); } }, () => {}, {
    createSource: url => {
      const source = { url, onopen: null, onmessage: null, closed: false, close() { this.closed = true; } };
      sources.push(source);
      return source;
    },
  }));
  const releaseSide = claimEmbeddedManagedChatView(side.id);
  const releaseAgent = claimEmbeddedManagedChatView(agent.id);
  const releaseAgentAgain = claimEmbeddedManagedChatView(agent.id);
  const urls = sources.map(source => source.url);
  assert.deepEqual(urls, [`/api/chats/events?chatId=${parent.id}`,
    `/api/chats/events?chatId=${side.id}&framesOnly=1`, `/api/chats/events?chatId=${agent.id}&framesOnly=1`]);
  const frame = (chatId: string) => ({ data: JSON.stringify({ kind: 'frame', frame: { chatId, running: true } }) });
  sources[1].onmessage(frame(side.id));
  sources[2].onmessage(frame(agent.id));
  await new Promise(done => setImmediate(done));
  assert.deepEqual(received, [side.id, agent.id]);

  releaseAgent();
  assert.equal(sources[2].closed, false, 'another surface still shows this chat');
  releaseSide();
  assert.equal(sources[1].closed, true);
  assert.deepEqual(released, [side.id]);
  releaseAgentAgain();
  assert.equal(sources[2].closed, true);
  assert.equal(sources[0].closed, false);
  assert.deepEqual(released, [side.id, agent.id]);
});

test('completion metadata listeners see settled remote activity before refreshing the composer', async t => {
  const chat = createEmptyChatObject('model'); chat.chatCommandVersion = 1;
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
  const source = { onopen: null as any, onmessage: null as any, close() {} };
  t.after(startManagedChatBridge({ receive: async () => {}, reconnect() {} }, () => {}, { createSource: () => source }));
  source.onopen();
  const states: boolean[] = [];
  t.after(subscribeManagedChatMetadata(() => states.push(isChatRunningRemotely(chat.id))));
  for (const status of ['running', 'completed']) {
    source.onmessage({ data: JSON.stringify({ kind: 'chat-changed', chatId: chat.id,
      fields: { agentExecution: { executionId: 'execution', status } } }) });
    await new Promise(done => setImmediate(done));
  }
  assert.deepEqual(states, [true, false]);
});

test('an unsaved open chat watches project activity and upgrades to live output when its first send is admitted', async t => {
  const chat = createEmptyChatObject('model');
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
  notifyManagedChatView(chat.id);
  const sources: { url: string; onopen: any; onmessage: any; closed: boolean; close(): void }[] = [];
  const received: any[] = [];
  t.after(startManagedChatBridge({ receive: async frame => {
    received.push(frame); applySharedChatFrame(frame.chatId, frame.fields);
  }, reconnect() {} }, () => {}, { createSource: url => {
    const source = { url, onopen: null as any, onmessage: null as any, closed: false, close() { this.closed = true; } };
    sources.push(source); return source;
  } }));
  assert.equal(sources[0].url, '/api/chats/events', 'an unsaved id would close the stream with a 404');
  sources[0].onopen();
  window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-change', { detail: { chatId: chat.id,
    frame: { chatId: chat.id, fields: { chatCommandVersion: 1, agentPendingCommand: { commandId: 'first', state: 'accepted' } } } } }));
  await new Promise(done => setImmediate(done));
  assert.equal(sources.length, 2, 'admission subscribes the same mounted chat without navigation');
  assert.equal(sources[0].closed, true);
  assert.equal(sources[1].url, `/api/chats/events?chatId=${chat.id}`);
  sources[1].onopen();
  sources[1].onmessage({ data: JSON.stringify({ kind: 'frame', frame: { chatId: chat.id,
    fields: { agentPendingCommand: null, agentExecution: { executionId: 'first-run', status: 'running' } },
    live: { lastDelta: 'Working now', lastThinking: '', toolCallCount: 0 } } }) });
  await new Promise(done => setImmediate(done));
  assert.equal(chat.agentPendingCommand, undefined);
  assert.equal(chat.agentExecution?.status, 'running');
  assert.equal(received.at(-1).live.lastDelta, 'Working now');
});

test('project activity upgrades a mounted raw chat promoted by another client to full live output', async t => {
  const chat = createEmptyChatObject('model');
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
  notifyManagedChatView(chat.id);
  const urls: string[] = [], source = { onopen: null as any, onmessage: null as any, close() {} };
  t.after(startManagedChatBridge({ receive: async () => {}, reconnect() {} }, () => {}, { createSource: url => { urls.push(url); return source; } }));
  source.onopen();
  source.onmessage({ data: JSON.stringify({ kind: 'chat-changed', chatId: chat.id,
    fields: { chatCommandVersion: 1, agentExecution: { executionId: 'external', status: 'running' } } }) });
  await new Promise(done => setImmediate(done));
  assert.deepEqual(urls, ['/api/chats/events', `/api/chats/events?chatId=${chat.id}`]);
  setRemoteChatTurns([]);
  assert.equal(isChatRunningRemotely(chat.id), true, 'project notices keep managed activity separate from legacy presence');
});
test('reconnect recovers an offline completion and an incoming live notice supersedes a pending activity read', async t => {
  const parent = createEmptyChatObject('model'), child = createEmptyChatObject('model');
  child.chatCommandVersion = 1; child.agentExecution = { executionId: 'first', status: 'running' };
  setSessionStateForTests({ version: 6, activeId: parent.id, sidebarCollapsed: false, chats: [parent, child] });
  let resolve!: (response: Response) => void;
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', (url: string) => {
    requests.push(url); return new Promise<Response>(done => { resolve = done; });
  });
  const source = { onopen: null as any, onmessage: null as any, close() {} };
  const stop = startManagedChatBridge({ receive: async () => {}, reconnect() {} }, () => {}, { createSource: () => source });
  t.after(stop);
  const settled = { chatId: child.id, fields: { agentExecution: { executionId: 'first', status: 'completed' } } };
  source.onopen();
  source.onmessage({ data: JSON.stringify({ kind: 'baseline-end' }) });
  assert.deepEqual(requests, [`/api/chats/${child.id}?view=activity`]);
  resolve(Response.json(settled)); await new Promise(done => setImmediate(done));
  assert.equal(child.agentExecution?.status, 'completed');
  child.agentExecution!.status = 'running'; source.onopen();
  source.onmessage({ data: JSON.stringify({ kind: 'baseline-end' }) });
  source.onmessage({ data: JSON.stringify({ kind: 'chat-changed', chatId: child.id,
    fields: { agentExecution: { executionId: 'second', status: 'running' } } }) });
  resolve(Response.json(settled)); await new Promise(done => setImmediate(done));
  assert.deepEqual(child.agentExecution, { executionId: 'second', status: 'running' });
});
test('a first background notice creates a child under its parent and leaves its history available to load', async t => {
  const parent = createEmptyChatObject('model');
  setSessionStateForTests({ version: 6, activeId: parent.id, sidebarCollapsed: false, chats: [parent] });
  const source = { onopen: null as any, onmessage: null as any, close() {} };
  t.after(startManagedChatBridge({ receive: async () => {}, reconnect() {} }, () => {}, { createSource: () => source }));
  source.onopen();
  source.onmessage({ data: JSON.stringify({ kind: 'chat-changed', chatId: 'new-child', fields: { name: 'Inspect files', chatCommandVersion: 1,
    agentConversation: { version: 1, childChatId: 'new-child', parentChatId: parent.id, rootChatId: parent.id, journalOwnerId: parent.id,
      origin: 'delegated', createdAt: 1, capabilities: { canSend: true, canStop: true, canChooseModel: true } } } }) });
  await new Promise(done => setImmediate(done));
  const child = sessionState!.chats.find(chat => chat.id === 'new-child')!;
  assert.equal(child.name, 'Inspect files');
  assert.equal(child.agentConversation?.parentChatId, parent.id);
  assert.equal(child.historyLoaded, false);
  assert.equal(sessionState!.activeId, parent.id);
});

test('actual bridge honors explicit replay baselines and a first genuinely new raw request alerts once', async () => {
  const chat = createEmptyChatObject('model'); chat.id = 'raw';
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
  const notices: PushNotificationInput[] = [], source = { onopen: null as any, onmessage: null as any, closeCount: 0, close() { this.closeCount++; } };
  const stopProducer = createManagedChatNotificationProducer({ chats: () => sessionState!.chats, subscribe: subscribeManagedChatMetadata,
    push: input => notices.push(input), pushOutcome: input => notices.push(input) });
  let reconnects = 0;
  const stopBridge = startManagedChatBridge({ receive: async frame => { applySharedChatFrame(frame.chatId, frame.fields); }, reconnect: () => { reconnects++; } }, () => {}, { createSource: () => source });
  const emit = async (message: any) => { source.onmessage({ data: JSON.stringify(message) }); await new Promise(done => setImmediate(done)); };
  source.onopen(); assert.equal(reconnects, 1);
  await emit({ kind: 'chat-changed', chatId: 'raw', fields: { agentRequestSummary: [{ requestId: 'new', kind: 'approval' }] } });
  assert.deepEqual(notices.map(row => row.dedupeKey), ['request:new']);
  source.onopen();
  await emit({ kind: 'chat-changed', baseline: true, chatId: 'raw', fields: { agentRequestSummary: [{ requestId: 'new', kind: 'approval' }, { requestId: 'existing-replay', kind: 'question' }] } });
  assert.equal(notices.length, 1);
  await emit({ kind: 'frame', baseline: true, frame: { chatId: 'raw', fields: { chatCommandVersion: 1, agentExecution: { executionId: 'old', status: 'completed' } } } });
  assert.equal(notices.length, 1);
  await emit({ kind: 'frame', frame: { chatId: 'raw', fields: { agentExecution: { executionId: 'live', status: 'running' } } } });
  await emit({ kind: 'frame', frame: { chatId: 'raw', fields: { agentExecution: { executionId: 'live', status: 'failed' } } } });
  assert.deepEqual(notices.map(row => row.dedupeKey), ['request:new', 'execution:live']);
  const closedBeforeStop = source.closeCount;
  stopBridge(); stopProducer(); assert.equal(source.closeCount, closedBeforeStop + 1);
  await emit({ kind: 'frame', frame: { chatId: 'raw', fields: { agentExecution: { executionId: 'late', status: 'failed' } } } });
  assert.equal(notices.length, 2);
});


test('closing or replacing an observer aborts fallback hydration and ignores a late decoded canonical frame', async t => {
  const chat = createEmptyChatObject('model'); chat.chatCommandVersion = 1;
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
  const source = { onopen: null as any, onmessage: null as any, close() {} };
  let decoded!: (body: any) => void, signal: AbortSignal | undefined, receives = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    signal = options.signal as AbortSignal;
    return { ok: true, json: () => new Promise(resolve => { decoded = resolve; }) } as Response;
  });
  const stop = startManagedChatBridge({ receive: async () => { receives++; throw new Error('baseline needed'); }, reconnect() {} }, () => {}, { createSource: () => source });
  source.onopen();
  source.onmessage({ data: JSON.stringify({ kind: 'frame', frame: { chatId: chat.id, fields: { chatCommandVersion: 1 } } }) });
  await new Promise(done => setImmediate(done));
  assert.equal(receives, 1); assert.ok(signal);
  stop(); assert.equal(signal.aborted, true);
  decoded({ frame: { chatId: chat.id, fields: { chatCommandVersion: 1 }, history: { start: 0, length: 1, messages: [{ role: 'assistant', content: 'Late old view' }] } } });
  await new Promise(done => setImmediate(done));
  assert.equal(receives, 1, 'a closed observer cannot repaint from a late body');
});


test('a late raw ownership notice cannot downgrade a promoted root after rollback or reconnect', async t => {
  const chat = createEmptyChatObject('model'); chat.chatCommandVersion = 1; chat.profileReference = { profileId: 'promoted', profileVersion: 1 };
  chat.composerDraft = 'Other window draft';
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
  const source = { onopen: null as any, onmessage: null as any, close() {} };
  t.after(startManagedChatBridge({ receive: async frame => { applySharedChatFrame(frame.chatId, frame.fields); }, reconnect() {} }, () => {}, { createSource: () => source }));
  source.onopen();
  for (const kind of ['chat-changed', 'frame']) {
    const raw = { chatId: chat.id, fields: { chatCommandVersion: null, profileReference: null, name: 'Late raw summary' } };
    source.onmessage({ data: JSON.stringify(kind === 'frame' ? { kind, frame: raw } : { kind, ...raw }) });
    await new Promise(done => setImmediate(done));
    assert.equal(chat.chatCommandVersion, 1); assert.equal(chat.profileReference?.profileId, 'promoted');
    assert.equal(chat.composerDraft, 'Other window draft');
  }
});


test('reopening the same stream fences fallback reads from its previous connection epoch', async t => {
  const chat = createEmptyChatObject('model'); chat.chatCommandVersion = 1;
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
  const source = { onopen: null as any, onmessage: null as any, close() {} };
  let decoded!: (body: any) => void, signal!: AbortSignal, receives = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    signal = options.signal as AbortSignal;
    return { ok: true, json: () => new Promise(resolve => { decoded = resolve; }) } as Response;
  });
  t.after(startManagedChatBridge({ receive: async () => { receives++; if (receives === 1) throw new Error('needs baseline'); }, reconnect() {} }, () => {}, { createSource: () => source }));
  source.onopen();
  source.onmessage({ data: JSON.stringify({ kind: 'frame', frame: { chatId: chat.id, fields: { chatCommandVersion: 1 } } }) });
  await new Promise(done => setImmediate(done));
  source.onopen(); assert.equal(signal.aborted, true);
  decoded({ frame: { chatId: chat.id, fields: { chatCommandVersion: 1, name: 'Old baseline' } } });
  await new Promise(done => setImmediate(done));
  assert.equal(receives, 1);
});

test('slow hydration collapses cumulative text only between ordered boundaries and leaves other chats free', async t => {
  const a = createEmptyChatObject('model'), b = createEmptyChatObject('model');
  a.chatCommandVersion = b.chatCommandVersion = 1;
  setSessionStateForTests({ version: 6, activeId: a.id, sidebarCollapsed: false, chats: [a, b] });
  const source = { onopen: null as any, onmessage: null as any, close() {} };
  const seen: number[] = [];
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  t.after(startManagedChatBridge({ reconnect() {}, async receive(frame, current) {
    if (frame.sequence === 1) await held;
    if (current?.()) seen.push(frame.sequence);
  } }, () => {}, { createSource: () => source }));
  source.onopen();
  const emit = (sequence: number, extra = {}) => source.onmessage({ data: JSON.stringify({ kind: 'frame',
    frame: { chatId: a.id, hostId: 'minnow-server', sequence, epoch: 'a', running: true,
      live: { lastDelta: String(sequence), lastThinking: '', toolCallCount: 0 }, ...extra } }) });
  emit(1, { fields: {} });
  for (let n = 2; n <= 100; n++) emit(n);
  emit(101, { fields: { agentRequestSummary: [] } });
  emit(102); emit(103);
  emit(104, { running: false, live: null });
  emit(105, { chatId: b.id });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, [105]);
  resume();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, [105, 1, 100, 101, 103, 104]);
});

test('ordered metadata applies backpressure to its presentation channel and drains in order', async t => {
  const chat = createEmptyChatObject('model');
  chat.chatCommandVersion = 1;
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
  const source = { onopen: null as any, onmessage: null as any, pauseUntil: undefined as Promise<void> | undefined, close() {} };
  const seen: number[] = [];
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  t.after(startManagedChatBridge({ reconnect() {}, async receive(frame) {
    await held;
    seen.push(frame.sequence);
  } }, () => {}, { createSource: () => source }));
  source.onopen();
  const expected = Array.from({ length: 128 }, (_, i) => i);
  for (const sequence of expected) source.onmessage({ data: JSON.stringify({ kind: 'frame',
    frame: { chatId: chat.id, sequence, fields: { agentRequestSummary: [] } } }) });
  assert.ok(source.pauseUntil);
  assert.deepEqual(seen, []);
  resume();
  await source.pauseUntil;
  assert.deepEqual(seen, expected);
});

test('switching project forgets runs the new stream cannot settle, and keeps them on other workspace updates', async t => {
  const chat = createEmptyChatObject('model', '/work/one'); chat.chatCommandVersion = 1;
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
  const open = (path: string, label: string) => setWorkspaceFromServer({ path, label, isDefault: false });
  open('/work/one', 'one');
  t.after(resetWorkspaceStateForTests);
  t.after(startManagedChatBridge({ receive: async () => {}, reconnect() {} }, () => {}, {
    createSource: () => ({ onopen: null, onmessage: null, close() {} }) }));
  setRemoteChatTurns([chat.id], 'managed');
  open('/work/one', 'renamed');
  assert.equal(isChatRunningRemotely(chat.id), true);
  open('/work/two', 'two');
  assert.equal(isChatRunningRemotely(chat.id), false);
});
