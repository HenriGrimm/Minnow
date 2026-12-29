import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import DOMPurify from 'dompurify';
import Database from 'better-sqlite3';
import { initSessionsSchema } from '../../server/config/sessions-schema.js';
import { createChatRepository } from '../../server/chats/repository.js';
import { createChatPresentation } from '../../server/chats/presentation.js';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';
import { applySharedChatFrame, createEmptyChatObject, setSessionStateForTests } from '../../src/state/sessions.ts';
import { renderChatFromHistory, cancelChatHistoryBackfill, appendStreamingAssistantRow, syncPendingTranscriptMessages } from '../../src/ui/messages.ts';
import { setStreaming } from '../../src/app-state.ts';
import { attachToolStartIndicator } from '../../src/ui/stream-status.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { installChatWorkView, disposeChatWorkView } from '../../src/ui/chat-work.ts';
import { setChatView } from '../../src/appearance/chat-view.ts';
import { collectTranscriptTurns } from '../../src/chat/transcript-turns.ts';
import { getPerFileChangeSummary } from '../../src/usage/code-change-ledger.ts';
import { ThoughtBubbleController } from '../../src/ui/thought-bubbles.ts';
import { setLocalServerAvailableForTests } from '../../src/tools/config.ts';
import { notifyManagedChatMetadata } from '../../src/chat/managed-chat-view.ts';

let win, mount, chat;
const originalFetch = globalThis.fetch;
const originalClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard');
const tool = (id, path) => [
  { role: 'assistant', content: 'I’ll update the file.', thinking: ['Checking the existing implementation.'],
    tool_calls: [{ id, type: 'function', function: { name: 'replace_text_in_file', arguments: JSON.stringify({ path, old_text: 'old', new_text: 'new' }) } }] },
  { role: 'tool', tool_call_id: id, content: 'Updated file',
    codeChange: { path, additions: 2, deletions: 1, diffLines: [{ type: 'remove', text: 'old' }, { type: 'add', text: 'new' }] } },
];

beforeEach(() => {
  win = new Window();
  installHappyDomGlobals(win);
  DOMPurify.sanitize = DOMPurify(win).sanitize;
  setStorageModeForTests('localStorage');
  globalThis.fetch = async () => new Response('[]', { headers: { 'Content-Type': 'application/json' } });
  mount = document.createElement('div');
  mount.id = 'chatArea';
  document.body.append(mount);
  chat = createEmptyChatObject('');
  chat.history = [{ role: 'user', content: 'Update the chat.' }, ...tool('a', 'src/chat.ts'),
    { role: 'assistant', content: 'Updated the chat. Tests pass.', thinking: ['Verify the change.'] }];
  chat.runs = [{ runId: 'r1', branchId: 'b1', forkHistoryIndex: 0, status: 'completed', createdAt: 1000, endedAt: 182000 }];
  setSessionStateForTests({ version: 2, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
});

afterEach(() => {
  setLocalServerAvailableForTests(false);
  setChatView('compact');
  disposeChatWorkView(mount);
  cancelChatHistoryBackfill();
  setSessionStateForTests(null);
  setStreaming(false, chat.id);
  setStorageModeForTests(null);
  globalThis.fetch = originalFetch;
  if (originalClipboard) Object.defineProperty(globalThis.navigator, 'clipboard', originalClipboard);
  else delete globalThis.navigator.clipboard;
  win.close();
});

test('sending another message does not reopen the finished turn before its user row arrives', () => {
  chat.history[0].commandId = 'old-command';
  chat.history[0].workStatus = 'completed';
  renderChatFromHistory(chat);
  chat.agentPendingCommand = { commandId: 'new-command' };
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-work').getAttribute('aria-expanded'), 'false');
  assert.ok(mount.querySelector('.tool-call-msg').classList.contains('chat-work-hidden'));
  assert.ok(mount.querySelector('.chat-turn-final'));
  chat.history.push({ role: 'user', content: 'Next request', commandId: 'new-command' });
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-work').getAttribute('aria-expanded'), 'false');
});

test('the edited files and reply actions stay put while a sent message waits for its run', () => {
  renderChatFromHistory(chat);
  const card = mount.querySelector('.chat-turn-changes');
  const foot = mount.querySelector('.chat-reply-foot');
  const sending = document.createElement('div');
  sending.className = 'msg user msg--sending';
  sending.setAttribute('aria-busy', 'true');
  mount.append(sending);
  setStreaming(true, chat.id);
  installChatWorkView(mount, chat, () => true);
  assert.ok(card.isConnected && foot.isConnected);
  assert.equal(mount.querySelector('.chat-turn-changes'), card);
});

test('background changes repaint only the turns they touch', async () => {
  chat.history.push({ role: 'user', content: 'And the docs.' }, ...tool('b', 'docs/chat.md'), { role: 'assistant', content: 'Docs updated.' });
  renderChatFromHistory(chat);
  const settle = () => new Promise(resolve => setTimeout(resolve, 80));
  const first = mount.querySelector('.tool-call-msg');
  let looks = 0;
  const query = first.querySelectorAll.bind(first);
  first.querySelectorAll = selector => { looks++; return query(selector); };
  // A busy machine can still owe repaints from the first render, so wait until they stop.
  for (let quiet = 0, seen = looks, tries = 0; quiet < 3; tries++) {
    assert.ok(tries < 60, 'the first render settles');
    await settle();
    quiet = looks === seen ? quiet + 1 : 0;
    seen = looks;
  }
  looks = 0;
  mount.querySelectorAll('.tool-call-msg')[1].dataset.status = 'changed';
  await settle();
  assert.equal(looks, 0, 'a change in the last turn leaves the finished one above alone');
  first.classList.remove('chat-work-hidden');
  await settle();
  assert.ok(looks > 0 && first.classList.contains('chat-work-hidden'), 'a change in a finished turn still repaints it');
});

for (const view of ['compact', 'full']) {
  test(`${view} hides edit summaries and plan actions only in the workspace Lead`, () => {
    setChatView(view);
    chat.history.splice(1, 2, ...tool('a', 'documentation/plans/chat.md'));
    renderChatFromHistory(chat);
    const final = mount.querySelector('.chat-turn-final');
    const work = mount.querySelector('.chat-work');
    assert.ok(mount.querySelector('.chat-turn-changes__plan-actions'));

    chat.lead = { version: 1, projectId: 'project' };
    installChatWorkView(mount, chat, () => false);
    assert.ok(final.isConnected);
    assert.equal(mount.querySelectorAll('.chat-turn-changes, .chat-turn-changes__plan-actions').length, 0);
    assert.doesNotMatch(work.textContent, /Edited/);
    assert.doesNotMatch(work.getAttribute('aria-label'), /Edited/);
    assert.ok(final.nextElementSibling.matches('.chat-reply-foot'));

    chat.lead = null;
    chat.startedByLead = 'lead';
    installChatWorkView(mount, chat, () => false);
    assert.ok(mount.querySelector('.chat-turn-changes .chat-turn-changes__plan-actions'));
    assert.match(work.textContent, /Edited 1 file/);
  });

  test(`${view} keeps the next pending message after the completed turn's edited files`, () => {
    setChatView(view);
    chat.chatCommandVersion = 1;
    chat.history[0].commandId = 'old-command';
    chat.history[0].workStatus = 'completed';
    renderChatFromHistory(chat);
    const final = mount.querySelector('.chat-turn-final');
    const card = mount.querySelector('.chat-turn-changes');
    chat.pendingMessageQueue = [{ id: 'new-command', text: 'Next request', createdAt: 1, provenance: { actor: 'human' } }];
    chat.agentPendingCommand = { commandId: 'new-command', state: 'accepted' };
    const assertOrder = (user) => {
      const children = [...mount.children];
      const changes = mount.querySelector('.chat-turn-changes');
      const status = mount.querySelector('.msg--sending-status');
      assert.ok(changes, 'the completed edited-files card remains mounted');
      assert.ok(user, 'the new user message is visible');
      assert.ok(status, 'Sending remains visible before the new response');
      assert.ok(children.indexOf(changes) < children.indexOf(user), 'edited files precede the next input');
      assert.ok(children.indexOf(user) < children.indexOf(status), 'input precedes Sending');
      assert.ok(!status.classList.contains('chat-work-hidden'), 'Sending is not collapsed into previous work');
      assert.ok(!status.classList.contains('chat-step'), 'Sending is not a previous work step');
    };
    syncPendingTranscriptMessages(chat, mount);
    assertOrder(mount.querySelector('.msg--sending'));
    installChatWorkView(mount, chat, () => false);
    assertOrder(mount.querySelector('.msg--sending'));
    assert.equal(mount.querySelector('.chat-turn-final'), final);
    assert.equal(mount.querySelector('.chat-turn-changes'), card);
    renderChatFromHistory(chat);
    assertOrder(mount.querySelector('.msg--sending'));
    chat.history.push({ role: 'user', content: 'Next request', commandId: 'new-command' });
    chat.agentPendingCommand = undefined;
    chat.agentExecution = { commandId: 'new-command', executionId: 'new-execution', status: 'running' };
    renderChatFromHistory(chat);
    assert.equal(mount.querySelector('.msg--sending'), null, 'canonical input replaces the echo');
    assertOrder(mount.querySelector('.msg.user[data-history-index="4"]'));
  });
}

test('compact history keeps the final answer visible and groups tools and thoughts without replacing nodes', () => {
  renderChatFromHistory(chat);
  const work = mount.querySelector('.chat-work');
  const toolRow = mount.querySelector('.tool-call-msg');
  const final = mount.querySelector('.chat-turn-final');
  assert.match(work.textContent, /Worked for 3m 1s/);
  assert.equal(work.dataset.outcome, 'done');
  assert.ok(work.querySelector('.chat-work__status .icon-svg'), 'settled turns lead with a check');
  assert.equal(work.getAttribute('aria-expanded'), 'false');
  assert.ok(toolRow.classList.contains('chat-work-hidden'));
  assert.ok(!final.classList.contains('chat-work-hidden'));
  assert.ok(final.querySelector('.thoughts-panel-wrap').classList.contains('chat-work-hidden'));
  assert.match(mount.querySelector('.chat-turn-changes').textContent, /Editedchat\.ts/);
  work.click();
  assert.equal(work.getAttribute('aria-expanded'), 'true');
  assert.equal(mount.querySelector('.tool-call-msg'), toolRow);
  assert.ok(!toolRow.classList.contains('chat-work-hidden'));
  work.click();
  assert.ok(toolRow.classList.contains('chat-work-hidden'));
});

test('managed work reflects canonical outcomes even when final prose exists and a stale stream flag remains', () => {
  chat.runs = [];
  chat.chatCommandVersion = 1;
  chat.history[0].commandId = 'review-command';
  for (const [status, outcome, label] of [
    ['recovery_required', 'recovery', 'Needs recovery'], ['failed', 'failed', 'Failed'],
    ['stopped', 'stopped', 'Stopped'], ['waiting_for_input', 'live', 'Waiting for your answer'],
    ['waiting_for_approval', 'live', 'Needs approval'], ['waiting_for_host', 'live', 'Waiting for host'],
    ['waiting_for_agents', 'live', 'Waiting for agents'], ['running', 'live', 'Working…'],
    ['completed', 'done', 'Worked'],
  ]) {
    chat.agentExecution = { executionId: 'review-execution', commandId: 'review-command', status };
    setStreaming(status === 'recovery_required', chat.id);
    renderChatFromHistory(chat);
    const work = mount.querySelector('.chat-work');
    assert.equal(work.dataset.outcome, outcome, status);
    assert.equal(work.querySelector('.chat-work__label').textContent, label, status);
    assert.equal(Boolean(work.querySelector('.chat-work__status .icon-svg')), outcome !== 'live', status);
    assert.equal(Boolean(work.querySelector('.chat-work__status .fi-rr-check')), outcome === 'done', status);
    assert.equal(Boolean(work.querySelector('.chat-work__status .fi-rr-cross-circle')), outcome === 'failed' || outcome === 'recovery', status);
  }
});

test('canonical metadata changes refresh the status glyph without replacing transcript nodes', async () => {
  chat.runs = [];
  chat.chatCommandVersion = 1;
  chat.history[0].commandId = 'review-command';
  chat.agentExecution = { executionId: 'review-execution', commandId: 'review-command', status: 'completed' };
  renderChatFromHistory(chat);
  const work = mount.querySelector('.chat-work'), reply = mount.querySelector('.chat-turn-final');
  chat.agentExecution.status = 'recovery_required';
  notifyManagedChatMetadata(chat.id);
  await new Promise(resolve => win.requestAnimationFrame(resolve));
  assert.equal(work.dataset.outcome, 'recovery');
  assert.equal(work.querySelector('.chat-work__label').textContent, 'Needs recovery');
  assert.equal(mount.querySelector('.chat-turn-final'), reply);
});

test('delegated work stays open through partial completions, delivery, and the final parent response', async () => {
  chat.runs = [];
  chat.chatCommandVersion = 1;
  chat.history[0].commandId = 'review-command';
  chat.agentExecution = { executionId: 'review-execution', commandId: 'review-command', status: 'completed' };
  chat.agentTaskAttention = { status: 'waiting_for_agents', pendingCount: 3 };
  renderChatFromHistory(chat);
  const work = mount.querySelector('.chat-work');
  const cards = ['running', 'running', 'queued'].map(status => {
    const card = document.createElement('article');
    card.className = 'sub-agent-card sub-agent-card--persistent';
    card.dataset.status = status;
    mount.append(card);
    return card;
  });
  const refresh = async () => {
    notifyManagedChatMetadata(chat.id);
    await new Promise(resolve => win.requestAnimationFrame(resolve));
  };
  const assertWaiting = () => {
    assert.equal(work.dataset.outcome, 'live');
    assert.equal(work.querySelector('.chat-work__label').textContent, 'Waiting for agents');
    // The turn's messages stay in view; only its stretches of steps are folded.
    assert.equal(work.getAttribute('aria-expanded'), 'false');
    assert.equal(work.querySelector('.chat-work__status').childElementCount, 0);
    assert.equal(mount.querySelector('.chat-turn-changes'), null);
    assert.equal(mount.querySelector('.chat-reply-foot'), null);
    assert.equal(mount.querySelector('.chat-turn-final'), null);
    assert.ok(!mount.querySelector('.tool-call-msg').classList.contains('chat-work-hidden'));
  };
  await refresh();
  assertWaiting();
  setChatView('full');
  assert.equal(work.dataset.outcome, 'live');
  assert.equal(work.getAttribute('aria-expanded'), 'true');
  assert.equal(mount.querySelector('.chat-turn-changes'), null);
  setChatView('compact');
  cards[0].dataset.status = 'completed';
  chat.agentTaskAttention.pendingCount = 2;
  await refresh();
  assertWaiting();
  cards[1].dataset.status = 'failed';
  chat.agentTaskAttention.pendingCount = 1;
  await refresh();
  assertWaiting();
  cards[2].dataset.status = 'completed';
  // All cards have settled, but the durable completion is still being delivered.
  await refresh();
  assertWaiting();
  delete chat.agentTaskAttention;
  chat.agentPendingCommand = { commandId: 'resume-command' };
  await refresh();
  assert.equal(work.dataset.outcome, 'live');
  assert.equal(mount.querySelector('.chat-turn-changes'), null);
  delete chat.agentPendingCommand;
  chat.agentExecution.status = 'running';
  await refresh();
  assert.equal(work.dataset.outcome, 'live');
  assert.equal(mount.querySelector('.chat-turn-changes'), null);
  assert.equal(mount.querySelector('.chat-reply-foot'), null);
  chat.agentExecution.status = 'completed';
  await refresh();
  assert.equal(work.dataset.outcome, 'done');
  assert.equal(work.getAttribute('aria-expanded'), 'false');
  assert.equal(mount.querySelectorAll('.chat-turn-changes').length, 1);
  assert.equal(mount.querySelectorAll('.chat-reply-foot').length, 1);
});

test('a parent question takes priority over background agent activity', () => {
  chat.chatCommandVersion = 1;
  chat.history[0].commandId = 'review-command';
  chat.agentExecution = { executionId: 'review-execution', commandId: 'review-command', status: 'waiting_for_input' };
  chat.agentTaskAttention = { status: 'waiting_for_agents', pendingCount: 1 };
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-work__label').textContent, 'Waiting for your answer');
  assert.equal(mount.querySelector('.chat-turn-changes'), null);
});

test('queued legacy agents keep work open and their status mutations refresh completion', async () => {
  renderChatFromHistory(chat);
  const card = document.createElement('article');
  card.className = 'sub-agent-card';
  card.dataset.status = 'queued';
  mount.append(card);
  await new Promise(resolve => setTimeout(resolve, 20));
  await new Promise(resolve => win.requestAnimationFrame(resolve));
  const work = mount.querySelector('.chat-work');
  assert.equal(work.dataset.outcome, 'live');
  assert.ok(!mount.querySelector('.tool-call-msg').classList.contains('chat-work-hidden'));
  assert.equal(mount.querySelector('.chat-turn-changes'), null);
  card.dataset.status = 'running';
  await new Promise(resolve => setTimeout(resolve, 20));
  await new Promise(resolve => win.requestAnimationFrame(resolve));
  assert.equal(work.dataset.outcome, 'live');
  card.dataset.status = 'completed';
  await new Promise(resolve => setTimeout(resolve, 20));
  await new Promise(resolve => win.requestAnimationFrame(resolve));
  assert.equal(work.dataset.outcome, 'done');
  assert.ok(mount.querySelector('.chat-turn-changes'));
});

test('stopped work settles even when child cards or task attention have not caught up', () => {
  chat.chatCommandVersion = 1;
  chat.history[0].commandId = 'review-command';
  chat.agentExecution = { executionId: 'review-execution', commandId: 'review-command', status: 'stopped' };
  chat.agentTaskAttention = { status: 'waiting_for_agents', pendingCount: 1 };
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-work').dataset.outcome, 'stopped');
  assert.ok(mount.querySelector('.chat-turn-changes'));
});

test('a turn stopped before it saved a step still shows its outcome under the message', () => {
  chat.chatCommandVersion = 1;
  chat.history.push({ role: 'user', content: 'Write a README.', commandId: 'readme', workStatus: 'stopped', workDurationMs: 4000 },
    { role: 'user', content: 'List the files.', commandId: 'list', workStatus: 'completed' },
    { role: 'assistant', content: 'cart.js' });
  chat.agentExecution = { executionId: 'list-execution', commandId: 'list', status: 'completed' };
  renderChatFromHistory(chat);
  const stopped = [...mount.querySelectorAll('.chat-work')].find(work => work.dataset.outcome === 'stopped');
  assert.ok(stopped, 'the interrupted turn has an outcome line');
  assert.match(stopped.textContent, /Stopped after 4s/);
  assert.ok(stopped.previousElementSibling?.matches('.msg.user'));
  assert.match(stopped.previousElementSibling.textContent, /Write a README/);
  assert.equal(stopped.disabled, true, 'nothing to expand');
});

test('automatic agent handoffs keep each settled reply visible in the original work group', () => {
  chat.chatCommandVersion = 1;
  chat.history[0].commandId = 'review-command';
  chat.history[0].workStatus = 'completed';
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-turn-final').dataset.historyIndex, '3');

  chat.history.push({ role: 'user', content: 'First result.', commandId: 'resume-one',
    provenance: { version: 1, actor: 'system', source: 'task_delivery', kind: 'delegation_result' } });
  chat.agentExecution = { executionId: 'resume-execution', commandId: 'resume-one', status: 'running' };
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-work').dataset.outcome, 'live');
  assert.equal(mount.querySelector('.chat-turn-final').dataset.historyIndex, '3');
  assert.ok(!mount.querySelector('.chat-turn-final').classList.contains('chat-work-hidden'));

  chat.history.push(
    ...tool('review', 'src/review.ts'),
    { role: 'assistant', content: 'All reviews are done. Here are the consolidated findings.' },
    { role: 'user', content: '[Sub-agent finished] Last result.', hiddenFromTranscript: true },
    { role: 'assistant', content: 'The consolidated findings already include that result.' },
  );
  chat.agentExecution.status = 'completed';
  const turns = collectTranscriptTurns(chat);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].finalIndices, [3, 7, 9]);
  assert.equal(turns[0].executionStatus, 'completed');
  renderChatFromHistory(chat);
  const headers = mount.querySelectorAll('.chat-work');
  assert.equal(headers.length, 1);
  assert.equal(headers[0].getAttribute('aria-expanded'), 'false');
  assert.equal(mount.querySelectorAll('.chat-turn-changes').length, 1);
  const replies = [...mount.querySelectorAll('.chat-turn-final')];
  assert.deepEqual(replies.map(row => Number(row.dataset.historyIndex)), [3, 7, 9]);
  assert.ok(replies.every(row => !row.classList.contains('chat-work-hidden')));
  assert.ok(mount.querySelector('.msg.assistant[data-history-index="5"]').classList.contains('chat-work-hidden'));
  assert.equal(mount.querySelector('.chat-reply-foot').dataset.index, '9');
  assert.equal(mount.querySelector('.agent-message--result'), null);
  assert.ok(!mount.textContent.includes('First result.'));
  assert.ok(!mount.textContent.includes('Last result.'));
});

test('a legacy check-in with tool activity and no reply leaves the prior answer visible', () => {
  chat.history.push(
    { role: 'user', content: '[Sub-agent check-in] Still working.' },
    ...tool('check-in', 'src/status.ts'),
    { role: 'assistant', content: '', thinking: ['No update needed.'] },
    { role: 'user', content: 'Another request.' },
    { role: 'assistant', content: 'Another answer.' },
  );
  assert.deepEqual(collectTranscriptTurns(chat).map(turn => turn.finalIndices), [[3], [9]]);
  renderChatFromHistory(chat);
  assert.deepEqual([...mount.querySelectorAll('.chat-turn-final')].map(row => row.dataset.historyIndex), ['3', '9']);
  assert.ok(!mount.querySelector('.msg.assistant[data-history-index="3"]').classList.contains('chat-work-hidden'));
});

test('a peer message steered into a parent turn keeps the preceding reply and shows its sender', () => {
  chat.history.push(
    { role: 'user', content: '[Sub-agent finished] Review sent by a peer.', steer: true,
      provenance: { version: 1, actor: 'agent', source: 'agent_tool', kind: 'peer_message', sourceChatId: 'reviewer' } },
    { role: 'assistant', content: 'That result is included in the report.' },
  );
  renderChatFromHistory(chat);
  assert.equal(mount.querySelectorAll('.chat-work').length, 1);
  assert.deepEqual([...mount.querySelectorAll('.chat-turn-final')].map(row => row.dataset.historyIndex), ['3', '5']);
  assert.match(mount.querySelector('.agent-message summary').textContent, /Message from/);
});

test('historical work outcomes survive subsequent turns and do not inherit another command status', () => {
  chat.runs = [];
  chat.chatCommandVersion = 1;
  chat.history[0].commandId = 'old-command';
  chat.history[0].workStatus = 'recovery_required';
  chat.history.push({ role: 'user', content: 'Next request', commandId: 'new-command', workStatus: 'completed', workDurationMs: 7000 },
    { role: 'assistant', content: 'Next request completed.' });
  chat.agentExecution = { executionId: 'new-execution', commandId: 'new-command', status: 'completed' };
  renderChatFromHistory(chat);
  assert.deepEqual([...mount.querySelectorAll('.chat-work')].map(work => work.dataset.outcome), ['recovery', 'done']);
  assert.match(mount.querySelector('.chat-work__label').textContent, /Needs recovery/);
});

const bookkeepingRound = (name, content = null) => [
  { role: 'assistant', content, tool_calls: [
    { id: name, type: 'function', function: { name, arguments: name === 'todo_write' ? '{"todos":[]}' : '{"content":"Configuration is ready"}' } },
  ] },
  { role: 'tool', tool_call_id: name, content: 'Saved' },
];

test('managed work saves its elapsed label when a live turn settles and history is repainted', () => {
  chat.runs = [];
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  const work = mount.querySelector('.chat-work');
  assert.equal(work.querySelector('.chat-work__label').textContent, 'Working…');
  chat.history[0].workDurationMs = 279_000;
  setStreaming(false, chat.id);
  installChatWorkView(mount, chat, () => false);
  assert.equal(work.querySelector('.chat-work__label').textContent, 'Worked for 4m 39s');
  assert.match(work.getAttribute('aria-label'), /Worked for 4m 39s/);
  work.click();
  assert.equal(work.getAttribute('aria-expanded'), 'true');
  assert.ok(!mount.querySelector('.tool-call-msg').classList.contains('chat-work-hidden'));
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-work__label').textContent, 'Worked for 4m 39s');
});

test('a settled tool-heavy turn receives its duration outside the bounded live transcript tail', () => {
  let stamp = 1000;
  const db = new Database(':memory:');
  initSessionsSchema(db);
  const repository = createChatRepository({ db, now: () => stamp });
  const presentation = createChatPresentation({ repository });
  try {
    chat.runs = [];
    chat.chatCommandVersion = 1;
    chat.history = [
      { role: 'user', content: 'Review the project', commandId: 'review-command' },
      ...Array.from({ length: 14 }, (_, index) => tool(`call-${index}`, `src/file-${index}.ts`)).flat(),
      { role: 'assistant', content: 'Review completed.' },
    ];
    repository.createChat({ id: chat.id, name: 'Review', workspacePath: '/fixture', providerId: 'agent-cli', modelId: 'codex', modeId: 'build' });
    repository.ensureManagedChat(chat.id, { projectId: 'project' });
    const fence = repository.claimExecution({ chatId: chat.id, executionId: 'review-execution', commandId: 'review-command', ownerId: 'server', leaseMs: 600_000 });
    stamp = 61_000;
    repository.markExecutionActivated(fence.executionId, { fence });
    chat.history.forEach((message, index) => repository.appendMessage(chat.id, message, { fence, messageId: `row-${index}` }));
    renderChatFromHistory(chat);
    const work = mount.querySelector('.chat-work');
    const toolRow = mount.querySelector('.tool-call-msg');
    assert.equal(work.querySelector('.chat-work__label').textContent, 'Worked');
    stamp += 279_000;
    repository.updateExecution(fence.executionId, { status: 'completed' }, { fence });
    repository.patchMessage(chat.id, 0, { workDurationMs: 279_000 }, { fence });
    const frame = presentation.frame(chat.id);
    assert.equal(frame.history.messages.length, 20);
    assert.ok(frame.history.start > 0, 'the timed input is outside the transmitted tail');
    assert.ok(frame.history.messages.every(message => message.role !== 'user'));
    applySharedChatFrame(chat.id, frame.fields, frame.history);
    installChatWorkView(mount, chat, () => false);
    assert.equal(work.querySelector('.chat-work__label').textContent, 'Worked for 4m 39s');
    assert.equal(mount.querySelector('.tool-call-msg'), toolRow, 'timing updates retain existing activity nodes');
    assert.equal(chat.history[0].workDurationMs, 279_000);
    applySharedChatFrame(chat.id, { agentExecution: { executionId: 'next-execution', commandId: 'next-command', status: 'running' } });
    renderChatFromHistory(chat);
    assert.equal(mount.querySelector('.chat-work__label').textContent, 'Worked for 4m 39s');
  } finally { presentation.dispose(); db.close(); }
});

test('each plain reply keeps its own duration without an empty activity disclosure', () => {
  chat.runs = [];
  chat.history = [
    { role: 'user', content: 'First request', workDurationMs: 7_000 },
    { role: 'assistant', content: 'First answer' },
    { role: 'user', content: 'Next request', workDurationMs: 3_700_000 },
    { role: 'assistant', content: 'Next answer' },
  ];
  renderChatFromHistory(chat);
  const headers = [...mount.querySelectorAll('.chat-work')];
  assert.deepEqual(headers.map(header => header.querySelector('.chat-work__label').textContent), ['Worked for 7s', 'Worked for 1h 1m']);
  assert.ok(headers.every(header => header.disabled));
  assert.ok(headers.every(header => !header.hasAttribute('aria-expanded') && !header.hasAttribute('aria-controls')));
  assert.ok(headers.every(header => !header.getAttribute('aria-label').includes('Show working transcript')));
  assert.equal(mount.querySelectorAll('.chat-turn-final').length, 2);
});

test('older activity without timing keeps its label and rejects invalid durations', () => {
  chat.runs = [];
  for (const duration of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    chat.history[0].workDurationMs = duration;
    renderChatFromHistory(chat);
    assert.equal(mount.querySelector('.chat-work__label').textContent, 'Worked');
  }
});

test('steering uses ordinary message bubbles and retains one settled change summary', () => {
  chat.history.splice(3, 0,
    { role: 'user', content: 'Keep the transition inline.\nAlso preserve message actions.', steer: true },
    ...tool('b', 'src/steer.ts'),
    { role: 'user', content: 'Use the existing theme tokens.', steer: true },
  );
  chat.history[4].content = '';
  const originalHistory = JSON.stringify(chat.history);
  const turns = collectTranscriptTurns(chat);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].run.runId, 'r1');
  assert.equal(turns[0].toolCount, 2);
  assert.deepEqual(turns[0].finalIndices, [7]);

  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  const work = mount.querySelector('.chat-work');
  const steers = [...mount.querySelectorAll('.msg.user')].slice(1);
  assert.equal(mount.querySelectorAll('.chat-work').length, 1);
  assert.equal(mount.querySelector('.chat-turn-changes'), null);
  assert.equal(steers.length, 2);
  for (const row of steers) {
    assert.equal(row.querySelector('.msg-steer-chip'), null);
    assert.ok(row.querySelector('.message-actions__trigger'));
    assert.ok(!row.classList.contains('chat-step'));
    assert.ok(!row.classList.contains('chat-work-hidden'));
  }
  const tools = [...mount.querySelectorAll(':scope > .tool-call-msg')];
  assert.equal(tools[0].nextElementSibling, steers[0]);
  assert.ok(!steers[0].classList.contains('chat-step--continued'));
  assert.equal(steers[1].nextElementSibling.dataset.historyIndex, '7');

  setStreaming(false, chat.id);
  installChatWorkView(mount, chat, () => false);
  const card = mount.querySelector('.chat-turn-changes');
  assert.equal(mount.querySelectorAll('.chat-turn-changes').length, 1);
  assert.match(card.textContent, /Edited 2 files/);
  assert.equal(card.previousElementSibling.dataset.historyIndex, '7');
  assert.ok(tools.every((row) => row.classList.contains('chat-work-hidden')));
  assert.ok(steers.every((row) => !row.classList.contains('chat-work-hidden')));
  work.click();
  assert.ok(!steers[0].classList.contains('chat-step--continued'));
  setChatView('full');
  assert.ok(steers.every((row) => !row.classList.contains('chat-step')));
  setChatView('compact');
  renderChatFromHistory(chat);
  assert.equal(mount.querySelectorAll('.chat-work').length, 1);
  assert.equal(mount.querySelectorAll('.chat-turn-changes').length, 1);
  assert.equal(JSON.stringify(chat.history), originalHistory);
});

test('steering clears a previous reply even when followed only by bookkeeping', () => {
  chat.history.push({ role: 'user', content: 'Adjust the answer.', steer: true },
    ...bookkeepingRound('save_memory'), { role: 'assistant', content: 'Adjusted answer.' });
  assert.deepEqual(collectTranscriptTurns(chat).map((turn) => turn.finalIndices), [[7]]);
  chat.history.push({ role: 'user', content: 'A separate request.' },
    { role: 'assistant', content: 'A separate answer.' });
  assert.deepEqual(collectTranscriptTurns(chat).map((turn) => turn.finalIndices), [[7], [9]]);
  chat.history = [{ role: 'user', content: 'Recovered correction.', steer: true },
    { role: 'assistant', content: 'Recovered answer.' }];
  assert.deepEqual(collectTranscriptTurns(chat).map((turn) => turn.finalIndices), [[1]]);
});

test('a reply around a trailing memory save stays visible and copies both parts without activity', async () => {
  const report = '## What changed\n\nSet `PUBLIC_ADSENSE_CLIENT`.\n\n## Verification\n\nBuild passed.';
  const closing = 'Set the remaining slot IDs in Cloudflare Pages.';
  chat.history[3].content = report;
  chat.history.push(...bookkeepingRound('save_memory'), { role: 'assistant', content: closing });
  const originalHistory = JSON.stringify(chat.history);
  renderChatFromHistory(chat);
  const replies = [...mount.querySelectorAll('.chat-turn-final')];
  assert.deepEqual(replies.map((row) => Number(row.dataset.historyIndex)), [3, 6]);
  assert.ok(replies.every((row) => !row.classList.contains('chat-work-hidden')));
  assert.ok(replies[0].querySelector('.thoughts-panel-wrap').classList.contains('chat-work-hidden'));
  assert.ok([...mount.querySelectorAll('.tool-call-msg')].every((row) => row.classList.contains('chat-work-hidden')));
  let copied;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied = text; } } });
  mount.querySelector('.chat-reply-foot [aria-label="Copy reply"]').click();
  for (let i = 0; i < 40 && copied === undefined; i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(copied, `## What changed\n\nSet \`PUBLIC_ADSENSE_CLIENT\`.\n\n## Verification\n\nBuild passed.\n\n${closing}`);
  const work = mount.querySelector('.chat-work');
  work.click();
  work.click();
  assert.deepEqual([...mount.querySelectorAll('.chat-turn-final')], replies);
  assert.ok(replies.every((row) => !row.classList.contains('chat-work-hidden')));
  renderChatFromHistory(chat);
  assert.equal(mount.querySelectorAll('.chat-turn-final').length, 2);
  assert.equal(JSON.stringify(chat.history), originalHistory, 'presentation never rewrites the transcript');
});

test('reply prose attached to bookkeeping calls survives an empty final round', () => {
  chat.history.splice(3, 1, ...bookkeepingRound('save_memory', 'Done. Build and verification passed.'),
    ...bookkeepingRound('todo_write'), { role: 'assistant', content: '', thinking: ['Finished.'] });
  renderChatFromHistory(chat);
  assert.deepEqual(collectTranscriptTurns(chat)[0].finalIndices, [3]);
  const reply = mount.querySelector('.chat-turn-final');
  assert.equal(reply.dataset.historyIndex, '3');
  assert.ok(!reply.classList.contains('chat-work-hidden'));
  assert.equal(mount.querySelector('.chat-reply-foot').dataset.index, '3');
});

test('further substantive work resets a reply even in a mixed bookkeeping batch', () => {
  chat.history.push(...bookkeepingRound('save_memory', 'I will remember this.'), ...tool('last', 'last.ts'));
  chat.history.at(-2).tool_calls.push({ id: 'todo', type: 'function', function: { name: 'todo_write', arguments: '{"todos":[]}' } });
  chat.history.push({ role: 'tool', tool_call_id: 'todo', content: 'Saved' },
    { role: 'assistant', content: 'The revised implementation passes.' });
  renderChatFromHistory(chat);
  const turn = collectTranscriptTurns(chat)[0];
  assert.deepEqual(turn.finalIndices, [9]);
  assert.ok(mount.querySelector('.msg.assistant[data-history-index="3"]').classList.contains('chat-work-hidden'));
  assert.equal(mount.querySelector('.chat-turn-final').dataset.historyIndex, '9');
});

test('split replies stay within their user turn in compact and full views', () => {
  chat.history.push(...bookkeepingRound('save_memory'), { role: 'assistant', content: 'The first task is ready.' },
    { role: 'user', content: 'Now update settings.' }, ...tool('b', 'src/settings.ts'),
    { role: 'assistant', content: 'Settings updated.' });
  renderChatFromHistory(chat);
  assert.deepEqual(collectTranscriptTurns(chat).map((turn) => turn.finalIndices), [[3, 6], [10]]);
  assert.equal(mount.querySelectorAll('.chat-turn-final').length, 3);
  assert.equal(mount.querySelectorAll('.chat-reply-foot').length, 1);
  assert.equal(mount.querySelector('.chat-reply-foot').dataset.index, '10');
  setChatView('full');
  assert.equal(mount.querySelectorAll('.chat-turn-final').length, 3);
  setChatView('compact');
  assert.ok([...mount.querySelectorAll('.chat-turn-final')].every((row) => !row.classList.contains('chat-work-hidden')));
});

test('a live split reply settles without hiding the report before its bookkeeping call', async () => {
  chat.history.push(...bookkeepingRound('save_memory'), { role: 'assistant', content: 'Everything is ready.' });
  renderChatFromHistory(chat);
  let live = true;
  disposeChatWorkView(mount);
  installChatWorkView(mount, chat, () => live);
  assert.equal(mount.querySelectorAll('.chat-turn-final').length, 0);
  live = false;
  await new Promise((resolve) => setTimeout(resolve, 1150));
  assert.deepEqual([...mount.querySelectorAll('.chat-turn-final')].map((row) => Number(row.dataset.historyIndex)), [3, 6]);
  assert.ok([...mount.querySelectorAll('.chat-turn-final')].every((row) => !row.classList.contains('chat-work-hidden')));
});

test('full view folds a finished turn and gives every step its own row once opened', () => {
  renderChatFromHistory(chat);
  setChatView('full');
  assert.equal(mount.dataset.chatView, 'full');
  const work = mount.querySelector('.chat-work');
  assert.equal(work.disabled, false);
  assert.ok(mount.querySelector('.tool-call-msg').classList.contains('chat-work-hidden'));
  work.click();
  assert.equal(mount.querySelectorAll('.chat-work-hidden').length, 0);
  assert.equal(mount.querySelectorAll('.chat-fold').length, 0);
  assert.ok(mount.querySelector('.tool-call-msg').classList.contains('chat-step'));
  assert.ok([...mount.querySelectorAll('.tool-call-msg > .tool-call-details')].every((el) => !el.open));
  assert.ok([...mount.querySelectorAll('.thoughts-toggle')].every((el) => el.getAttribute('aria-expanded') === 'false'));
  renderChatFromHistory(chat);
  assert.equal(mount.dataset.chatView, 'full');
  setChatView('compact');
  assert.ok(mount.querySelector('.tool-call-msg').classList.contains('chat-work-hidden'), 'changing the view closes finished turns');
});

test('one model-round tool batch shows per-type counts and expands to the original rows', () => {
  chat.history = [
    { role: 'user', content: 'Inspect and verify the implementation.' },
    {
      role: 'assistant',
      content: 'I’ll inspect the files and run a check.',
      tool_calls: [
        { id: 'read-a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
        { id: 'read-b', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } },
        { id: 'run', type: 'function', function: { name: 'execute_command', arguments: '{"command":"npm test"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'read-a', content: 'a' },
    { role: 'tool', tool_call_id: 'read-b', content: 'b' },
    { role: 'tool', tool_call_id: 'run', content: 'npm test (exit 0)\n\nstdout:\npassed' },
    { role: 'assistant', content: 'Everything passes.' },
  ];

  renderChatFromHistory(chat);
  mount.querySelector('.chat-work').click();

  const batch = mount.querySelector('.tool-call-batch');
  assert.ok(batch);
  assert.equal(batch.open, false);
  assert.match(batch.querySelector('.tool-call-batch__label').textContent, /^Explored 2 files, ran 1 command$/);
  assert.equal(batch.querySelector('[data-tool-name="read_file"]').textContent, 'Read ×2');
  assert.equal(batch.querySelector('[data-tool-name="execute_command"]').textContent, 'Run ×1');
  assert.equal(batch.querySelectorAll('.tool-call-msg').length, 3);
  assert.match(batch.querySelector('summary').getAttribute('aria-label'), /Read 2.*Run 1/);

  batch.open = true;
  assert.equal(batch.open, true);
  assert.equal(batch.querySelectorAll('.tool-call-details').length, 3);
});

test('reopened summary rounds use separate tool titles and preserve prose and saved reasoning', () => {
  chat.history = [
    { role: 'user', content: 'Inspect and search.' },
    { ...tool('read', 'a.ts')[0], content: 'I’ll inspect the source.', thinking: ['**Reading batch names**'], reasoningFormat: 'summary' },
    { role: 'tool', tool_call_id: 'read', content: 'Updated file' },
    { role: 'assistant', content: '', thinking: ['Searching primary sources'], reasoningFormat: 'summary',
      tool_calls: [{ id: 'search', type: 'function', function: { name: 'web_search', arguments: '{"query":"tool calling"}' } }] },
    { role: 'tool', tool_call_id: 'search', content: 'Found sources.' },
    { role: 'assistant', content: 'Finished.', thinking: ['Final checks.'], reasoningFormat: 'summary' },
  ];
  const saved = JSON.stringify(chat.history);
  for (let pass = 0; pass < 2; pass++) {
    renderChatFromHistory(chat);
    assert.deepEqual([...mount.querySelectorAll('.tool-call-batch__label')].map(el => el.textContent),
      ['Reading batch names', 'Searching primary sources']);
    assert.equal(mount.querySelectorAll('.thoughts-toggle').length, 1, 'the final reply keeps its standalone summary');
    assert.match(mount.textContent, /I’ll inspect the source/);
    assert.equal(mount.querySelectorAll('.tool-call-batch .tool-call-msg').length, 2);
    assert.equal(JSON.stringify(chat.history), saved);
  }
});

test('the expanded transcript survives a history repaint', () => {
  renderChatFromHistory(chat);
  mount.querySelector('.chat-work').click();
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-work').getAttribute('aria-expanded'), 'true');
});

test('file summaries belong only to the turn that made the changes', () => {
  chat.history.push({ role: 'user', content: 'Now update settings.' }, ...tool('b', 'src/settings.ts'),
    { role: 'assistant', content: 'Settings updated.' });
  renderChatFromHistory(chat);
  const cards = mount.querySelectorAll('.chat-turn-changes');
  assert.equal(cards.length, 2);
  assert.match(cards[0].textContent, /chat\.ts/);
  assert.doesNotMatch(cards[0].textContent, /settings\.ts/);
  assert.match(cards[1].textContent, /settings\.ts/);
  assert.doesNotMatch(cards[1].textContent, /chat\.ts/);
});

for (const view of ['compact', 'full']) {
  test(`${view} live work settles automatically and exposes the final answer`, async () => {
    setChatView(view);
    renderChatFromHistory(chat);
    let live = true;
    disposeChatWorkView(mount);
    installChatWorkView(mount, chat, () => live);
    // Full names the elapsed time above the composer; Compact pins it to the top of the thread.
    assert.match(mount.querySelector('.chat-work').textContent, /Working/);
    assert.equal(mount.querySelector('.chat-work').classList.contains('chat-work--live-hidden'), view === 'full');
    assert.ok(!mount.querySelector('[data-history-index="3"]').classList.contains('chat-work-hidden'));
    live = false;
    await new Promise((resolve) => setTimeout(resolve, 1150));
    assert.match(mount.querySelector('.chat-work').textContent, /Worked for 3m 1s/);
    assert.ok(!mount.querySelector('.chat-work').classList.contains('chat-work--live-hidden'));
    assert.ok(!mount.querySelector('[data-history-index="3"]').classList.contains('chat-work-hidden'));
  });
}

test('failed and stopped partial replies remain visible with recovery controls', () => {
  chat.history[3].failed = true;
  chat.runs[0].status = 'failed';
  renderChatFromHistory(chat);
  assert.match(mount.querySelector('.chat-work').textContent, /Failed after 3m 1s/);
  assert.ok(!mount.querySelector('.msg--failed').classList.contains('chat-work-hidden'));
  chat.history[3].failed = false;
  chat.history[3].stopped = true;
  chat.runs[0].status = 'stopped';
  chat.runs[0].stopReason = 'user';
  renderChatFromHistory(chat);
  assert.match(mount.querySelector('.chat-work').textContent, /Stopped by you after 3m 1s/);
  assert.ok(!mount.querySelector('.msg--stopped').classList.contains('chat-work-hidden'));
});

test('the collapsed button tallies the turn and names a tool-limit ending', () => {
  chat.runs[0].endReason = 'max_tool_turns';
  renderChatFromHistory(chat);
  const work = mount.querySelector('.chat-work');
  assert.match(work.querySelector('.chat-work__label').textContent, /^Hit tool limit after 3m 1s$/);
  assert.equal(work.querySelector('.chat-work__detail').textContent, 'Edited 1 file');
  assert.match(work.getAttribute('aria-label'), /Edited 1 file/);
  setChatView('full');
  assert.equal(mount.querySelector('.chat-work__detail').textContent, 'Edited 1 file');
});

test('tool failures stay hidden in expanded and full chat even when the turn fails', () => {
  const run = (id, content) => [
    { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'execute_command', arguments: '{"command":"npm test"}' } }] },
    { role: 'tool', tool_call_id: id, content },
  ];
  chat.history = [{ role: 'user', content: 'Test it.' }, ...run('f1', 'Error: exit 1'), ...run('f2', 'passed'),
    { role: 'assistant', content: 'Tests pass.' }];
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-work__detail').textContent, 'Ran 1 command');
  assert.ok(mount.querySelector('[data-tool-call-id="f1"]').hidden);
  chat.runs[0].status = 'failed';
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-work').dataset.outcome, 'failed');
  mount.querySelector('.chat-work').click();
  assert.ok(mount.querySelector('[data-tool-call-id="f1"]').hidden);
  assert.equal(mount.querySelector('[data-tool-call-id="f2"]').closest('.chat-work-hidden'), null);
  setChatView('full');
  assert.ok(mount.querySelector('[data-tool-call-id="f1"]').hidden);
  assert.equal(mount.querySelector('[data-tool-call-id="f2"]').hidden, false);
  setChatView('compact');
});

test('an all-failed batch leaves no activity to expand in a completed turn', () => {
  const call = id => ({ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: id }) } });
  chat.history = [{ role: 'user', content: 'Read it.' },
    { role: 'assistant', content: null, tool_calls: [call('gone.ts'), call('missing.ts')] },
    { role: 'tool', tool_call_id: 'gone.ts', content: 'Error: not found' },
    { role: 'tool', tool_call_id: 'missing.ts', content: 'Error: not found' },
    { role: 'assistant', content: 'The file is gone.' }];
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-work__detail').textContent, '');
  assert.equal(mount.querySelector('.chat-work').hasAttribute('aria-expanded'), false);
  assert.ok(mount.querySelector('.tool-call-batch').hidden);
  assert.equal(mount.querySelectorAll('.tool-call-msg[hidden]').length, 2);
  assert.match(mount.querySelector('.chat-turn-final').textContent, /The file is gone/);
});

test('live narration from the current round leads the activity line', async () => {
  setChatView('full');
  chat.history = [{ role: 'user', content: 'Run the tests.' }];
  chat.runs = [];
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  const row = appendStreamingAssistantRow(chat.id);
  const bubble = row.wrap.querySelector(':scope > .msg-bubble');
  bubble.classList.remove('msg-bubble--awaiting');
  bubble.textContent = 'Let me run the suite first. Then fix it.';
  // Prose deltas never trigger a walk; the live tick picks narration up within a second.
  for (let i = 0; i < 30 && !mount.querySelector('.chat-work__activity').textContent.startsWith('Let'); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(mount.querySelector('.chat-work__activity').textContent, 'Let me run the suite first.');
  row.streamStatus.dispose();
});

test('a plain live reply becomes visible when work completes without tools or thoughts', () => {
  chat.history = [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Hello there.' }];
  renderChatFromHistory(chat);
  let live = true;
  disposeChatWorkView(mount);
  installChatWorkView(mount, chat, () => live);
  assert.ok(!mount.querySelector('.msg.assistant').classList.contains('chat-work-hidden'));
  live = false;
  installChatWorkView(mount, chat, () => live);
  assert.ok(!mount.querySelector('.msg.assistant').classList.contains('chat-work-hidden'));
});

test('the actual streaming shell reports thinking, runtime progress, and tools as arguments arrive', async () => {
  setChatView('full');
  chat.history = [{ role: 'user', content: 'Run the tests.' }];
  chat.runs = [];
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  const row = appendStreamingAssistantRow(chat.id);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(row.wrap.classList.contains('chat-step'), 'the waiting line already sits where the steps go, so nothing shifts when they start');
  row.streamStatus.setPhase('thinking');
  row.streamStatus.setRuntimeDetail('24 tokens');
  for (let i = 0; i < 40 && !/Thinking.*24 tokens/.test(mount.querySelector('.chat-work__activity')?.textContent ?? ''); i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.match(mount.querySelector('.chat-work__activity').textContent, /Thinking.*24 tokens/);
  const toolStart = attachToolStartIndicator(row);
  toolStart.show('execute_command');
  for (let i = 0; i < 25 && !mount.querySelector('.chat-work__activity').textContent.includes('Calling'); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.match(mount.querySelector('.chat-work__activity').textContent, /Calling.*command/i);
  assert.ok(!row.wrap.classList.contains('chat-work-hidden'));
  assert.ok(mount.querySelector('.tool-start-indicator'), 'the call in flight is visible as a step');
  assert.equal(mount.querySelector('.tool-start-indicator').parentElement, row.wrap);
  for (let i = 0; i < 25 && !row.wrap.classList.contains('chat-step'); i++) {
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.ok(row.wrap.classList.contains('chat-step'), 'the calling indicator owns a visible timeline step');
  toolStart.dispose();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(row.wrap.classList.contains('chat-step'), 'the status line takes the place back');
  row.streamStatus.dispose();
});

test('summary activity reports Working and keeps the summary disclosure visible', async () => {
  setChatView('full');
  chat.history = [{ role: 'user', content: 'Review the files.' }];
  chat.runs = [];
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  const row = appendStreamingAssistantRow(chat.id);
  const controller = new ThoughtBubbleController(row.wrap, {}, { providerId: 'codex-cli' });
  try {
    controller.setReasoningFormat('summary');
    controller.appendReasoningDelta('Reviewing the files.');
    for (let i = 0; i < 40 && mount.querySelector('.chat-work__activity')?.textContent !== 'Working: Reviewing the files.'; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(mount.querySelector('.chat-work__activity').textContent, 'Working: Reviewing the files.');
    assert.equal(row.wrap.querySelector('.thoughts-toggle__label').textContent, 'Reasoning summary');
    assert.ok(!row.wrap.classList.contains('chat-work-hidden'));
    assert.ok(row.wrap.querySelector('.reasoning-summary-activity'));
  } finally {
    controller.abort();
    row.streamStatus.dispose();
  }
});

test('changed files are buttons and more files is reversible', async () => {
  chat.history = [{ role: 'user', content: 'Update six files' }, ...['a', 'b', 'c', 'd', 'e', 'f'].flatMap((name) => tool(name, `${name}.ts`)),
    { role: 'assistant', content: 'Updated six files.' }];
  renderChatFromHistory(chat);
  mount.querySelector('.chat-turn-changes__toggle').click();
  const rows = [...mount.querySelectorAll('.chat-turn-changes__file')];
  const shown = () => rows.filter((row) => !row.hidden).length;
  assert.equal(shown(), 4);
  assert.equal(mount.querySelector('.chat-turn-changes__more').textContent, 'Show 2 more files');
  mount.querySelector('.chat-turn-changes__more').click();
  assert.equal(shown(), 6);
  assert.equal(mount.querySelectorAll('button.chat-turn-changes__path').length, 6);
  mount.querySelector('.chat-turn-changes__more').click();
  assert.equal(shown(), 4);
});

test('long-history backfill merges work into one disclosure per turn', async () => {
  chat.history = [{ role: 'user', content: 'Many steps' }, ...Array.from({ length: 25 }, (_, i) => tool(String(i), `${i}.ts`)).flat(),
    { role: 'assistant', content: 'Finished all steps.' }];
  renderChatFromHistory(chat);
  for (let page = 0; Number(mount.dataset.historyStart) > 0 && page < 10; page++) {
    mount.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -40 }));
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(mount.querySelectorAll('.chat-work').length, 1);
  assert.equal(mount.querySelectorAll('.tool-call-msg').length, 0, 'collapsed history allocates no tool bodies');
  assert.equal(mount.querySelectorAll('.history-work-range.chat-work-hidden').length, 1);
  mount.querySelector('.chat-work').click();
  for (let n = 0; !mount.querySelector('.tool-call-msg') && n < 30; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(mount.querySelector('.tool-call-msg'), 'expansion materializes visible work');
  mount.querySelector('.chat-work').click();
  assert.equal(mount.querySelectorAll('.tool-call-msg').length, 0);
  assert.equal(mount.querySelectorAll('.chat-turn-changes').length, 1);
});

test('selected branches supply duration and tool-only tails have no final answer', () => {
  chat.runs.push({ ...chat.runs[0], runId: 'r2', branchId: 'b2', createdAt: 2000, endedAt: 8000 });
  chat.activeBranchByFork = { '0': 'b1' };
  assert.equal(collectTranscriptTurns(chat)[0].run.runId, 'r1');
  chat.history.push(...tool('last', 'last.ts'));
  assert.equal(collectTranscriptTurns(chat)[0].finalIndex, null);
});

test('unloaded histories are never read for grouping or change summaries', () => {
  const unloaded = { historyLoaded: false, get history() { throw new Error('History must remain lazy'); } };
  assert.deepEqual(collectTranscriptTurns(unloaded), []);
  assert.deepEqual(getPerFileChangeSummary(unloaded), []);
});

const todoRound = (id, todos) => [
  { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'todo_write', arguments: JSON.stringify({ todos }) } }] },
  { role: 'tool', tool_call_id: id, content: JSON.stringify({ todos }) },
];

test('checklists belong below each turn disclosure and survive expansion and repaint', () => {
  chat.history = [
    { role: 'user', content: 'First task' },
    ...todoRound('todo1', [{ text: 'First task complete', status: 'completed' }]),
    { role: 'assistant', content: 'Done.' },
    { role: 'user', content: 'Next task' },
    ...todoRound('todo2', [{ text: 'Second task underway', status: 'in_progress' }]),
    { role: 'assistant', content: 'Working.' },
  ];
  renderChatFromHistory(chat);
  const panels = mount.querySelectorAll('.chat-turn-todos');
  assert.equal(panels.length, 2);
  assert.equal(document.querySelector('#composerTodoPanel'), null);
  assert.match(panels[0].textContent, /First task complete/);
  assert.match(panels[1].textContent, /Second task underway/);
  assert.equal(panels[0].open, false);
  assert.equal(panels[1].open, true);
  for (const panel of panels) assert.ok(panel.previousElementSibling.matches('.chat-work'));
  panels[0].open = true;
  panels[0].previousElementSibling.click();
  assert.equal(panels[0].open, true);
  renderChatFromHistory(chat);
  assert.equal(mount.querySelectorAll('.chat-turn-todos').length, 2);
});

test('failed todo updates preserve the successful list and empty updates clear it', () => {
  chat.history = [{ role: 'user', content: 'Task' },
    ...todoRound('todo1', [{ text: 'Keep me', status: 'pending' }]),
    ...todoRound('todo2', []),
  ];
  chat.history.at(-1).content = 'Error: invalid todos';
  renderChatFromHistory(chat);
  assert.match(mount.querySelector('.chat-turn-todos').textContent, /Keep me/);
  chat.history.at(-1).content = JSON.stringify({ todos: [] });
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-turn-todos'), null);
});

test('the chat viewport shows one checklist beside the transcript and retains its disclosure across repaints', () => {
  const viewport = document.createElement('div');
  viewport.className = 'chat-viewport';
  mount.before(viewport);
  viewport.append(mount);
  chat.history = [
    { role: 'user', content: 'First task' },
    ...todoRound('todo1', [{ text: 'Previous task', status: 'completed' }]),
    { role: 'user', content: 'Next task' },
    ...todoRound('todo2', [{ text: 'Current task', status: 'in_progress' }]),
    { role: 'assistant', content: 'Working.' },
  ];
  const selector = ':scope > .chat-todo-panel';
  renderChatFromHistory(chat);
  const panel = viewport.querySelector(selector);
  assert.equal(viewport.querySelectorAll(selector).length, 1);
  assert.equal(mount.querySelector('.chat-turn-todos'), null);
  assert.match(panel.textContent, /Current task/);
  assert.doesNotMatch(panel.textContent, /Previous task/);
  assert.equal(panel.open, true);
  panel.querySelector('summary').click();
  assert.equal(panel.open, false);
  renderChatFromHistory(chat);
  assert.equal(viewport.querySelector(selector).open, false);
  renderChatFromHistory(createEmptyChatObject(''));
  assert.equal(viewport.querySelector(selector), null);
});

test('managed checklist updates and clears while the tool receipt is pending', async () => {
  const viewport = document.createElement('div');
  viewport.className = 'chat-viewport';
  mount.before(viewport);
  viewport.append(mount);
  const selector = ':scope > .chat-todo-panel';
  chat.chatCommandVersion = 1;
  chat.todos = [{ text: 'Start', status: 'in_progress' }];
  chat.history.push(...todoRound('todo1', chat.todos));
  renderChatFromHistory(chat);
  const panel = viewport.querySelector(selector);
  const update = async (todos) => {
    chat.todos = todos;
    notifyManagedChatMetadata(chat.id);
    await new Promise(resolve => win.requestAnimationFrame(resolve));
  };
  await update([{ text: 'Finish', status: 'completed' }]);
  assert.equal(viewport.querySelector(selector), panel);
  assert.match(panel.textContent, /1 of 1 complete.*Finish/);
  assert.equal(panel.open, false);
  await update(undefined);
  assert.equal(viewport.querySelector(selector), null);
  chat.lead = { version: 1, projectId: 'project' };
  await update([{ text: 'Saved before', status: 'in_progress' }]);
  assert.equal(viewport.querySelector(selector), null, 'a Lead shows no checklist');
});

test('Edited files and tool links share the recorded checkout, reveal and copy actions', async () => {
  chat.workspacePath = '/local';
  chat.history[2].codeChange.workspacePath = '/other';
  const revealed = [];
  let copied;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async path => { copied = path; } } });
  setLocalServerAvailableForTests(true);
  globalThis.fetch = async (url, init) => {
    if (url === '/api/workspace/reveal-in-explorer') revealed.push(JSON.parse(init.body));
    return Response.json({ ok: true });
  };
  renderChatFromHistory(chat);
  for (const selector of ['.chat-turn-changes__base', '.tool-call-target--file-link']) {
    const target = mount.querySelector(selector);
    const show = () => {
      const event = new win.MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      assert.ok(event.defaultPrevented);
      assert.deepEqual([...document.querySelectorAll('[role="menuitem"]')].map(el => el.dataset.id),
        ['open', 'reveal', 'copy-path']);
    };
    show();
    document.querySelector('[data-id="copy-path"]').click();
    assert.equal(copied, 'src/chat.ts');
    copied = undefined;
    show();
    document.querySelector('[data-id="reveal"]').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(revealed.pop(), { path: 'src/chat.ts', workspaceRoot: '/other' });
  }
});

test('Recorded changes can open in the shared side-by-side viewer', async () => {
  const pane = document.createElement('div');
  pane.id = 'fileViewerPane';
  const host = document.createElement('div');
  host.id = 'fileViewerHost';
  pane.append(host);
  document.body.append(pane);
  const { reviewTurnChanges } = await import('../../src/ui/chat-turn-review.ts');
  const result = await reviewTurnChanges(chat, 1, chat.history.length - 1);
  assert.equal(result.ok, true);
  assert.ok(host.querySelector('.git-commit-diff'));
  assert.match(host.textContent, /old/);
  assert.match(host.textContent, /new/);
  const { closeGitCommitDiffPanel } = await import('../../src/ui/git-commit-diff-panel.ts');
  const originalCustomEvent = globalThis.CustomEvent;
  globalThis.CustomEvent = win.CustomEvent;
  try { closeGitCommitDiffPanel(); } finally { globalThis.CustomEvent = originalCustomEvent; }
  assert.equal(host.children.length, 0);
});

test('a file from another branch opens its saved diff with a branch-switch notice instead of reading a missing file', async () => {
  const pane = document.createElement('div');
  pane.id = 'fileViewerPane';
  const host = document.createElement('div'); host.id = 'fileViewerHost'; pane.append(host); document.body.append(pane);
  chat.workspacePath = '/repo';
  chat.gitBranch = 'main';
  chat.history[2].codeChange.gitBranch = 'feature';
  chat.history[2].codeChange.workspacePath = '/repo';
  const requests = [];
  setLocalServerAvailableForTests(true);
  globalThis.fetch = async (url, options) => {
    const body = options?.body ? JSON.parse(options.body) : {};
    requests.push([url, body]);
    return Response.json(url === '/api/git' ? { ok: true, current: 'main' } : []);
  };
  renderChatFromHistory(chat);
  assert.equal(mount.querySelector('.chat-turn-changes__branch').textContent, 'feature');
  mount.querySelector('.chat-turn-changes__toggle').click();
  mount.querySelector('.chat-turn-changes__open').click();
  for (let i = 0; i < 40 && !host.querySelector('.change-branch-notice button:not([hidden])'); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.match(host.textContent, /made on feature.*checkout is on main/);
  assert.match(host.textContent, /old/);
  assert.match(host.textContent, /new/);
  assert.equal(host.querySelector('.change-branch-notice button').textContent, 'Switch to feature');
  assert.equal(requests.some(([url]) => String(url).includes('/api/tools')), false, 'never try reading the other branch file');
  const { closeGitCommitDiffPanel } = await import('../../src/ui/git-commit-diff-panel.ts');
  const originalCustomEvent = globalThis.CustomEvent; globalThis.CustomEvent = win.CustomEvent;
  try { closeGitCommitDiffPanel(); } finally { globalThis.CustomEvent = originalCustomEvent; }
});

test('an exploring round reads as Explored and absorbs the thought that led to it', () => {
  chat.history = [
    { role: 'user', content: 'Find where the home is resolved.' },
    {
      role: 'assistant',
      content: '',
      thinking: ['Look at the config and the root.'],
      tool_calls: [
        { id: 'read-a', type: 'function', function: { name: 'read_file', arguments: '{"path":"server/config/home.js"}' } },
        { id: 'read-b', type: 'function', function: { name: 'read_file', arguments: '{"path":"server/workspace/root.js"}' } },
        { id: 'grep', type: 'function', function: { name: 'grep', arguments: '{"pattern":"MINNOW_HOME"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'read-a', content: 'a' },
    { role: 'tool', tool_call_id: 'read-b', content: 'b' },
    { role: 'tool', tool_call_id: 'grep', content: 'no matches' },
    { role: 'assistant', content: 'It is resolved in home.js.' },
  ];
  renderChatFromHistory(chat);
  mount.querySelector('.chat-work').click();

  const batch = mount.querySelector('.tool-call-batch');
  assert.equal(batch.querySelector('.tool-call-batch__label').textContent, 'Explored 2 files, 1 search');
  assert.ok(batch.classList.contains('chat-step'), 'the round is a step');
  const lead = batch.previousElementSibling;
  assert.ok(lead.matches('.msg.assistant'));
  assert.ok(lead.classList.contains('chat-step'), 'the round that led to the step keeps its own');
  const panel = lead.querySelector(':scope > .thoughts-panel-wrap');
  assert.ok(panel, 'the Thoughts panel stays mounted so its reasoning is readable');
  panel.querySelector('.thoughts-toggle').click();
  assert.match(panel.querySelector('.thoughts-content').textContent, /Look at the config and the root\./);

  mount.querySelector('.chat-work').click();
  assert.equal(mount.querySelectorAll('.chat-step').length, 0, 'collapsing clears the steps');
});

test('a sub-agent card replaces its spawn row and stays close to the step above', () => {
  chat.history = [
    { role: 'user', content: 'Research the design docs.' },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'read', type: 'function', function: { name: 'read_file', arguments: '{"path":"DESIGN.md"}' } }] },
    { role: 'tool', tool_call_id: 'read', content: 'design' },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'spawn', type: 'function', function: { name: 'spawn_sub_agent', arguments: '{"type":"researcher","task":"Read the docs"}' } }] },
    { role: 'tool', tool_call_id: 'spawn', content: '{"runId":"r"}' },
    { role: 'assistant', content: 'Done researching.' },
  ];
  renderChatFromHistory(chat);
  const read = mount.querySelector('.tool-call-msg[data-tool-call-id="read"]');
  const spawn = mount.querySelector('.tool-call-msg[data-tool-call-id="spawn"]');
  const card = document.createElement('div');
  card.className = 'sub-agent-card';
  spawn.classList.add('tool-call-msg--delegated');
  spawn.after(card);
  mount.querySelector('.chat-work').click();

  assert.ok(!spawn.classList.contains('chat-step'), 'the hidden spawn row is not a step');
  assert.ok(card.classList.contains('chat-step'), 'the card is the step');
  assert.ok(read.classList.contains('chat-step') && card.classList.contains('chat-step--continued'), 'the hidden row does not split the steps');
});

test('the latest compact reply has copy and remake controls while built-in metrics stay below the composer', () => {
  chat.chatCommandVersion = 1;
  chat.history.push({ role: 'user', content: 'Now update settings.' }, ...tool('b', 'src/settings.ts'),
    {
      role: 'assistant',
      content: 'Settings updated.',
      stats: { tokens_per_second: 43.8 },
      usage: { prompt_tokens: 10_000, completion_tokens: 5522 },
    });
  renderChatFromHistory(chat);
  const feet = mount.querySelectorAll('.chat-reply-foot');
  assert.equal(feet.length, 1);
  assert.deepEqual(
    [...feet[0].querySelectorAll('button')].map((b) => b.getAttribute('aria-label')),
    ['Copy reply', 'Try again'],
  );
  const cards = mount.querySelectorAll('.chat-turn-changes');
  assert.equal(cards[1].nextElementSibling, feet[0], 'the footer sits under the latest changes card');
  assert.equal(feet[0].textContent, '');
  assert.ok(mount.querySelectorAll('.msg-stat-value').length > 0);
  assert.equal(mount.querySelector('.msg-stat-value:not([hidden])'), null);
  setChatView('full');
  assert.equal(mount.querySelectorAll('.chat-reply-foot').length, 1);
  assert.equal(mount.querySelector('.msg-stat-value:not([hidden])'), null);
  setChatView('compact');
  // A retired-engine transcript is read-only: Copy stays, Remake does not.
  delete chat.chatCommandVersion;
  renderChatFromHistory(chat);
  assert.deepEqual(
    [...mount.querySelectorAll('.chat-reply-foot button')].map((b) => b.getAttribute('aria-label')),
    ['Copy reply'],
  );
});

test('per-message plugin contributions follow transcript repaints and dispose on unload', { timeout: 5000 }, async (t) => {
  const observer = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver');
  globalThis.MutationObserver = win.MutationObserver;
  const { createPluginUiContext } = await import('../../src/plugins/ui-context.ts');
  const owner = createPluginUiContext('metrics', 'release', []);
  t.after(() => {
    owner.dispose();
    if (observer) Object.defineProperty(globalThis, 'MutationObserver', observer);
    else delete globalThis.MutationObserver;
  });
  const assistant = chat.history.at(-1);
  assistant.stats = { tokens_per_second: 43.8 };
  assistant.usage = { prompt_tokens: 10_000, completion_tokens: 5522 };
  renderChatFromHistory(chat);

  let disposed = 0;
  let reportMount;
  const mountPlugin = (slot, className, position, metric) => owner.context.mountSlot(slot, (target) => {
    assert.ok(target.textContent.includes(metric));
    const element = document.createElement('span');
    element.className = className;
    element.textContent = 'Plugin contribution';
    reportMount?.(className);
    return { element, dispose: () => { disposed++; } };
  }, position);
  mountPlugin('chat.message-metrics', 'plugin-usage', 'append', `${(15_522).toLocaleString()} tokens`);
  mountPlugin('chat.message-throughput', 'plugin-throughput', 'after', '43.8 tok/s');
  const original = mount.querySelector('.plugin-throughput');
  assert.ok(original);
  assert.ok(original.parentElement.matches('[data-plugin-slot="chat.message-metrics"]'));
  assert.equal(original.previousElementSibling.dataset.pluginSlot, 'chat.message-throughput');
  assert.ok(mount.querySelector('[data-plugin-slot="chat.message-metrics"] > .plugin-usage'));

  const remounted = new Promise((resolve) => {
    let count = 0;
    reportMount = () => { if (++count === 2) resolve(); };
  });
  renderChatFromHistory(chat);
  await remounted;
  assert.equal(original.isConnected, false);
  assert.ok(mount.querySelector('.plugin-usage, .plugin-throughput'));
  assert.equal(disposed, 2);
  owner.dispose();
  assert.equal(disposed, 4);
  assert.equal(mount.querySelector('.plugin-usage, .plugin-throughput'), null);
});

test('a repeat sync of a long live turn writes no transcript classes', async () => {
  setChatView('full');
  chat.history = [{ role: 'user', content: 'Do the long task.' }];
  // Silent tool rounds (thoughts only) chain into one run of steps, like a long agent run.
  for (let i = 0; i < 40; i++) chat.history.push(...tool(`t${i}`, `src/f${i}.ts`).map((m) => ({ ...m, ...(m.role === 'assistant' ? { content: '' } : {}) })));
  chat.runs = [];
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  for (let page = 0; Number(mount.dataset.historyStart) > 0 && page < 10; page++) {
    mount.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -40 }));
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  appendStreamingAssistantRow(chat.id);
  installChatWorkView(mount, chat, () => true);
  // The live row's own step can paint a frame or more before the history run above it.
  for (let n = 0; mount.querySelectorAll('.chat-step--continued').length < 9 && n < 200; n++) await new Promise(resolve => setTimeout(resolve, 10));
  const steps = mount.querySelectorAll('.chat-step').length;
  const continued = mount.querySelectorAll('.chat-step--continued').length;
  assert.ok(steps >= 10 && continued >= 9, `steps painted (${steps} steps, ${continued} continued)`);

  const records = [];
  const observer = new win.MutationObserver((list) => records.push(...list));
  observer.observe(mount, { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  installChatWorkView(mount, chat, () => true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  observer.disconnect();
  // Same-value writes are free; a remove+add pair leaves one record whose old value
  // differs from the final class, and that restyles every row of the run per tick.
  const churned = records.filter((r) => !r.target.closest('.chat-work') && r.oldValue !== r.target.className);
  assert.deepEqual(churned.map((r) => `${r.oldValue} -> ${r.target.className}`), []);
  assert.equal(mount.querySelectorAll('.chat-step').length, steps);
  assert.equal(mount.querySelectorAll('.chat-step--continued').length, continued);
});

test('streaming token counts wait for the live tick instead of walking the transcript', async () => {
  setChatView('full');
  chat.history = [{ role: 'user', content: 'Run the tests.' }];
  chat.runs = [];
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  const row = appendStreamingAssistantRow(chat.id);
  const history = chat.history;
  let walks = 0;
  Object.defineProperty(chat, 'history', { configurable: true, get: () => { walks += 1; return history; } });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  // A phase change is structural: it walks on the next frame (and re-arms the 1s tick).
  row.streamStatus.setPhase('thinking');
  await settle();
  assert.ok(walks > 0, 'phase changes still sync the disclosure');

  walks = 0;
  for (let n = 1; n <= 5; n++) {
    row.streamStatus.setRuntimeDetail(`${n * 7} tokens`);
    row.streamStatus.setThinkingElapsed(n * 1000);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await settle();
  assert.equal(walks, 0, 'timer-driven status text never schedules a transcript walk');

  for (let i = 0; i < 30 && !/35 tokens/.test(mount.querySelector('.chat-work__activity').textContent); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.match(mount.querySelector('.chat-work__activity').textContent, /Thinking.*35 tokens/);
  row.streamStatus.dispose();
});

test('the live tick repaints the activity line without walking a long run', async () => {
  setChatView('full');
  chat.history = [{ role: 'user', content: 'Do the long task.' }];
  for (let i = 0; i < 40; i++) chat.history.push(...tool(`t${i}`, `src/f${i}.ts`));
  chat.runs = [];
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  await new Promise((resolve) => setTimeout(resolve, 350));
  const row = appendStreamingAssistantRow(chat.id);
  row.streamStatus.setPhase('thinking');
  await new Promise((resolve) => setTimeout(resolve, 60));

  const history = chat.history;
  let reads = 0;
  Object.defineProperty(chat, 'history', { configurable: true, get: () => { reads += 1; return history; } });
  const bubble = row.wrap.querySelector(':scope > .msg-bubble');
  bubble.classList.remove('msg-bubble--awaiting');
  bubble.textContent = 'Checking the last file now. Then done.';
  const activity = () => mount.querySelector('.chat-work__activity').textContent;
  for (let i = 0; i < 30 && !activity().startsWith('Checking'); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(activity(), 'Checking the last file now.');
  // One length check per tick; a full sync reads every message of the run.
  assert.ok(reads <= 2, `tick read history ${reads} times`);

  // New history means new work: the next tick falls back to a full sync.
  history.push({ role: 'assistant', content: '' });
  reads = 0;
  for (let i = 0; i < 30 && reads < history.length; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(reads >= history.length, `full sync after history grew (${reads} reads)`);
  row.streamStatus.dispose();
});

test('a growing managed turn compacts the loaded suffix and keeps late tool results on expansion', async () => {
  chat.chatCommandVersion = 1;
  chat.history = [{ role: 'user', content: 'Grow' },
    ...Array.from({ length: 20 }, (_, i) => tool(String(i), i + '.ts')).flat()];
  renderChatFromHistory(chat);
  assert.ok(Number(mount.dataset.historyStart) > 0);
  for (let i = 20; i < 55; i++) {
    const [call, result] = tool(String(i), i + '.ts');
    chat.history.push(call);
    renderChatFromHistory(chat);
    chat.history.push({ ...result, content: 'Late result ' + i });
    renderChatFromHistory(chat);
  }
  const range = mount.querySelector('.history-work-range');
  assert.ok(range);
  assert.ok(mount.querySelectorAll('.tool-call-msg').length < 24);
  mount.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -40 }));
  for (let i = 0; i < 60 && Number(mount.dataset.historyStart); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(mount.dataset.historyStart, '0');
  assert.equal(mount.querySelectorAll('[data-tool-call-id="0"]').length, 1);
  mount.querySelector('.chat-work').click();
  // Like search, request a specific off-screen page and inspect it when mounted.
  const { revealWorkIndex } = await import('../../src/ui/history-work-range.ts');
  let result;
  const observer = new win.MutationObserver(() => {
    const matches = mount.querySelectorAll('[data-tool-call-id="20"]');
    if (matches.length) result = Array.from(matches, row => row.textContent);
  });
  observer.observe(range, { childList: true, subtree: true });
  revealWorkIndex(mount, 41);
  for (let i = 0; i < 60 && !result; i++) await new Promise(resolve => setTimeout(resolve, 10));
  observer.disconnect();
  assert.equal(result?.length, 1);
  assert.match(result[0], /Late result 20/);
});

test('ordinary older turns page together, keep the latest answer and release detached pages', async () => {
  chat.history = Array.from({ length: 100 }, (_, i) => [
    { role: 'user', content: 'Question ' + i }, { role: 'assistant', content: 'Answer ' + i },
  ]).flat();
  renderChatFromHistory(chat);
  const range = mount.querySelector('.history-turn-range');
  assert.ok(range);
  assert.match(mount.textContent, /Answer 99/);
  for (let i = 0; i < 60 && !range.querySelector('.msg.user'); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(range.textContent, /Answer 0/);
  assert.ok(range.querySelectorAll('.msg.user').length < 20);
  mount.replaceChildren();
  disposeChatWorkView(mount);
  assert.equal(range.children.length, 0);
});

test('local round folding keeps the unfinished owner and removes settled tool nodes exactly once', async () => {
  const { compactLocalChatWork } = await import('../../src/ui/messages.ts');
  chat.history = [{ role: 'user', content: 'Local' },
    ...Array.from({ length: 23 }, (_, i) => tool(String(i), i + '.ts')).flat()];
  renderChatFromHistory(chat);
  mount.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -40 }));
  for (let i = 0; i < 60 && Number(mount.dataset.historyStart); i++) await new Promise(resolve => setTimeout(resolve, 10));
  for (const row of mount.querySelectorAll('.tool-call-msg')) delete row.dataset.historyIndex;
  chat.history.push(...tool('last', 'last.ts'), tool('unfinished', 'pending.ts')[0]);
  const pending = document.createElement('div');
  pending.className = 'tool-call-msg';
  pending.dataset.toolCallId = 'unfinished';
  mount.append(pending);
  compactLocalChatWork(chat, mount);
  assert.ok(pending.isConnected);
  assert.equal(mount.querySelectorAll(':scope > .history-work-range').length, 1);
  assert.equal(mount.querySelectorAll(':scope > .tool-call-msg').length, 1);
});

test('a drawn visual stays visible above the final reply and keeps its frame through later syncs', () => {
  const draw = (id, title) => [
    { role: 'assistant', content: '', tool_calls: [{ id, type: 'function',
      function: { name: 'show_visual', arguments: JSON.stringify({ title, html: '<svg></svg>' }) } }] },
    { role: 'tool', tool_call_id: id, content: JSON.stringify({ kind: 'chat-visual', version: 1, title }) },
  ];
  chat.history = [{ role: 'user', content: 'Draw it.' }, ...draw('v1', 'Flow'), ...draw('v2', 'Chart'),
    { role: 'assistant', content: 'Both are above.' }];
  renderChatFromHistory(chat);

  const visuals = [...mount.querySelectorAll(':scope > .chat-visual')];
  assert.deepEqual(visuals.map((node) => node.querySelector('iframe').title), ['Flow', 'Chart']);
  assert.ok(visuals.every((node) => !node.classList.contains('chat-work-hidden')));
  const final = mount.querySelector('.chat-turn-final');
  assert.ok(visuals[1].compareDocumentPosition(final) & win.Node.DOCUMENT_POSITION_FOLLOWING);

  mount.querySelector('.chat-work').click();
  installChatWorkView(mount, chat, () => false);
  assert.deepEqual([...mount.querySelectorAll(':scope > .chat-visual')], visuals);
});
