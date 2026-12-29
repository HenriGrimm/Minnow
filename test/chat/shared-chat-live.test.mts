import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createHostChatCommandHandler, createSharedChatObserver, createSharedChatPublisher } from '../../src/chat/shared-chat-bridge.ts';
import { applySharedChatFrame, createEmptyChatObject, getSessionDirtyTrackingForTests, resetSessionPersistenceForTests, setChatRevisionForTests, setSessionStateForTests } from '../../src/state/sessions.ts';
import { shouldRelayChat } from '../../src/chat/remote-chat-client.ts';
import { readChatStreamText, registerChatStreamText, notifyChatStreamEnded, subscribeChatStreamActivity } from '../../src/chat/streaming-state.ts';
import { setChatView } from '../../src/appearance/chat-view.ts';
import { setChatAbort, setStreaming, streamingChatIds } from '../../src/app-state.ts';
import { setPairedDevice } from '../../src/api/session-token.ts';
import { setRemoteChatTurns, setRemoteChatPresence, isChatRunningRemotely } from '../../src/chat/remote-turn-state.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { persistComposerDraftOnChat, applyComposerDraftForChat } from '../../src/ui/composer-draft.ts';
import { sendMessageWithTools } from '../../src/chat/messaging.ts';
import { stopGeneration } from '../../src/chat/stop-generation.ts';
import { renderChatFromHistory, scheduleChatHistoryPendingPaint } from '../../src/ui/messages.ts';
import { beginFirstMessageSubmission, finishFirstMessageSubmission } from '../../src/chat/first-message-submission.ts';
import { mountGraphiteNewThread } from '../../src/ui/graphite-new-thread.ts';
import type { SharedChatFrame } from '../../src/chat/shared-chat-protocol.ts';
import type { RemoteChatCommand } from '../../src/chat/remote-chat-client.ts';
import { normalizeChatRow } from '../../src/state/session-schema.mjs';
import type { Chat } from '../../src/types';
import { renameChatTitle } from '../../src/state/sessions';
import { setChatPinned } from '../../src/state/chat-groups';
import { setChatArchived } from '../../src/state/chat-archive';
import { onActiveChatModelChange } from '../../src/ui/chat-model-ui';
import { setChatMode } from '../../src/ui/mode-selector';
import { hasCurrentChatSurface } from '../../src/ui/chat-surface-state';
import { initChatScroll } from '../../src/ui/chat-scroll';
import { refreshRemoteChatTurns } from '../../src/chat/turn-ownership';
import { createComposerWave } from '../../src/ui/composer-wave';
import { resetRunningToolClocks, tickRunningToolClocks } from '../../src/ui/running-tool-clock';

const CHAT = '11111111-1111-1111-1111-111111111111';
const originalFetch = globalThis.fetch;

function setup() {
  document.body.innerHTML = '<div id="chatArea"></div><textarea id="msgInput"></textarea><button id="sendBtn"></button>';
  const chat = createEmptyChatObject('model');
  chat.id = CHAT;
  chat.history = [{ role: 'user', content: 'Build it' }];
  setSessionStateForTests({ version: 6, activeId: CHAT, sidebarCollapsed: false, chats: [chat] });
  return chat;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  setPairedDevice(false);
  setStreaming(false);
  setRemoteChatTurns([]);
  setRemoteChatTurns([], 'managed');
  setChatAbort(CHAT, null);
  notifyChatStreamEnded(CHAT);
  resetSessionPersistenceForTests();
  setStorageModeForTests('localStorage');
  setSessionStateForTests(null);
});

test('publisher streams token differences, indexed tool messages and a terminal frame without waiting for session polling', async () => {
  const chat = setup();
  let text = { lastDelta: '', lastThinking: '', toolCallCount: 0 };
  registerChatStreamText(CHAT, () => text);
  const frames: Partial<SharedChatFrame>[] = [];
  const publisher = createSharedChatPublisher(async frame => { frames.push(structuredClone(frame)); });
  try {
    await publisher.update(CHAT, { type: 'round_start', index: 0 }, true);
    text = { ...text, lastDelta: 'Hello', lastThinking: 'Plan' };
    await publisher.update(CHAT, { type: 'delta', text: 'Hello' }, true);
    text = { ...text, lastDelta: 'Hello world', lastThinking: 'Plan ahead' };
    await publisher.update(CHAT, { type: 'delta', text: ' world' }, true);
    const token = frames.at(-1)!;
    assert.deepEqual(token.liveAppend, { textOffset: 5, thinkingOffset: 4, text: ' world', thinking: ' ahead' });
    assert.equal(token.history, undefined, 'tokens do not resend the transcript');
    chat.history.push({ role: 'assistant', content: 'Hello world' });
    await publisher.update(CHAT, { type: 'round_end', index: 0, toolCallCount: 0 } as any, true);
    assert.equal(frames.at(-1)!.history!.start, 1);
    assert.equal(frames.at(-1)!.history!.messages.length, 1);
    await publisher.update(CHAT, undefined, false);
    assert.equal(frames.at(-1)!.running, false, 'terminal state is sent even when prose did not change');
    assert.equal(frames.at(-1)!.live, null);
  } finally { publisher.dispose(); }
});

test('observer-only metadata invalidates a mounted view without marking the transcript dirty', () => {
  const chat = setup();
  renderChatFromHistory(chat);
  const area = document.getElementById('chatArea')!;
  assert.equal(hasCurrentChatSurface(area, chat), true);
  const before = getSessionDirtyTrackingForTests().dirtyChatIds;
  applySharedChatFrame(CHAT, { turnError: true });
  assert.equal(hasCurrentChatSurface(area, chat), false);
  assert.deepEqual(getSessionDirtyTrackingForTests().dirtyChatIds, before);
});

test('managed live frames feed the composer wave activity until the turn settles', async () => {
  setup();
  const observer = createSharedChatObserver(() => {});
  const activity: ReturnType<typeof readChatStreamText>[] = [];
  const unsubscribe = subscribeChatStreamActivity(id => {
    if (id === CHAT) activity.push(readChatStreamText(id));
  });
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'minnow-server', sequence: 1, epoch: 'turn',
    running: true, live: { lastDelta: '', lastThinking: '', toolCallCount: 0, phase: 'thinking' } };
  try {
    await observer.receive(frame);
    assert.deepEqual(activity, [{ ...frame.live, epoch: 'turn', completedModelRounds: undefined }]);
    assert.equal(document.querySelector('#sendBtn .composer-wave')?.getAttribute('data-tone'), 'live');

    const live = { lastDelta: 'Done', lastThinking: 'Plan ahead', toolCallCount: 1 };
    await observer.receive({ ...frame, sequence: 2, live });
    assert.deepEqual(activity.at(-1), { ...live, epoch: 'turn', completedModelRounds: undefined });

    await observer.receive({ ...frame, sequence: 3, live: null, completedModelRounds: 1 });
    assert.deepEqual(activity.at(-1), { lastDelta: '', lastThinking: '', toolCallCount: 0, epoch: 'turn', completedModelRounds: 1 });
    assert.equal(document.querySelector('#sendBtn .composer-wave')?.getAttribute('data-tone'), 'live');

    const nextRound = { lastDelta: 'Next step', lastThinking: '', toolCallCount: 0 };
    await observer.receive({ ...frame, sequence: 4, live: nextRound, completedModelRounds: 1 });
    assert.deepEqual(activity.at(-1), { ...nextRound, epoch: 'turn', completedModelRounds: 1 });

    await observer.receive({ ...frame, sequence: 5, running: false, live: null });
    assert.equal(readChatStreamText(CHAT), null);
    assert.equal(document.querySelector('#sendBtn .composer-wave')?.getAttribute('data-tone'), 'idle');
  } finally {
    unsubscribe();
    observer.dispose();
  }
});

test('the stop rim follows the stream without amplifying or replaying fast bursts', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const paths = new Map<HTMLCanvasElement, number[][]>();
  const prototype = Object.getPrototypeOf(document.createElement('canvas'));
  t.mock.method(prototype, 'getBoundingClientRect', () => new window.DOMRect(0, 0, 70, 70));
  t.mock.method(prototype, 'getContext', function (this: HTMLCanvasElement) {
    const points: number[][] = [];
    paths.set(this, points);
    return {
      clearRect() { points.length = 0; }, setTransform() {}, beginPath() {}, closePath() {}, moveTo() {},
      quadraticCurveTo(...point: number[]) { points.push(point); }, fill() {}, stroke() {}, fillRect() {},
      getImageData: () => ({ data: [158, 197, 167, 255] }),
    };
  });
  const empty = { lastDelta: '', lastThinking: '', toolCallCount: 0 };
  function mount() {
    const button = document.body.appendChild(document.createElement('button'));
    button.style.borderRadius = '23px';
    const wave = createComposerWave(button);
    wave.setLive(true);
    t.after(() => { wave.dispose(); button.remove(); });
    return { wave, path: paths.get(button.querySelector('canvas')!)! };
  }
  function tick() {
    now += 34;
    t.mock.timers.tick(34);
  }
  const quiet = mount();
  const samples = [{ ...empty, phase: 'thinking' }, { ...empty, phase: 'generating' },
    { ...empty, completedModelRounds: 1 }, { ...empty, toolCallCount: 1 }, { ...empty, lastDelta: 'Streamed reply' }];
  const active = samples.map(sample => {
    const rim = mount();
    rim.wave.feed(sample, empty);
    return rim;
  });
  /** How far a rim's drawn points travel over the following frames, while `each` runs before every frame. */
  function travel(rims: Array<ReturnType<typeof mount>>, frames: number, each: (frame: number) => void = () => {}) {
    const totals = rims.map(() => 0);
    let previous = rims.map(rim => rim.path.map(point => [...point]));
    for (let frame = 0; frame < frames; frame++) {
      each(frame);
      tick();
      rims.forEach((rim, index) => {
        rim.path.forEach((point, at) => {
          const was = previous[index][at];
          if (was) totals[index] += Math.hypot(point[2] - was[2], point[3] - was[3]);
        });
      });
      previous = rims.map(rim => rim.path.map(point => [...point]));
    }
    return totals;
  }

  // Already saturating (400 chars at once), a huge burst (10k) and the same text in 100 fragments.
  const saturated = mount(), burst = mount(), fragmented = mount();
  saturated.wave.feed({ ...empty, lastDelta: 'word '.repeat(80) }, empty);
  burst.wave.feed({ ...empty, lastDelta: 'word '.repeat(2_000) }, empty);
  let before = empty;
  for (let index = 0; index < 100; index++) {
    const next = { ...before, lastDelta: before.lastDelta + 'word ' };
    fragmented.wave.feed(next, before);
    before = next;
  }
  tick();
  assert.ok(quiet.path.length);
  for (const rim of active) assert.notDeepEqual(rim.path, quiet.path);
  // Past saturation more text neither swells the rim further nor queues up a replay.
  const [reference, burstTravel, fragmentedTravel] = travel([saturated, burst, fragmented], 25);
  assert.ok(burstTravel < reference * 1.5, `burst moved ${burstTravel}, saturated ${reference}`);
  assert.ok(fragmentedTravel < reference * 1.5, `fragments moved ${fragmentedTravel}, saturated ${reference}`);

  // The rim tracks the stream: a steady reply (~300 chars/s) stirs it far more than a trickle,
  // while a very fast model (~3,000 chars/s) looks no wilder than the steady reply.
  const trickle = mount(), steady = mount(), torrent = mount();
  const streams = new Map([[trickle, empty], [steady, empty], [torrent, empty]]);
  const stream = (rim: ReturnType<typeof mount>, text: string) => {
    const before = streams.get(rim)!, next = { ...before, lastDelta: before.lastDelta + text };
    rim.wave.feed(next, before);
    streams.set(rim, next);
  };
  const [trickleTravel, steadyTravel, torrentTravel] = travel([trickle, steady, torrent], 30, frame => {
    if (frame % 6 === 0) stream(trickle, 'a ');
    stream(steady, 'streaming ');
    stream(torrent, 'streaming '.repeat(10));
  });
  assert.ok(steadyTravel > trickleTravel * 1.5, `steady moved ${steadyTravel}, trickle ${trickleTravel}`);
  assert.ok(torrentTravel < steadyTravel * 1.3, `torrent moved ${torrentTravel}, steady ${steadyTravel}`);

  // A turn that starts and finishes before the next paint leaves no pending activity.
  const short = mount(), fresh = mount();
  short.wave.feed({ ...empty, lastDelta: 'word '.repeat(2_000) }, empty);
  short.wave.setLive(false);
  short.wave.setLive(true);
  tick();
  assert.deepEqual(short.path, fresh.path);
});

test('Graphite New chat keeps the wired composer outside the hidden transcript', () => {
  const chat = setup();
  chat.history = [];
  document.body.innerHTML = `<div id="mainColumn">
    <div class="chat-viewport"><div id="chatArea"></div></div>
    <div class="input-bar"><textarea id="msgInput"></textarea><button id="sendBtn"></button></div>
  </div>`;
  const composer = document.querySelector('.input-bar');
  assert.ok(composer);
  renderChatFromHistory(chat);
  assert.equal(document.querySelector('#hubComposerSlot .input-bar'), composer);

  mountGraphiteNewThread()(true);
  renderChatFromHistory(chat);

  assert.equal(document.querySelector('#mainColumn.graphite-new-thread > .input-bar'), composer);
  assert.equal(document.getElementById('vibeHub'), null);
});

test('an idle accepted send appears in the transcript until its canonical input arrives without duplicating saved history', async () => {
  const chat = setup(); chat.chatCommandVersion = 1; chat.history = [];
  globalThis.fetch = async () => Response.json({ runs: [] });
  const observer = createSharedChatObserver(active => { if (active) renderChatFromHistory(chat); });
  const pending = { id: 'first-input', text: 'Review the chat', createdAt: 1,
    provenance: { version: 1, actor: 'human', source: 'composer', kind: 'human_message' } };
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'minnow-server', sequence: 1, epoch: 'idle', running: false, live: null,
    fields: { pendingMessageQueue: [pending], agentPendingCommand: { commandId: pending.id, state: 'queued', held: false } } };
  try {
    await observer.receive(frame);
    const row = document.querySelector('.msg.user.msg--sending')!;
    assert.ok(row);
    assert.match(row.textContent!, /Review the chat/);
    assert.equal(row.querySelector('[role="status"]'), null);
    const sending = row.nextElementSibling!;
    assert.ok(sending.matches('.msg.assistant.msg--sending-status'));
    assert.equal(sending.querySelector('.stream-status__label')?.textContent, 'Sending…');
    const status = sending.querySelector('.stream-status');
    const sendingLetter = status?.querySelector('.activity-shimmer__char');
    assert.ok(sendingLetter);
    assert.equal(row.hasAttribute('data-history-index'), false);
    assert.equal(row.querySelector('.message-actions'), null);
    assert.equal(document.getElementById('composerMessageQueue')!.classList.contains('hidden'), true);
    assert.equal(chat.history.length, 0);
    assert.equal(getSessionDirtyTrackingForTests().dirtyChatIds.includes(CHAT), false);
    // A repeated snapshot or remount preserves one view of the same accepted input.
    await observer.receive({ ...frame, sequence: 2 });
    assert.equal(document.querySelectorAll('.msg.user').length, 1);
    assert.ok(document.querySelector('.stream-status') === status, 'a repeated snapshot keeps the same indicator');
    const canonical = { role: 'user' as const, content: pending.text, commandId: pending.id, provenance: pending.provenance };
    await observer.receive({ ...frame, sequence: 3, running: true, epoch: 'new-turn',
      fields: { pendingMessageQueue: null, agentPendingCommand: null,
        agentExecution: { executionId: 'new-turn', commandId: pending.id, status: 'running' } },
      history: { start: 0, length: 1, messages: [canonical as any] } });
    assert.equal(chat.history.length, 1);
    assert.equal(document.querySelectorAll('.msg.user').length, 1);
    assert.equal(document.querySelector('.msg--sending'), null);
    assert.equal(document.querySelector('.msg.user')?.getAttribute('data-history-index'), '0');
    assert.ok(document.querySelector('.msg.user')!.compareDocumentPosition(sending) & Node.DOCUMENT_POSITION_FOLLOWING);
    assert.ok(document.querySelector('.stream-status') === status, 'admission can commit before the stream opens');
    assert.ok(status?.querySelector('.activity-shimmer__char') === sendingLetter, 'acknowledgement leaves the Sending animation in progress');
    const live = { lastDelta: '', lastThinking: '', toolCallCount: 0 };
    await observer.receive({ chatId: CHAT, hostId: frame.hostId, sequence: 4, epoch: 'new-turn', running: true, live });
    assert.equal(document.querySelector('.msg--sending-status'), null);
    assert.ok(document.querySelector('.stream-status') === status, 'the first live frame adopts the same indicator');
    assert.equal(status?.querySelector('.stream-status__label')?.textContent, 'Processing prompt…');
    assert.ok(status?.querySelector('.activity-shimmer__visual--outgoing .activity-shimmer__char') === sendingLetter);
    assert.ok(status?.querySelector('.activity-shimmer__visual--incoming .activity-shimmer__char'));
    await observer.receive({ chatId: CHAT, hostId: frame.hostId, sequence: 5, epoch: 'new-turn', running: true,
      live: { ...live, lastDelta: 'Here is the review.' } });
    assert.ok(document.querySelector('.stream-status') === status, 'the first token keeps the same indicator mounted');
    assert.ok(status?.classList.contains('hidden'));
    assert.match(sending.querySelector('.msg-bubble')?.textContent ?? '', /Here is the review/);
  } finally { observer.dispose(); }
});

test('pending input keeps human attribution and exact command identity when rendered before execution', () => {
  const chat = setup(); chat.chatCommandVersion = 1;
  globalThis.fetch = async () => Response.json({ runs: [] });
  const item = { id: 'pending', text: 'Build it', createdAt: 1,
    provenance: { version: 1 as const, actor: 'human' as const, source: 'composer' as const, kind: 'human_message' as const } };
  chat.pendingMessageQueue = [item];
  chat.agentPendingCommand = { commandId: item.id, runId: null, state: 'queued', held: false };
  renderChatFromHistory(chat);
  assert.equal(document.querySelectorAll('.msg.user').length, 2, 'equal text from another command is a separate message');
  chat.history[0] = { role: 'user', content: item.text, commandId: item.id };
  renderChatFromHistory(chat);
  assert.equal(document.querySelectorAll('.msg.user').length, 1, 'the exact canonical input replaces its pending view');
  chat.history = [];
  for (const patch of [{ provenance: { ...item.provenance, actor: 'system' } }, { hiddenFromTranscript: true }]) {
    chat.pendingMessageQueue = [{ ...item, ...patch } as any];
    renderChatFromHistory(chat);
    assert.equal(document.querySelector('.msg--sending'), null, 'hidden and non-human input cannot be attributed to the user');
    assert.equal(document.getElementById('composerMessageQueue')!.classList.contains('hidden'), false);
  }
});

test('settling a turn keeps its painted rows and fills in the round stats in place', () => {
  const chat = setup(); chat.chatCommandVersion = 1;
  globalThis.fetch = async () => Response.json({ runs: [] });
  chat.history = [{ role: 'user', content: 'Build it', commandId: 'c1' },
    { role: 'assistant', content: 'Reading first.', tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] },
    { role: 'tool', tool_call_id: 't1', content: 'body' }];
  renderChatFromHistory(chat);
  const area = document.getElementById('chatArea')!;
  const user = area.querySelector('.msg.user');
  const round = area.querySelector('.msg.assistant[data-history-index="1"]');
  assert.ok(user && round);
  chat.history = [{ ...chat.history[0], workStatus: 'completed', workDurationMs: 4200 } as never,
    { ...chat.history[1], stats: { tokens_per_second: 42.5 } } as never, chat.history[2],
    { role: 'assistant', content: 'All done.' }];
  renderChatFromHistory(chat);
  assert.ok(area.querySelector('.msg.user') === user, 'settlement stamps append instead of rebuilding');
  assert.ok(area.querySelector('.msg.assistant[data-history-index="1"]') === round);
  assert.match(round!.querySelector('.msg-stats')?.textContent ?? '', /42\.5 tok\/s/);
  assert.match(area.textContent ?? '', /All done\./);
});

test('a first message listed by the server before its send receipt returns is shown once', () => {
  const chat = setup(); chat.chatCommandVersion = 1; chat.history = [];
  globalThis.fetch = async () => Response.json({ runs: [] });
  const provenance = { version: 1 as const, actor: 'human' as const, source: 'composer' as const, kind: 'human_message' as const };
  beginFirstMessageSubmission(chat, { id: 'local-echo', text: 'Build it', createdAt: 1 });
  try {
    renderChatFromHistory(chat);
    const echo = document.querySelector('.msg.user');
    chat.pendingMessageQueue = [{ id: 'command-1', text: 'Build it', createdAt: 1, provenance }];
    chat.agentPendingCommand = { commandId: 'command-1', runId: null, state: 'accepted', held: false };
    renderChatFromHistory(chat);
    assert.equal(document.querySelectorAll('.msg.user').length, 1);
    assert.ok(document.querySelector('.msg.user') === echo, 'the painted echo stays in place');
  } finally { finishFirstMessageSubmission(chat, 'local-echo'); }
});

function setupLead() {
  const chat = setup(); chat.chatCommandVersion = 1;
  globalThis.fetch = async () => Response.json({ runs: [], chats: [], budget: { paused: false }, pendingUpdates: 0 });
  chat.lead = { version: 1, projectId: 'project' };
  return chat;
}

test('a Lead steer survives remount and reconciles by command, not matching text', () => {
  const chat = setupLead();
  chat.agentExecution = { executionId: 'lead', commandId: 'original', status: 'waiting_for_agents', createdAt: 1, updatedAt: 1 };
  const provenance = { version: 1 as const, actor: 'human' as const, source: 'composer' as const, kind: 'human_message' as const };
  chat.pendingMessageQueue = [{ id: 'later', kind: 'send', text: 'Build it', createdAt: 1, provenance },
    { id: 'now', kind: 'steer', text: 'Build it', createdAt: 2, provenance }];
  for (let i = 0; i < 2; i++) {
    renderChatFromHistory(chat);
    const row = document.querySelector('.msg.user.msg--sending')!;
    assert.equal(row.querySelector('.msg-bubble')?.textContent, 'Build it');
    assert.equal(row.querySelector('[role="status"]')?.textContent, 'Waiting to steer…');
    assert.equal(document.querySelectorAll('.msg.user').length, 2);
    assert.ok(document.querySelector('[aria-label="Steer current run"]'));
    if (!i) document.getElementById('chatArea')!.replaceChildren();
  }
  chat.history.push({ role: 'user', content: 'Build it', provenance, commandId: 'now', steer: true });
  renderChatFromHistory(chat);
  assert.equal(document.querySelectorAll('.msg.user').length, 2);
  assert.equal(document.querySelector('.msg--sending'), null);
});

test('when completion wins the boundary, a requeued Lead input stops saying it is steering', () => {
  const chat = setupLead();
  chat.agentExecution = { executionId: 'lead', commandId: 'original', status: 'running', createdAt: 1, updatedAt: 1 };
  const provenance = { version: 1 as const, actor: 'human' as const, source: 'composer' as const, kind: 'human_message' as const };
  const item = { id: 'late', text: 'Late correction', createdAt: 1, provenance };
  chat.pendingMessageQueue = [{ ...item, kind: 'steer' }];
  renderChatFromHistory(chat);
  assert.ok(document.querySelector('.msg-steer-status'));
  chat.agentExecution.status = 'completed';
  chat.agentPendingCommand = { commandId: item.id, runId: null, state: 'queued', held: false };
  chat.pendingMessageQueue = [{ ...item, kind: 'send' }];
  renderChatFromHistory(chat);
  assert.equal(document.querySelectorAll('.msg.user').length, 2);
  assert.equal(document.querySelectorAll('.msg-steer-status').length, 0);
});

test('running managed steering shows separate image bubbles immediately and replaces them once', () => {
  const chat = setup(); chat.chatCommandVersion = 1;
  globalThis.fetch = async () => Response.json({ runs: [] });
  const provenance = { version: 1 as const, actor: 'human' as const, source: 'composer' as const, kind: 'human_message' as const };
  const images = [{ name: 'screen.png', dataUrl: 'data:image/png;base64,YWJjZA==' }];
  chat.agentExecution = { executionId: 'active-steering', commandId: 'original', status: 'running', createdAt: 1, updatedAt: 1 };
  chat.pendingMessageQueue = [{ id: 'first-steer', text: 'Use this screenshot\n\n[image: screen.png]', kind: 'steer', createdAt: 2, provenance, images },
    { id: 'second-steer', text: 'Keep the existing controls', kind: 'steer', createdAt: 3, provenance }];
  renderChatFromHistory(chat);
  const pending = [...document.querySelectorAll('.msg--sending')];
  assert.equal(pending.length, 2);
  assert.equal(pending[0].querySelector('img')?.getAttribute('src'), images[0].dataUrl);
  assert.equal(document.querySelector('.msg-send-status, .msg-steer-chip'), null);
  assert.equal(document.getElementById('composerMessageQueue')!.classList.contains('hidden'), true);
  const items = chat.pendingMessageQueue;
  chat.history.push(...items.map(item => ({ role: 'user' as const, content: item.text, commandId: item.id, provenance, images: item.images, steer: true })));
  renderChatFromHistory(chat);
  assert.equal(document.querySelectorAll('.msg--sending').length, 0, 'canonical rows win even before pending metadata catches up');
  assert.equal(document.querySelectorAll('.msg.user').length, 3);
});

test('execution metadata arriving before canonical history keeps the first input visible', async () => {
  const chat = setup(); chat.chatCommandVersion = 1; chat.history = [];
  globalThis.fetch = async () => Response.json({ runs: [] });
  const observer = createSharedChatObserver(active => { if (active) renderChatFromHistory(chat); });
  const item = { id: 'starting-input', text: 'Keep this visible', createdAt: 1,
    provenance: { version: 1, actor: 'human', source: 'composer', kind: 'human_message' } };
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'minnow-server', sequence: 1, epoch: 'idle', running: false, live: null,
    fields: { pendingMessageQueue: [item], agentPendingCommand: { commandId: item.id, state: 'accepted', held: false } } };
  try {
    await observer.receive(frame);
    const row = document.querySelector('.msg--sending');
    assert.ok(row);
    await observer.receive({ ...frame, sequence: 2, running: true, epoch: 'starting',
      fields: { pendingMessageQueue: null, agentPendingCommand: null,
        agentExecution: { commandId: item.id, executionId: 'starting', status: 'running' } } });
    assert.equal(document.querySelector('.msg--sending'), row, 'the accepted row survives the metadata/history gap');
    assert.equal(document.getElementById('vibeHub'), null, 'the new chat screen must not return during startup');
    assert.equal(chat.history.length, 0, 'the pending echo never writes to saved history');
    await observer.receive({ ...frame, sequence: 3, running: true, epoch: 'starting', fields: {},
      history: { start: 0, length: 1, messages: [{ role: 'user', content: item.text, commandId: item.id }] } });
    assert.equal(document.querySelectorAll('.msg.user').length, 1);
    assert.equal(document.querySelector('.msg--sending'), null);
  } finally { observer.dispose(); }
});

test('tool results, subsequent rounds and metadata retain existing rows and expanded details', async () => {
  const chat = setup(); chat.chatCommandVersion = 1;
  globalThis.fetch = async () => Response.json({ runs: [] });
  chat.history.push({ role: 'assistant', content: 'I will inspect the files.', tool_calls: [
    { id: 'read-one', type: 'function', function: { name: 'read_file', arguments: '{"path":"one.ts"}' } },
    { id: 'read-two', type: 'function', function: { name: 'read_file', arguments: '{"path":"two.ts"}' } },
  ] });
  const observer = createSharedChatObserver(active => { if (active) renderChatFromHistory(chat); });
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'minnow-server', sequence: 1, epoch: 'working', running: true, live: null,
    fields: { agentExecution: { executionId: 'working', status: 'running' } } };
  try {
    await observer.receive(frame);
    const user = document.querySelector('.msg.user');
    const assistant = document.querySelector('.msg.assistant');
    const batch = document.querySelector<HTMLDetailsElement>('.tool-call-batch')!;
    const tool = document.querySelector<HTMLElement>('[data-tool-call-id="read-one"]')!;
    const details = tool.querySelector<HTMLDetailsElement>('details')!;
    document.querySelector<HTMLButtonElement>('.chat-fold')!.click();
    assert.equal(batch.open, true); details.open = true;
    const summary = details.querySelector('summary')!;
    summary.focus();
    await observer.receive({ ...frame, sequence: 2, history: { start: 2, length: 4,
      messages: [
        { role: 'tool', tool_call_id: 'read-one', content: 'First file contents' },
        { role: 'tool', tool_call_id: 'read-two', content: 'Error: file not found' },
      ] } });
    assert.equal(document.querySelector('.msg.user'), user);
    assert.equal(document.querySelector('.msg.assistant'), assistant);
    assert.equal(document.querySelector('.tool-call-batch'), batch);
    assert.equal(document.querySelector('[data-tool-call-id="read-one"]'), tool);
    assert.equal(details.open, true);
    assert.equal(batch.open, true);
    assert.equal(document.activeElement, summary);
    assert.match(tool.textContent!, /First file contents/);
    assert.equal(tool.hasAttribute('aria-busy'), false);
    assert.ok(batch.querySelector<HTMLElement>('[data-tool-call-id="read-two"]')?.hidden);
    assert.equal(batch.querySelector('.tool-call-batch__label')?.textContent, 'Explored 1 file');
    await observer.receive({ ...frame, sequence: 3, history: { start: 4, length: 5,
      messages: [{ role: 'assistant', content: 'Now checking the next part.' }] } });
    await observer.receive({ ...frame, sequence: 4, fields: { name: 'Updated title' } });
    assert.equal(document.querySelector('.msg.user'), user);
    assert.equal(document.querySelector('.tool-call-batch'), batch);
    assert.equal(details.open, true);
    assert.equal(document.querySelectorAll('.msg.assistant').length, 2);
    assert.equal(document.querySelectorAll('.tool-call-msg').length, 2);
    await observer.receive({ ...frame, sequence: 5, running: false, fields: { agentExecution: { status: 'completed' } } });
    assert.equal(document.querySelector('.tool-call-batch'), batch, 'settling a turn also preserves disclosures');
  } finally { observer.dispose(); }
});

test('a coalesced replay frame refreshes the rewritten prefix before showing new output', async () => {
  const chat = setup();
  chat.chatCommandVersion = 1;
  chat.historyRewriteRevision = 0;
  chat.history = Array.from({ length: 25 }, (_, index) => ({ role: 'user', content: `Old message ${index}` }));
  const history = [{ role: 'user' as const, content: 'Edited message' }, ...chat.history.slice(1)];
  const digest = 'b'.repeat(64);
  let reads = 0;
  globalThis.fetch = async url => {
    assert.equal(String(url), `/api/config/sessions/history/${CHAT}?detail=1`);
    reads++;
    return Response.json({ chatId: CHAT, history, detail: { historyDigest: digest, historyRewriteRevision: 32 } });
  };
  const observer = createSharedChatObserver(() => {});
  try {
    const frame = { chatId: CHAT, hostId: 'minnow-server', sequence: 1, running: false,
      fields: { historyDigest: digest, historyRewriteRevision: 32 },
      history: { start: 5, length: 25, messages: history.slice(5) } };
    await observer.receive(frame);
    assert.deepEqual(chat.history, history);
    assert.equal(chat.historyDigest, digest);
    await observer.receive({ ...frame, sequence: 2 });
    assert.equal(reads, 1);
  } finally { observer.dispose(); }
});

test('metadata refreshes retain the current streaming row but real history edits repaint', async () => {
  const chat = setup(); chat.chatCommandVersion = 1;
  globalThis.fetch = async () => Response.json({ runs: [] });
  const observer = createSharedChatObserver(active => { if (active) renderChatFromHistory(chat); });
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'minnow-server', sequence: 1, epoch: 'working', running: true,
    fields: { name: 'Working' }, live: { lastDelta: 'A live answer', lastThinking: '', toolCallCount: 0 } };
  try {
    await observer.receive(frame);
    const user = document.querySelector('.msg.user');
    const live = document.querySelector('.msg.assistant');
    await observer.receive({ ...frame, sequence: 2, fields: { name: 'Still working' } });
    assert.equal(document.querySelector('.msg.user'), user);
    assert.equal(document.querySelector('.msg.assistant'), live);
    await observer.receive({ ...frame, sequence: 3, running: false, live: null,
      history: { start: 0, length: 1, messages: [{ role: 'user', content: 'A corrected message' }] } });
    assert.match(document.querySelector('.msg.user')!.textContent!, /A corrected message/);
    assert.notEqual(document.querySelector('.msg.user'), user, 'edits cannot reuse stale rendered content');
  } finally { observer.dispose(); }
});

test('appending managed output preserves an up-thread reader instead of their distance from the bottom', async () => {
  const chat = setup(); chat.chatCommandVersion = 1;
  chat.history = Array.from({ length: 8 }, (_, i) => i % 2
    ? { role: 'assistant' as const, content: `Answer ${i}` }
    : { role: 'user' as const, content: `Question ${i}` });
  globalThis.fetch = async () => Response.json({ runs: [] });
  const area = document.getElementById('chatArea')!;
  let top = 0;
  Object.defineProperties(area, {
    scrollHeight: { get: () => area.querySelectorAll('.msg[data-history-index]').length * 100 },
    clientHeight: { value: 300 }, offsetHeight: { value: 300 },
    scrollTop: { get: () => top, set: value => { top = value; } },
  });
  area.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 300, width: 800, height: 300, toJSON() {} });
  initChatScroll();
  renderChatFromHistory(chat);
  for (const row of area.querySelectorAll<HTMLElement>('.msg[data-history-index]')) {
    const index = Number(row.dataset.historyIndex);
    row.getBoundingClientRect = () => ({ x: 0, y: index * 100 - top, top: index * 100 - top,
      left: 0, right: 800, bottom: (index + 1) * 100 - top, width: 800, height: 100, toJSON() {} });
  }
  area.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -300 }));
  top = 200; area.dispatchEvent(new window.Event('scroll'));
  const visible = area.querySelector<HTMLElement>('[data-history-index="2"]')!;
  const observer = createSharedChatObserver(active => { if (active) renderChatFromHistory(chat); });
  try {
    await observer.receive({ chatId: CHAT, hostId: 'minnow-server', sequence: 1, epoch: 'next', running: true, live: null,
      history: { start: 8, length: 10, messages: [
        { role: 'user', content: 'Next question' }, { role: 'assistant', content: 'New output below the reader' },
      ] } });
    assert.equal(top, 200, 'new output below the viewport cannot move the reader');
    assert.equal(area.querySelector('[data-history-index="2"]'), visible);
    assert.equal(visible.getBoundingClientRect().top, 0);
  } finally { observer.dispose(); }
});

test('managed observer emits one payload-free received-to-DOM timing and disposes queued frames', async () => {
  const chat = setup(); let clock = 0;
  const events: unknown[] = [];
  const observer = createSharedChatObserver(() => {}, { clock: () => clock, onTiming: event => events.push(event) });
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'server', sequence: 1, epoch: 'execution', running: true,
    live: { lastDelta: 'Visible prose', lastThinking: '', toolCallCount: 0 } };
  const pending = observer.receive(frame); clock = 45;
  await pending;
  assert.equal(events.length, 1);
  assert.equal((events[0] as any).stage, 'first_prose_dom');
  assert.equal((events[0] as any).durationMs, 45);
  assert.equal(JSON.stringify(events).includes('Visible prose'), false);
  await observer.receive({ ...frame, sequence: 2, live: { ...frame.live!, lastDelta: 'Visible prose continued' } });
  assert.equal(events.length, 1);
  const queued = observer.receive({ ...frame, sequence: 3, live: { ...frame.live!, lastDelta: 'Do not repaint disposed viewer' } });
  observer.dispose(); await queued;
  assert.doesNotMatch(document.body.textContent!, /Do not repaint disposed/);
  assert.equal(chat.history.length, 1, 'diagnostics and streaming never write canonical content');
});

test('repeated shared thinking snapshots keep a single visible reasoning indicator', async () => {
  setup();
  const observer = createSharedChatObserver(() => {});
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'pc', sequence: 1, epoch: 'turn', running: true,
    live: { lastDelta: '', lastThinking: 'Inspecting the renderer', phase: 'thinking', toolCallCount: 0 } };
  try {
    await observer.receive(frame);
    await observer.receive({ ...frame, sequence: 2,
      live: { ...frame.live!, lastThinking: 'Inspecting the renderer and status labels' } });
    assert.equal(document.querySelectorAll('.thought-stage .thoughts-toggle').length, 1);
    assert.equal(document.querySelectorAll('.stream-status:not(.hidden)').length, 0);
  } finally { observer.dispose(); }
});

test('a model that goes back to thinking or calls a tool after its prose says so instead of leaving a lone caret', async () => {
  setup();
  const observer = createSharedChatObserver(() => {});
  const live = { lastDelta: 'All four docks render. Next I am checking night.', lastThinking: '', toolCallCount: 0 };
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'pc', sequence: 1, epoch: 'turn', running: true,
    live: { ...live, phase: 'generating' } };
  const caret = () => document.querySelector<HTMLElement>('.msg.assistant .cursor--prose');
  const step = () => document.querySelector('.msg.assistant .tool-start-indicator__label')?.textContent ?? null;
  try {
    await observer.receive(frame);
    assert.notEqual(caret()?.style.display, 'none');
    assert.equal(step(), null);

    await observer.receive({ ...frame, sequence: 2, live: { ...live, phase: 'thinking' } });
    assert.equal(caret()?.style.display, 'none');
    assert.equal(step(), 'Thinking…');

    await observer.receive({ ...frame, sequence: 3, live: { ...live, phase: 'tools', currentTool: 'save_file',
      toolProgress: { stage: 'preparing', argumentChars: 1200, fileName: 'night.ts' } } });
    assert.equal(step(), 'Calling Save file…');
    assert.match(document.querySelector('.tool-start-indicator__detail')?.textContent ?? '', /night\.ts · 1,200 characters/);
    assert.equal(document.querySelectorAll('.tool-start-indicator').length, 1);

    await observer.receive({ ...frame, sequence: 4, live: { ...live, lastDelta: `${live.lastDelta} More.`, phase: 'generating' } });
    await new Promise(resolve => window.requestAnimationFrame(resolve));
    assert.notEqual(caret()?.style.display, 'none');
    assert.equal(step(), null);
  } finally { observer.dispose(); }
});

test('a tool call still being written keeps the live row up after its round prose is saved', async () => {
  setup();
  const observer = createSharedChatObserver(() => {});
  const live = { lastDelta: '', lastThinking: '', toolCallCount: 1, phase: 'tools' as const, currentTool: 'save_file' };
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'pc', sequence: 1, epoch: 'turn', running: true,
    live: { ...live, toolProgress: { stage: 'preparing', argumentChars: 1200, fileName: 'night.ts' } } };
  const detail = () => document.querySelector('.msg.assistant .stream-status:not(.hidden) .stream-status__detail')?.textContent?.trim() ?? null;
  const frameDone = () => new Promise(resolve => window.requestAnimationFrame(resolve));
  try {
    await observer.receive(frame);
    assert.equal(detail(), 'Preparing night.ts · 1,200 characters', 'nothing is saved yet: the live row is the only sign of progress');
    await observer.receive({ ...frame, sequence: 2, live: { ...live, toolProgress: { stage: 'pending' } } });
    await frameDone();
    assert.equal(detail(), 'Pending save_file');
    await observer.receive({ ...frame, sequence: 3, live: { ...live, toolProgress: { stage: 'running' } } });
    await frameDone();
    assert.equal(document.querySelector('.msg.assistant .stream-status'), null, 'a running tool carries its own spinner');
  } finally { observer.dispose(); }
});

test('switching to a chat shows the loading placeholder only when its history takes longer than 150 ms', async () => {
  const chat = setup();
  renderChatFromHistory(chat);
  const area = document.getElementById('chatArea')!;
  const pending = () => area.querySelector('.chat-history-pending');
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  const cancelFast = scheduleChatHistoryPendingPaint(() => true);
  await wait(100);
  cancelFast();
  await wait(100);
  assert.equal(pending(), null, 'a fast read paints the chat without flashing the placeholder');
  assert.match(area.textContent ?? '', /Build it/);

  let current = false;
  const cancelStale = scheduleChatHistoryPendingPaint(() => current);
  await wait(200);
  assert.equal(pending(), null, 'a switch that was superseded paints nothing');
  cancelStale();

  current = true;
  const cancelSlow = scheduleChatHistoryPendingPaint(() => current);
  await wait(200);
  assert.ok(pending(), 'a slow read shows the placeholder');
  cancelSlow();
});

test('a running tool shows its saved round once and a clock, not a second live "Thinking" copy', async () => {
  const chat = setup(); chat.chatCommandVersion = 1;
  globalThis.fetch = async () => Response.json({ runs: [] });
  const prose = 'tsc passes. Next I will run the UI suites:';
  chat.history.push({ role: 'assistant', content: prose, thinking: ['Run the suites next.'], tool_calls: [
    { id: 'run-1', type: 'function', function: { name: 'execute_command', arguments: '{"command":"npm test"}' } },
  ] } as any);
  renderChatFromHistory(chat);
  const observer = createSharedChatObserver(active => { if (active) renderChatFromHistory(chat); });
  const copies = () => Array.from(document.querySelectorAll('.msg.assistant .msg-bubble'))
    .filter(bubble => bubble.textContent?.includes('Next I will run')).length;
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'minnow-server', sequence: 1, epoch: 'working', running: true,
    live: { lastDelta: prose, lastThinking: 'Run the suites next.', toolCallCount: 1, phase: 'thinking' } };
  try {
    await observer.receive(frame);
    await new Promise(resolve => window.requestAnimationFrame(resolve));
    assert.equal(copies(), 2, 'a stale live frame repaints the saved round (what the server used to send)');

    const startedAt = Date.now() - 65_000;
    await observer.receive({ ...frame, sequence: 2, live: { lastDelta: '', lastThinking: '', toolCallCount: 1, phase: 'tools',
      currentTool: 'execute_command', toolProgress: { stage: 'running', toolCallId: 'run-1', startedAt } } });
    assert.equal(copies(), 1);
    assert.equal(document.querySelector('.thoughts-panel-wrap--live'), null, 'no live Thinking stage under the tool row');
    assert.equal(document.querySelectorAll('.msg.assistant .stream-status:not(.hidden)').length, 0);
    const tool = document.querySelector<HTMLElement>('[data-tool-call-id="run-1"]')!;
    assert.ok(tool.querySelector('.tool-call-summary--running'));
    assert.equal(tool.querySelector('.tool-call-elapsed')?.textContent, '1m 5s');

    await observer.receive({ ...frame, sequence: 3, live: null, history: { start: 2, length: 3,
      messages: [{ role: 'tool', tool_call_id: 'run-1', content: 'ok' }] } });
    tickRunningToolClocks();
    assert.equal(tool.querySelector('.tool-call-elapsed'), null, 'the result replaces the clock');
  } finally { observer.dispose(); resetRunningToolClocks(); }
});

test('phone paints live reasoning/prose, reconnects without duplicates, then displays the PC final result', async () => {
  const chat = setup();
  const observer = createSharedChatObserver(active => { if (active) renderChatFromHistory(chat); });
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'pc', sequence: 1, epoch: 'turn', running: true,
    fields: { name: 'Shared chat' }, live: { lastDelta: 'Hello', lastThinking: 'Thinking', toolCallCount: 0 } };
  try {
    await observer.receive(frame);
    await observer.receive({ chatId: CHAT, hostId: 'pc', sequence: 2, epoch: 'turn', running: true,
      liveAppend: { textOffset: 5, thinkingOffset: 8, text: ' world', thinking: ' more' } });
    await new Promise(resolve => window.requestAnimationFrame(resolve));
    assert.match(document.getElementById('chatArea')!.textContent!, /Hello world/);
    assert.equal(chat.history.length, 1, 'streamed tokens are a view, not a second persisted message');
    assert.equal(streamingChatIds.has(CHAT), false);
    assert.equal(isChatRunningRemotely(CHAT), true);
    observer.reconnect();
    await observer.receive({ ...frame, sequence: 2, live: { lastDelta: 'Hello world', lastThinking: 'Thinking more', toolCallCount: 0 } });
    assert.equal(document.querySelectorAll('.msg.assistant').length, 1);
    await observer.receive({ chatId: CHAT, hostId: 'pc', sequence: 3, epoch: 'turn', running: false, live: null,
      fields: { turnError: false, currentGenerationId: null },
      history: { start: 1, length: 2, messages: [{ role: 'assistant', content: 'Hello world' }] } });
    assert.equal(chat.history.length, 2);
    assert.equal(document.querySelectorAll('.msg.assistant').length, 1);
    assert.equal(isChatRunningRemotely(CHAT), false);
    assert.equal(getSessionDirtyTrackingForTests().dirtyChatIds.includes(CHAT), false);
    await observer.receive(frame);
    assert.equal(chat.history.length, 2, 'late frames cannot put a completed reply back into streaming');
  } finally { observer.dispose(); }
});

test('legacy presence refreshes cannot settle a managed turn or clear its live output', async () => {
  const chat = setup(); chat.chatCommandVersion = 1;
  chat.history.push({ role: 'assistant', content: null, tool_calls: [
    { id: 'map', type: 'function', function: { name: 'code_map', arguments: '{}' } },
  ] });
  globalThis.fetch = async () => Response.json({ runs: [] });
  const observer = createSharedChatObserver(active => { if (active) renderChatFromHistory(chat); });
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'minnow-server', sequence: 1, epoch: 'managed-turn', running: true,
    fields: { agentExecution: { executionId: 'managed-turn', status: 'running' } },
    live: { lastDelta: 'Reviewing the chat', lastThinking: '', toolCallCount: 0 } };
  try {
    await observer.receive(frame);
    setRemoteChatTurns(['legacy-chat']);
    setRemoteChatTurns([]);
    assert.equal(isChatRunningRemotely(CHAT), true, 'legacy lease lists do not include server-owned executions');
    renderChatFromHistory(chat);
    assert.equal(document.querySelector('.chat-work')?.getAttribute('data-outcome'), 'live');
    await observer.receive({ ...frame, sequence: 2, live: { ...frame.live!, lastDelta: 'The review is still running' } });
    await new Promise(resolve => window.requestAnimationFrame(resolve));
    assert.match(document.getElementById('chatArea')!.textContent!, /review is still running/);
    await observer.receive({ ...frame, sequence: 3, running: false, live: null,
      fields: { agentExecution: { executionId: 'managed-turn', status: 'completed' } },
      history: { start: 2, length: 4, messages: [
        { role: 'tool', tool_call_id: 'map', content: 'Mapped the chat files' },
        { role: 'assistant', content: 'Review finished' },
      ] } });
    assert.equal(isChatRunningRemotely(CHAT), false);
    assert.equal(document.querySelector('.chat-work')?.getAttribute('data-outcome'), 'done');
  } finally { observer.dispose(); }
});

test('a mixed ownership refresh cannot keep a completed managed chat working', async () => {
  const chat = setup(); chat.chatCommandVersion = 1;
  const storage = globalThis.localStorage;
  globalThis.localStorage = window.localStorage;
  setChatView('full'); // Compact has no Working line above the composer.
  setStorageModeForTests('server');
  document.body.insertAdjacentHTML('beforeend', '<div id="composerRunStatus" hidden><span class="composer-run-status__time"></span><span class="composer-run-status__count"></span></div>');
  globalThis.fetch = async input => String(input) === '/api/chat-turns'
    ? Response.json({ turns: [
      { chatId: CHAT, ownerId: 'minnow-server', hostId: 'minnow-server', executionId: 'managed-turn' },
      { chatId: 'legacy-chat', ownerId: 'other-owner', hostId: 'other-window' },
    ] }) : Response.json({ runs: [] });
  const observer = createSharedChatObserver(active => { if (active) renderChatFromHistory(chat); });
  const frame: SharedChatFrame = { chatId: CHAT, hostId: 'minnow-server', sequence: 1, epoch: 'managed-turn', running: true,
    fields: { agentExecution: { executionId: 'managed-turn', status: 'running' } },
    live: { lastDelta: 'Reviewing the project', lastThinking: '', toolCallCount: 0 } };
  try {
    await observer.receive(frame);
    await refreshRemoteChatTurns();
    assert.equal(isChatRunningRemotely(CHAT), true, 'a legacy refresh preserves managed live activity');
    assert.equal(isChatRunningRemotely('legacy-chat'), true);
    assert.equal(document.getElementById('sendBtn')!.dataset.mode, 'stop');
    assert.equal((document.getElementById('composerRunStatus') as HTMLElement).hidden, false);
    await observer.receive({ ...frame, sequence: 2, running: false, live: null,
      fields: { agentExecution: { executionId: 'managed-turn', status: 'completed' } },
      history: { start: 1, length: 2, messages: [{ role: 'assistant', content: 'Review finished' }] } });
    assert.equal(isChatRunningRemotely(CHAT), false);
    assert.equal(isChatRunningRemotely('legacy-chat'), true, 'unrelated legacy work stays active');
    assert.equal(document.getElementById('sendBtn')!.dataset.mode, 'send');
    assert.equal(document.getElementById('sendBtn')!.getAttribute('aria-busy'), 'false');
    assert.equal((document.getElementById('composerRunStatus') as HTMLElement).hidden, true);
    assert.equal(document.querySelector('.chat-work--live'), null);
    assert.match(document.getElementById('chatArea')!.textContent!, /Review finished/);
    setRemoteChatPresence([
      { chatId: CHAT, ownerId: 'minnow-server', hostId: 'minnow-server' },
      { chatId: 'legacy-chat', ownerId: 'other-owner', hostId: 'other-window' },
    ]);
    assert.equal(isChatRunningRemotely(CHAT), false, 'a delayed legacy presence from an older server cannot revive managed work');
    assert.equal(isChatRunningRemotely('legacy-chat'), true);
  } finally { observer.dispose(); setChatView('compact'); globalThis.localStorage = storage; }
});

test('PC relay admits a phone first send once, leaves queueing to the server, and Stop aborts that same start', async () => {
  const chat = setup();
  chat.history = [];
  let calls = 0;
  let runningSignal: AbortSignal | undefined;
  const handler = createHostChatCommandHandler(async () => {}, {
    persist: async () => true,
    send: async (_chat, text, options) => {
      calls++;
      assert.equal(text, 'Phone message');
      assert.equal(options.clearComposerOnSend, false);
      runningSignal = options.signal;
      setStreaming(true, CHAT);
      await options.onUserMessageAccepted?.();
      await new Promise<void>(resolve => options.signal!.addEventListener('abort', () => { setStreaming(false, CHAT); resolve(); }, { once: true }));
    },
  });
  const command: RemoteChatCommand = { id: 'first', deliveryId: 'phone:first', chatId: CHAT, action: 'send', text: 'Phone message' };
  await Promise.all([handler(command), handler(command)]);
  assert.equal(calls, 1);
  await assert.rejects(handler({ id: 'second', chatId: CHAT, action: 'send', text: 'Follow-up' }), /Wait for the first reply/);
  await assert.rejects(handler({ id: 'third', chatId: CHAT, action: 'push', itemId: 'queued' }), /no live queue/);
  assert.equal(chat.pendingMessageQueue, undefined);
  await handler({ id: 'stop', chatId: CHAT, action: 'stop' });
  assert.equal(runningSignal!.aborted, true);
  assert.equal(calls, 1);
  const reloaded = normalizeChatRow(JSON.parse(JSON.stringify(chat))) as Chat;
  assert.ok(reloaded.remoteCommandReceipts?.includes(command.deliveryId!));
  setSessionStateForTests({ version: 6, activeId: CHAT, sidebarCollapsed: false, chats: [reloaded] });
  const reloadedHandler = createHostChatCommandHandler(async () => {}, { persist: async () => true,
    send: async () => { throw new Error('must not resend a persisted receipt'); } });
  await reloadedHandler(command);
});

test('an already-open stale phone transcript hydrates its missing prefix before applying the live turn', async () => {
  const chat = setup();
  const observer = createSharedChatObserver(() => {});
  globalThis.fetch = async input => {
    assert.match(String(input), /sessions\/history\//);
    return Response.json({ chatId: CHAT, history: [
      { role: 'user', content: 'Build it' }, { role: 'assistant', content: 'Previous completed reply' },
    ] });
  };
  try {
    await observer.receive({ chatId: CHAT, hostId: 'pc', sequence: 1, epoch: 'next', running: true,
      history: { start: 2, length: 3, messages: [{ role: 'user', content: 'Continue from phone' }] },
      live: { lastDelta: 'Working now', lastThinking: '', toolCallCount: 0 } });
    assert.equal(chat.history.length, 3);
    assert.equal(chat.history[1].content, 'Previous completed reply');
    assert.equal(chat.history[2].content, 'Continue from phone');
  } finally { observer.dispose(); }
});

test('phone chat settings use PC commands instead of racing its transcript persistence', async () => {
  const chat = setup();
  chat.history = [];
  const original = { name: chat.name, modelId: chat.modelId, modeId: chat.modeId };
  setPairedDevice(true);
  const commands: RemoteChatCommand[] = [];
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), '/api/chat-sync/commands');
    const command = JSON.parse(String(init?.body));
    commands.push(command);
    return Response.json({ id: `phone:${command.id}`, ok: true, pending: false }, { status: 202 });
  };
  renameChatTitle(CHAT, 'Phone title');
  setChatPinned(chat, true);
  assert.equal(chat.pinnedAt, undefined, 'the pending pin is not stored before acknowledgement');
  setChatArchived(chat, true);
  onActiveChatModelChange('another-model');
  assert.equal(setChatMode('build', chat).ok, true);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(commands.length, 5);
  assert.ok(commands.every(command => command.action === 'configure'));
  assert.equal(chat.name, original.name);
  assert.equal(chat.modelId, original.modelId);
  assert.equal(chat.modeId, original.modeId);
  assert.ok(chat.pinnedAt! > 0, 'pin placement is reflected after the PC acknowledges it');
  assert.ok(chat.archivedAt! > 0, 'archive placement is reflected after the PC acknowledges it');
  assert.deepEqual(getSessionDirtyTrackingForTests().dirtyChatIds, [], 'the observer does not save the PC transcript');
});

test('a new phone chat the computer has not saved keeps its model locally instead of relaying "Chat not found" (MIN-1302)', async () => {
  const chat = setup();
  chat.history = [];
  setPairedDevice(true);
  setStorageModeForTests('server');
  const relayed: string[] = [];
  globalThis.fetch = async (input) => {
    if (String(input).includes('/api/chat-sync/')) relayed.push(String(input));
    return Response.json({ ok: true, revision: 1 });
  };
  assert.equal(shouldRelayChat(CHAT), false, 'an unsaved draft does not exist on the computer');
  onActiveChatModelChange('another-model');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(relayed, []);
  assert.equal(chat.modelId, 'another-model', 'the draft keeps the chosen model for its first send');

  setChatRevisionForTests(CHAT, 3);
  assert.equal(shouldRelayChat(CHAT), true, 'once the computer knows the chat, the phone relays its settings again');
});

test('host archive commands publish metadata and leave the active transcript intact', async () => {
  const chat = setup();
  const history = structuredClone(chat.history);
  const frames: any[] = [];
  const publisher = createSharedChatPublisher(async frame => { frames.push(frame); });
  const handler = createHostChatCommandHandler(async (chatId, running) => {
    await publisher.update(chatId, undefined, running);
  }, { persist: async () => true });
  try {
    await handler({ id: 'archive', chatId: CHAT, action: 'configure', patch: { archived: true } });
    assert.ok(chat.archivedAt! > 0);
    assert.equal(frames.at(-1).fields.archivedAt, chat.archivedAt);
    assert.deepEqual(chat.history, history);
    await handler({ id: 'restore', chatId: CHAT, action: 'configure', patch: { archived: false } });
    assert.equal(chat.archivedAt, undefined);
    assert.equal(frames.at(-1).fields.archivedAt, null);
    assert.deepEqual(chat.history, history);
  } finally { publisher.dispose(); }
});

test('phone send and Stop use the server command API and keep drafts outside the PC chat', async () => {
  const chat = setup();
  chat.workspacePath = 'C:/ws/phone';
  chat.history = [];
  chat.composerDraft = 'Unsent PC draft';
  setPairedDevice(true);
  setStorageModeForTests('server');
  persistComposerDraftOnChat(chat, 'Phone draft');
  assert.equal(chat.composerDraft, 'Unsent PC draft');
  applyComposerDraftForChat(chat);
  const input = document.getElementById('msgInput') as HTMLTextAreaElement;
  assert.equal(input.value, 'Phone draft');
  const commands: Array<{ action: string; text?: string }> = [];
  globalThis.fetch = async (url, init) => {
    assert.doesNotMatch(String(url), /\/api\/(generations|tools|chat-sync)/, 'phone must not call generations, tools or the PC relay');
    if (String(url) !== `/api/chats/${CHAT}/commands`) return Response.json({ ok: true, revision: 1 });
    const body = JSON.parse(String(init?.body));
    commands.push(body);
    return Response.json({ receipt: { chatId: CHAT, commandId: `accepted-${commands.length}`, revision: commands.length, state: 'accepted' } });
  };
  await sendMessageWithTools({ inputEl: input });
  assert.equal(input.value, '');
  assert.equal(chat.composerDraft, 'Unsent PC draft');
  assert.equal(chat.history.length, 0);
  stopGeneration(CHAT);
  // Stop goes out after a dynamic import; wait for it rather than a fixed 10 ms (slow CI runners).
  for (let waited = 0; commands.length < 2 && waited < 2000; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(commands.map(command => command.action), ['send', 'stop']);
  assert.equal(commands[0].text, 'Phone draft');
});

test('a prose burst reduces every offset but paints once and leaves the draft and placeholder alone', async () => {
  const chat = setup();
  const observer = createSharedChatObserver(() => {});
  const frame = { chatId: CHAT, hostId: 'pc', epoch: 'turn', running: true };
  try {
    await observer.receive({ ...frame, sequence: 1, live: { lastDelta: 'Start', lastThinking: '', toolCallCount: 0 } });
    const input = document.querySelector('textarea')!;
    input.value = 'my draft';
    input.setSelectionRange(1, 3);
    const writes: MutationRecord[] = [];
    const changes = new window.MutationObserver(records => writes.push(...records));
    changes.observe(input, { attributes: true, attributeFilter: ['placeholder'] });
    for (let i = 0; i < 100; i++) await observer.receive({ ...frame, sequence: i + 2,
      liveAppend: { textOffset: 5 + i, thinkingOffset: 0, text: 'x', thinking: '' } });
    const expected = 'Start' + 'x'.repeat(100);
    assert.equal(readChatStreamText(chat.id)?.lastDelta, expected);
    assert.ok(!document.querySelector('.msg-bubble')!.textContent!.includes(expected));
    await new Promise(resolve => window.requestAnimationFrame(resolve));
    assert.ok(document.querySelector('.msg-bubble')!.textContent!.includes(expected));
    assert.deepEqual([input.value, input.selectionStart, input.selectionEnd, writes.length], ['my draft', 1, 3, 0]);
    changes.disconnect();
    await assert.rejects(observer.receive({ ...frame, epoch: 'other', sequence: 102,
      liveAppend: { textOffset: expected.length, thinkingOffset: 0, text: 'wrong', thinking: '' } }), /fresh snapshot/);
  } finally { observer.dispose(); }
});

test('settling before the scheduled paint cannot resurrect a row or overwrite canonical output', async () => {
  const chat = setup();
  const observer = createSharedChatObserver(active => { if (active) renderChatFromHistory(chat); });
  const frame = { chatId: CHAT, hostId: 'minnow-server', epoch: 'turn', running: true };
  try {
    for (const sequence of [1, 2]) await observer.receive({ ...frame, sequence,
      live: { lastDelta: 'provisional ' + sequence, lastThinking: '', toolCallCount: 0 } });
    await observer.receive({ ...frame, sequence: 3, running: false, live: null,
      history: { start: 1, length: 2, messages: [{ role: 'assistant', content: 'Canonical result' }] } });
    await new Promise(resolve => window.requestAnimationFrame(resolve));
    assert.equal(document.querySelectorAll('.msg.assistant').length, 1);
    assert.match(document.querySelector('.msg.assistant')!.textContent!, /Canonical result/);
    assert.equal(readChatStreamText(CHAT), null);
  } finally { observer.dispose(); }
});

test('a new execution without live text clears the prior execution and its queued paint', async () => {
  setup();
  const observer = createSharedChatObserver(() => {});
  const base = { chatId: CHAT, hostId: 'minnow-server', running: true };
  try {
    for (const sequence of [1, 2]) await observer.receive({ ...base, sequence, epoch: 'old',
      live: { lastDelta: 'old reply ' + sequence, lastThinking: '', toolCallCount: 0 } });
    await observer.receive({ ...base, sequence: 3, epoch: 'new' });
    await new Promise(resolve => window.requestAnimationFrame(resolve));
    assert.equal(readChatStreamText(CHAT), null);
    assert.doesNotMatch(document.getElementById('chatArea')!.textContent!, /old reply/);
  } finally { observer.dispose(); }
});

test('the active wheel repaints on context-only frames and settles on the final request', async () => {
  const chat = setup();
  chat.providerId = 'llama-cpp-local';
  chat.history.push({ role: 'assistant', content: 'old', usage: { prompt_tokens: 69000, completion_tokens: 390 } });
  document.body.insertAdjacentHTML('beforeend', '<button id="contextUsageRing"><svg class="context-usage-ring__svg"><circle class="context-usage-ring__track"/><circle class="context-usage-ring__fill"/></svg></button>');
  const { initContextUsageRing, refreshContextUsageRing, resetContextUsageRingForTests } = await import('../../src/ui/context-usage-ring.ts');
  const ring = document.getElementById('contextUsageRing')!;
  const observer = createSharedChatObserver(() => refreshContextUsageRing());
  const usage = { used: 70_000, limit: 94_208, compressAtTokens: 76_000, isEstimate: true };
  const live = { lastDelta: '', lastThinking: '', toolCallCount: 0 };
  const frame = { chatId: CHAT, hostId: 'minnow-server', epoch: 'exec', running: true };
  const check = async (pattern: RegExp) => {
    const deadline = Date.now() + 2500;
    while (!pattern.test(ring.getAttribute('aria-label') ?? '') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.match(ring.getAttribute('aria-label') ?? '', pattern);
  };
  try {
    resetContextUsageRingForTests();
    initContextUsageRing();
    await observer.receive({ ...frame, sequence: 1, fields: {
      agentExecution: { executionId: 'exec', status: 'running', contextUsage: usage },
    }, live });
    await check(/~70,000 of 94,208/);
    await observer.receive({ ...frame, sequence: 2, live: {
      ...live, contextUsage: { ...usage, used: 1100, isEstimate: false },
    } });
    await check(/1% used, 1,100 of 94,208/);
    await observer.receive({ ...frame, sequence: 3, live: {
      ...live, contextUsage: { ...usage, used: 80_000, isEstimate: false },
    } });
    await check(/85% used, 80,000 of 94,208/);
    assert.equal(ring.classList.contains('context-usage-ring--warn'), true);
    await observer.receive({ ...frame, sequence: 4, running: false, live: null, fields: {
      agentExecution: { executionId: 'exec', status: 'completed', contextUsage: { ...usage, used: 40_200, isEstimate: false } },
    } });
    await check(/43% used, 40,200 of 94,208/);
    assert.equal(ring.classList.contains('context-usage-ring--warn'), false);
  } finally {
    observer.dispose();
    resetContextUsageRingForTests();
  }
});

test('the finished reply is painted before its live row leaves, so a reader can be held in place', async () => {
  const chat = setup(); chat.chatCommandVersion = 1;
  globalThis.fetch = async () => Response.json({ runs: [] });
  renderChatFromHistory(chat);
  let liveRowDuringPaint: boolean | undefined;
  const observer = createSharedChatObserver(active => {
    liveRowDuringPaint = Boolean(document.querySelector('.msg.assistant[data-stream-phase]'));
    if (active) renderChatFromHistory(chat);
  });
  const frame = { chatId: CHAT, hostId: 'minnow-server', epoch: 'turn' };
  const live = { lastDelta: 'All done.', lastThinking: '', toolCallCount: 0 };
  try {
    await observer.receive({ ...frame, sequence: 1, running: true, live });
    assert.ok(document.querySelector('.msg.assistant[data-stream-phase]'));
    await observer.receive({ ...frame, sequence: 2, running: false, live: null,
      history: { start: 1, length: 2, messages: [{ role: 'assistant', content: 'All done.' } as any] } });
    assert.equal(liveRowDuringPaint, true);
    assert.equal(document.querySelectorAll('.msg.assistant').length, 1);
    assert.equal(document.querySelector('.msg.assistant')?.getAttribute('data-history-index'), '1');
  } finally { observer.dispose(); }
});
