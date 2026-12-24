import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { initSessionsSchema } from '../../server/config/sessions-schema.js';
import { createChatRepository } from '../../server/chats/repository.js';
import { createChatPresentation } from '../../server/chats/presentation.js';
import { createChatTranscriptStore } from '../../server/chats/transcript-store.js';
import { createChatTaskRepository } from '../../server/chats/task-repository.js';
import { createChatPolicy } from '../../server/chats/policy.js';

function fixture(t, options = {}) {
  const db = new Database(':memory:'); db.pragma('foreign_keys=ON'); initSessionsSchema(db);
  const repository = createChatRepository({ db, now: options.now ?? (() => 1000) });
  for (const id of ['chat', 'sibling', 'foreign']) {
    repository.createChat({ id, name: id, workspacePath: 'C:/fixture', providerId: 'provider', modelId: 'model', modeId: 'build' });
    repository.ensureManagedChat(id, { projectId: id === 'foreign' ? 'other-project' : 'project' });
  }
  const presentation = createChatPresentation({ repository, now: () => 1000, flushMs: 5, ...options });
  t.after(() => { presentation.dispose(); db.close(); });
  function claim(id = 'execution', chatId = 'chat') {
    return repository.claimExecution({ chatId, executionId: id, ownerId: 'server-host' });
  }
  function settle(fence, status = 'completed', chatId = 'chat') {
    repository.updateExecution(fence.executionId, { status }, { fence }); repository.releaseLease(chatId, fence);
  }
  return { db, repository, presentation, claim, settle };
}
function notification(presentation, input, predicate = () => true) {
  let unsubscribe, timer;
  const promise = new Promise((resolve, reject) => {
    timer = setTimeout(() => { unsubscribe?.(); reject(new Error('Expected presentation notification')); }, 2000);
    unsubscribe = presentation.subscribe({ ...input, send: value => { if (predicate(value)) { clearTimeout(timer); resolve(value); } } });
  });
  return { promise, dispose: () => { clearTimeout(timer); unsubscribe?.(); } };
}

test('sidebar time changes only on a new completed final reply, including background summaries', t => {
  let now = 1000;
  const f = fixture(t, { now: () => now });
  // Simulate an existing managed chat from before sidebar timestamps.
  f.db.prepare("UPDATE chats SET meta_json=json_remove(meta_json,'$.sidebarActivityAt') WHERE id='chat'").run();
  const at = () => f.presentation.frame('chat', { history: false }).fields.sidebarActivityAt;
  const start = id => {
    const fence = f.claim(id);
    const store = createChatTranscriptStore({ repository: f.repository, chatId: 'chat', fence });
    const append = message => store.append('chat', message);
    append({ role: 'user', content: 'Go' });
    return { fence, append };
  };
  now = 2000;
  const { fence, append } = start('first');
  assert.equal(at(), 1000);
  append({ role: 'assistant', content: 'Looking', tool_calls: [{ id: 'call' }] });
  append({ role: 'tool', tool_call_id: 'call', content: 'Found' });
  append({ role: 'assistant', content: 'Intermediate prose' });
  f.repository.configureChat('chat', { name: 'Renamed' });
  assert.equal(at(), 1000);
  assert.equal(f.repository.getChat('chat').lastMessageAt, 2000);
  append({ role: 'assistant', content: 'Done' });
  assert.equal(at(), 1000);
  now = 3000;
  f.repository.updateExecution(fence.executionId, { status: 'completed' }, { fence });
  assert.equal(at(), 3000);
  now = 4000;
  f.settle(fence);
  assert.equal(at(), 3000);
  for (const status of ['stopped', 'failed', 'completed']) {
    const turn = start(status);
    turn.append({ role: 'assistant', content: 'Partial' });
    if (status === 'completed') turn.append({ role: 'assistant', content: 'Calling', tool_calls: [{ id: 'other' }] });
    f.settle(turn.fence, status);
    assert.equal(at(), 3000);
  }
  const next = start('next');
  const notices = [];
  f.presentation.subscribe({ projectId: 'project', chatId: 'sibling', send: value => notices.push(value) });
  assert.equal(notices.find(value => value.chatId === 'chat').fields.sidebarActivityAt, 3000);
  assert.equal(createChatRepository({ db: f.db }).getChat('chat').sidebarActivityAt, 3000);
  next.append({ role: 'assistant', content: 'Done again' });
  f.settle(next.fence);
  assert.equal(at(), 4000);
});

test('diagnostic timings do not schedule presentation frames or read transcript/activity', async t => {
  const f = fixture(t), frames = [];
  f.presentation.subscribe({ projectId: 'project', chatId: 'chat', send: value => frames.push(value) });
  frames.length = 0;
  f.repository.getActivity = () => { throw new Error('Timing read activity'); };
  f.repository.readTranscript = () => { throw new Error('Timing read transcript'); };
  for (let i = 0; i < 100; i++) f.presentation.onEvent({ chatId: 'chat', executionId: 'diagnostic',
    event: { type: 'runner_timing', stage: 'tool', durationMs: i } });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.deepEqual(frames, []);
});

test('archive configuration broadcasts metadata to all project viewers without reading history', async t => {
  const f = fixture(t), own = [], sibling = [], foreign = [];
  f.presentation.subscribe({ projectId: 'project', chatId: 'chat', send: value => own.push(value) });
  f.presentation.subscribe({ projectId: 'project', chatId: 'sibling', send: value => sibling.push(value) });
  f.presentation.subscribe({ projectId: 'other-project', send: value => foreign.push(value) });
  own.length = sibling.length = foreign.length = 0;
  f.repository.readTranscript = () => { throw new Error('Archive must not read history'); };
  f.repository.configureChat('chat', { archived: true });
  f.presentation.onServiceEvent({ type: 'configuration', chatId: 'chat' });
  await new Promise(resolve => setTimeout(resolve, 15));
  for (const messages of [own, sibling]) {
    assert.equal(messages.length, 1);
    assert.equal(messages[0].kind, 'chat-changed');
    assert.equal(messages[0].fields.archivedAt, 1000);
    assert.equal(messages[0].frame, undefined);
    assert.equal(messages[0].history, undefined);
  }
  assert.deepEqual(foreign, []);
});

test('raw renderer approvals publish scoped request attention and reconnect without claiming or replacing its history', t => {
  const f = fixture(t);
  f.db.prepare('DELETE FROM chat_conversation_state WHERE chat_id=?').run('chat');
  const payload = { version: 1, requestId: 'raw-request', chatId: 'chat', executionId: 'raw-execution', toolCallId: 'call',
    kind: 'approval', state: 'pending', createdAt: 1, title: 'Approve coordination', presentation: { arguments: 'PRIVATE_ARGUMENTS' } };
  f.db.prepare('INSERT INTO chat_requests(request_id,chat_id,execution_id,state,payload_json,updated_at) VALUES(?,?,?,?,?,?)')
    .run(payload.requestId, payload.chatId, payload.executionId, 'pending', JSON.stringify(payload), 1);
  const own = [], other = [];
  f.presentation.subscribe({ projectId: 'project', chatId: 'chat', send: value => own.push(value) });
  f.presentation.subscribe({ projectId: 'other-project', send: value => other.push(value) });
  own.length = 0; other.length = 0;
  f.presentation.externalRequestChanged({ chatId: 'chat', projectId: 'project' });
  assert.equal(own.length, 1); assert.equal(other.length, 0);
  assert.equal(own[0].baseline, undefined, 'a newly opened raw approval is a live transition');
  assert.deepEqual(own[0].fields, { agentRequestSummary: [{ requestId: 'raw-request', kind: 'approval' }] });
  assert.equal(JSON.stringify(own).includes('PRIVATE_ARGUMENTS'), false);
  assert.equal(own[0].frame, undefined);
  assert.equal(f.repository.getChat('chat').chatCommandVersion, undefined);
  const reconnected = [];
  f.presentation.subscribe({ projectId: 'project', chatId: 'chat', send: value => reconnected.push(value) });
  assert.equal(reconnected[0].baseline, true, 'reconnection replays its current state silently');
  assert.equal(reconnected.filter(value => value.chatId === 'chat').length, 1);
  f.repository.settleRequest('raw-request', { state: 'cancelled', settledAt: 1000 });
  f.presentation.externalRequestChanged({ chatId: 'chat', projectId: 'project' });
  assert.deepEqual(own.at(-1).fields.agentRequestSummary, []);
  const later = [];
  f.presentation.subscribe({ projectId: 'project', chatId: 'chat', send: value => later.push(value) });
  assert.equal(later.some(value => value.chatId === 'chat'), false);
});

test('presentation selects the latest execution and transmits a bounded canonical tail without private profile bodies', t => {
  const f = fixture(t);
  const old = f.claim('older-execution');
  for (let index = 0; index < 25; index += 1) {
    f.repository.appendMessage('chat', { role: index % 2 ? 'assistant' : 'user', content: 'Canonical row ' + index },
      { fence: old, messageId: 'row-' + index });
  }
  f.settle(old);
  f.repository.saveProfile('chat', { profileId: 'private-profile', profileVersion: 1, snapshot: { prompt: 'PRIVATE_SYSTEM_PROMPT' } });
  const latest = f.claim('latest-execution');
  f.repository.readTranscript = () => { throw Error('Publishing a tail must not hydrate the entire conversation'); };
  const frame = f.presentation.frame('chat');
  assert.equal(frame.fields.agentExecution.executionId, latest.executionId);
  assert.equal(frame.running, true);
  assert.deepEqual({ start: frame.history.start, length: frame.history.length, count: frame.history.messages.length }, { start: 5, length: 25, count: 20 });
  assert.equal(frame.history.messages[0].content, 'Canonical row 5');
  assert.equal(frame.history.messages.at(-1).content, 'Canonical row 24');
  assert.equal(JSON.stringify(frame).includes('PRIVATE_SYSTEM_PROMPT'), false);
  assert.equal(frame.fields.profileReference.profileVersion, 1);
  assert.equal(f.presentation.frame('chat', { history: false }).history, undefined);
});

test('active frames distinguish next-message model controls from captured work and expose only the saved authority ceiling', t => {
  const f = fixture(t), selection = { providerId: 'provider', modelId: 'next', options: { reasoningEffort: 'high', thinkingMode: 'on', thinkingBudgetTokens: 2048 } };
  const captured = { providerId: 'provider', modelId: 'running', options: { reasoningEffort: 'low' } };
  const policy = createChatPolicy({ modeId: 'plan', workspaceIds: ['workspace'], toolPermissions: { read_file: 'full', save_file: 'ask' },
    toolEffects: { read_file: 'read', save_file: 'file-write' }, fileWriteScope: 'plans', filesystemAccess: 'workspace', shellSandboxMode: 'require' });
  f.repository.saveProfile('chat', { profileId: 'profile', profileVersion: 1, snapshot: { modelSelection: selection, policy,
    prompt: { system: 'PRIVATE_PROMPT', config: { privateValue: 'PRIVATE_CONFIG' } } } });
  f.repository.claimExecution({ chatId: 'chat', executionId: 'captured-execution', ownerId: 'server-host', captured: { modelSelection: captured } });
  f.repository.admitCommand({ version: 1, chatId: 'chat', commandId: 'saved-queue', kind: 'send', requestedAt: 1, message: 'Queued', modelSelection: captured,
    provenance: { version: 1, actor: 'human', source: 'composer', kind: 'human_message' } }, { producerId: 'human', requestKey: 'saved-queue' });
  const frame = f.presentation.frame('chat');
  assert.deepEqual(frame.fields.agentModelSelection, selection);
  assert.deepEqual(frame.fields.agentExecution.modelSelection, captured);
  assert.deepEqual(frame.fields.pendingMessageQueue[0].modelSelection, captured);
  assert.equal(frame.fields.reasoningEffort, 'high'); assert.equal(frame.fields.thinkingMode, 'on');
  assert.deepEqual(frame.fields.agentAuthority, { modeId: policy.modeId, filesystemAccess: policy.filesystemAccess,
    fileWriteScope: policy.fileWriteScope, shellSandboxMode: 'require', toolPermissions: { ...policy.toolPermissions } });
  assert.equal(frame.fields.agentAuthority.workspaceIds, undefined);
  assert.equal(JSON.stringify(frame).includes('PRIVATE_'), false);
});

test('pending input exposes attribution and the leading message attachments without persisting a transcript row', t => {
  const f = fixture(t);
  const provenance = { version: 1, actor: 'human', source: 'composer', kind: 'human_message' };
  const images = [{ name: 'example.png', dataUrl: 'data:image/png;base64,AAAA' }];
  const issue = { id: 'MIN-1', title: 'Fix chat', type: 'bug', status: 'ready', priority: 'medium', labels: [] };
  const codeMap = { question: 'Inspect chat', title: 'Chat', kind: 'question', path: 'src/chat' };
  for (const commandId of ['first-input', 'follow-up']) {
    f.repository.admitCommand({ version: 1, chatId: 'chat', commandId, kind: 'send', requestedAt: 1,
      message: 'Inspect chat\n[image: example.png]', provenance, images, intent: { version: 1, issue, codeMap, suppressUserEcho: true } },
    { producerId: 'human', requestKey: commandId });
  }
  const [first, followup] = f.presentation.frame('chat').fields.pendingMessageQueue;
  assert.deepEqual(first.provenance, provenance);
  assert.deepEqual(first.images, images);
  assert.deepEqual(first.issue, issue);
  assert.deepEqual(first.codeMap, codeMap);
  assert.equal(first.hiddenFromTranscript, true);
  assert.equal(followup.images, undefined, 'queued attachments are not retransmitted until that input leads the queue');
  assert.equal(followup.issue, undefined);
  assert.deepEqual(followup.provenance, provenance);
  assert.equal(f.repository.readTranscript('chat').messages.length, 0);
});

test('all pending steering images are available to normal transcript bubbles, even behind queued work', t => {
  const f = fixture(t);
  const provenance = { version: 1, actor: 'human', source: 'composer', kind: 'human_message' };
  const images = [{ name: 'screen.png', dataUrl: 'data:image/png;base64,YWJjZA==' }];
  for (const [commandId, kind] of [['later-work', 'send'], ['correction-one', 'steer'], ['correction-two', 'steer']]) {
    f.repository.admitCommand({ version: 1, chatId: 'chat', commandId, kind, requestedAt: 1,
      message: commandId, provenance, images }, { producerId: 'human', requestKey: commandId });
  }
  const pending = f.presentation.frame('chat').fields.pendingMessageQueue;
  assert.deepEqual(pending.filter(item => item.kind === 'steer').map(item => item.images), [images, images]);
  assert.equal(f.repository.readTranscript('chat').messages.length, 0);
});

test('live token bursts are coalesced for scoped observers and never become canonical transcript rows', async t => {
  const f = fixture(t), fence = f.claim(), focused = [], summaries = [], foreign = [];
  f.presentation.subscribe({ projectId: 'project', chatId: 'chat', send: value => focused.push(value) });
  f.presentation.subscribe({ projectId: 'project', send: value => summaries.push(value) });
  f.presentation.subscribe({ projectId: 'other-project', chatId: 'chat', send: value => foreign.push(value) });
  const initialChanges = f.db.prepare('SELECT total_changes() AS count').get().count;
  const delivered = notification(f.presentation, { projectId: 'project', chatId: 'chat' }, value => Boolean(value.frame?.live));
  f.presentation.onEvent({ chatId: 'chat', executionId: fence.executionId, event: { type: 'round_start' } });
  for (let index = 1; index <= 100; index += 1) {
    f.presentation.onEvent({ chatId: 'chat', executionId: fence.executionId, event: { type: 'delta', text: 'Tokens ' + index } });
  }
  const frame = (await delivered.promise).frame; delivered.dispose();
  assert.equal(frame.live.lastDelta, 'Tokens 100');
  assert.equal(focused.length, 2);
  assert.equal(summaries.length, 2);
  assert.equal(summaries[0].kind, 'chat-changed');
  assert.equal(JSON.stringify(summaries).includes('Tokens'), false);
  assert.equal(foreign.length, 0);
  assert.equal(f.repository.readTranscript('chat').messages.length, 0);
  assert.equal(f.db.prepare('SELECT total_changes() AS count').get().count, initialChanges);
  const liveOnly = notification(f.presentation, { projectId: 'project', chatId: 'chat' },
    value => value.frame?.live?.lastDelta === 'Final live text');
  const beforeSummaries = summaries.length;
  const originals = Object.fromEntries(['getChat', 'readTranscript', 'listCommands', 'listRequests'].map(name => [name, f.repository[name]]));
  for (const name of Object.keys(originals)) f.repository[name] = () => { throw new Error('Live-only frames cannot read ' + name); };
  f.presentation.onEvent({ chatId: 'chat', executionId: fence.executionId, event: { type: 'delta', text: 'Final live text' } });
  const liveFrame = (await liveOnly.promise).frame;
  assert.equal(liveFrame.history, undefined); assert.equal(liveFrame.fields, undefined);
  assert.equal(summaries.length, beforeSummaries);
  Object.assign(f.repository, originals); liveOnly.dispose();
});

test('argument generation, pending approval and actual dispatch have separate live states', t => {
  const f = fixture(t), fence = f.claim();
  const event = value => f.presentation.onEvent({ chatId: 'chat', executionId: fence.executionId, event: value });
  const live = () => f.presentation.frame('chat').live;
  event({ type: 'round_start' });
  event({ type: 'tool_streaming', name: 'save_file', argumentChars: 750, fileName: 'test.txt' });
  assert.deepEqual(live().toolProgress, { stage: 'preparing', argumentChars: 750, fileName: 'test.txt' });
  event({ type: 'tool_call', name: 'save_file', arguments: { content: 'private' } });
  assert.equal(live().toolProgress.stage, 'pending');
  assert.ok(!JSON.stringify(live()).includes('private'));
  event({ type: 'tool_dispatch', name: 'save_file' });
  assert.equal(live().toolProgress.stage, 'running');
  event({ type: 'tool_result', name: 'save_file' });
  assert.equal(live().toolProgress, undefined);
  assert.equal(live().currentTool, null);
});

test('running tools drop the saved round prose and thinking from the live frame and stamp the call', t => {
  const f = fixture(t), fence = f.claim();
  const event = value => f.presentation.onEvent({ chatId: 'chat', executionId: fence.executionId, event: value });
  const live = () => f.presentation.frame('chat').live;
  event({ type: 'round_start' });
  event({ type: 'phase', phase: 'thinking' });
  event({ type: 'thinking', text: 'Run the suites next.' });
  event({ type: 'delta', text: 'tsc passes. Next I will run the UI suites:' });
  event({ type: 'tool_call', id: 'call-1', name: 'execute_command' });
  assert.equal(live().lastDelta, 'tsc passes. Next I will run the UI suites:', 'the message is not saved until dispatch');
  event({ type: 'tool_dispatch', id: 'call-1', name: 'execute_command' });
  assert.equal(live().lastDelta, '');
  assert.equal(live().lastThinking, '');
  assert.equal(live().phase, 'tools');
  assert.equal(live().currentTool, 'execute_command');
  assert.deepEqual(live().toolProgress, { stage: 'running', startedAt: 1000, toolCallId: 'call-1' });
  event({ type: 'tool_result', id: 'call-1', name: 'execute_command' });
  assert.equal(live().phase, 'tools', 'no stale "Thinking" between the result and the next round');
  event({ type: 'round_end', text: 'tsc passes.', toolCallCount: 1 });
  assert.equal(live(), null);
});

test('dispatch and each tool result publish the saved round with the live frame that drops its prose', async t => {
  const f = fixture(t), fence = f.claim();
  const event = value => f.presentation.onEvent({ chatId: 'chat', executionId: fence.executionId, event: value });
  f.presentation.subscribe({ projectId: 'project', chatId: 'chat', send: () => {} });
  event({ type: 'round_start' });
  event({ type: 'delta', text: 'Reading the file first.' });
  event({ type: 'tool_call', id: 'call-1', name: 'read_file' });
  await new Promise(resolve => setTimeout(resolve, 20)); // the round-start frame has gone out
  f.repository.appendMessage('chat', { role: 'assistant', content: 'Reading the file first.',
    tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }, { fence, messageId: 'round' });
  const dispatched = notification(f.presentation, { projectId: 'project', chatId: 'chat' }, value => value.frame?.live?.phase === 'tools');
  event({ type: 'tool_dispatch', id: 'call-1', name: 'read_file' });
  const frame = (await dispatched.promise).frame; dispatched.dispose();
  assert.equal(frame.live.lastDelta, '');
  assert.equal(frame.history.messages.at(-1).content, 'Reading the file first.', 'the saved round replaces the dropped live prose');
  await new Promise(resolve => setTimeout(resolve, 20));
  f.repository.appendMessage('chat', { role: 'tool', tool_call_id: 'call-1', content: 'file body' }, { fence, messageId: 'result' });
  const settled = notification(f.presentation, { projectId: 'project', chatId: 'chat' }, value => value.frame?.history?.messages.at(-1)?.role === 'tool');
  event({ type: 'tool_result', id: 'call-1', name: 'read_file' });
  assert.equal((await settled.promise).frame.history.messages.at(-1).content, 'file body');
  settled.dispose();
});

test('a round queued behind busy CLI slots says so until the CLI starts', t => {
  const f = fixture(t), fence = f.claim();
  const event = value => f.presentation.onEvent({ chatId: 'chat', executionId: fence.executionId, event: value });
  const live = () => f.presentation.frame('chat').live;
  event({ type: 'round_start' });
  event({ type: 'phase', phase: 'waiting_for_capacity', capacity: { cli: 'Claude', limit: 5, ahead: 2 } });
  assert.equal(live().phase, 'waiting_for_capacity');
  assert.deepEqual(live().capacity, { cli: 'Claude', limit: 5, ahead: 2 });
  event({ type: 'phase', phase: 'generating' });
  assert.equal(live().phase, 'generating');
  assert.equal(live().capacity, undefined);
});

  test('a parallel tool finishing leaves the other running call visible', t => {
    const f = fixture(t), fence = f.claim();
    const send = event => f.presentation.onEvent({ chatId: 'chat', executionId: fence.executionId, event });
    send({ type: 'round_start' });
    send({ type: 'tool_dispatch', id: 'a', name: 'read_file' });
    send({ type: 'tool_dispatch', id: 'b', name: 'grep' });
    send({ type: 'tool_result', id: 'b' });
    assert.equal(f.presentation.frame('chat').live.currentTool, 'read_file');
    send({ type: 'response_restart' });
    assert.equal(f.presentation.frame('chat').live.currentTool, null);
  });

  test('coalesced model rounds keep their activity after the transcript row closes', async t => {
  const f = fixture(t), fence = f.claim();
  const event = value => f.presentation.onEvent({ chatId: 'chat', executionId: fence.executionId, event: value });
  const delivered = notification(f.presentation, { projectId: 'project', chatId: 'chat' }, value => !value.baseline);
  event({ type: 'round_start' });
  event({ type: 'phase', phase: 'thinking' });
  event({ type: 'thinking', text: 'Check the file.' });
  event({ type: 'round_end', reasoning: 'Check the file.', toolCallCount: 1 });
  const frame = (await delivered.promise).frame;
  delivered.dispose();
  assert.equal(frame.live, null);
  assert.equal(frame.completedModelRounds, 1);
  event({ type: 'round_start' });
  const nextRound = f.presentation.frame('chat');
  assert.equal(nextRound.live.phase, 'generating');
  assert.equal(nextRound.completedModelRounds, 1);
  f.settle(fence);
  assert.equal(f.presentation.frame('chat').completedModelRounds, undefined);
});

test('paused and stopping executions carry explicit activity without a generating spinner or stale live prose', t => {
  const f = fixture(t), fence = f.claim();
  const event = value => f.presentation.onEvent({ chatId: 'chat', executionId: fence.executionId, event: value });
  event({ type: 'round_start' }); event({ type: 'delta', text: 'Previously generating' });
  for (const status of ['waiting', 'waiting_for_model', 'waiting_for_agents', 'waiting_for_input', 'waiting_for_approval', 'waiting_for_host', 'stopping', 'recovery_required']) {
    f.repository.updateExecution(fence.executionId, { status }, { fence });
    const frame = f.presentation.frame('chat');
    assert.equal(frame.fields.agentExecution.status, status);
    assert.equal(frame.running, false, status);
    assert.equal(frame.live, null, status);
    assert.equal(frame.fields.turnError, status === 'recovery_required');
  }
});

test('late events and terminal notifications from an old execution cannot overwrite or clear the current stream', t => {
  const f = fixture(t), older = f.claim('older');
  f.presentation.onEvent({ chatId: 'chat', executionId: older.executionId, event: { type: 'round_start' } });
  f.presentation.onEvent({ chatId: 'chat', executionId: older.executionId, event: { type: 'delta', text: 'Old stream' } });
  f.settle(older);
  const latest = f.claim('latest');
  assert.equal(f.presentation.frame('chat').live, null);
  f.presentation.onEvent({ chatId: 'chat', executionId: latest.executionId, event: { type: 'round_start' } });
  f.presentation.onEvent({ chatId: 'chat', executionId: latest.executionId, event: { type: 'delta', text: 'Current stream' } });
  f.presentation.onEvent({ chatId: 'chat', executionId: older.executionId, event: { type: 'delta', text: 'Late stale stream' } });
  assert.equal(f.presentation.frame('chat').live.lastDelta, 'Current stream');
  f.presentation.onServiceEvent({ type: 'execution', chatId: 'chat', executionId: older.executionId, status: 'completed' });
  assert.equal(f.presentation.frame('chat').live.lastDelta, 'Current stream');
});

test('each pending human request and held command remains independently visible with its stable identity', t => {
  const f = fixture(t), fence = f.claim();
  for (const [requestId, kind] of [['first-question', 'question'], ['second-approval', 'approval']]) {
    f.repository.saveRequest({ version: 1, requestId, kind, chatId: 'chat', executionId: fence.executionId,
      toolCallId: requestId, title: requestId, presentation: {}, createdAt: 1000, state: 'pending' }, { fence });
  }
  const provenance = { version: 1, actor: 'human', source: 'composer', kind: 'human_message' };
  f.repository.admitCommand({ version: 1, commandId: 'queued-input', chatId: 'chat', kind: 'send', message: 'Queued work',
    requestedAt: 1000, provenance }, { producerId: 'human', requestKey: 'queued' });
  f.repository.holdQueuedCommands('chat');
  const frame = f.presentation.frame('chat');
  assert.deepEqual(frame.fields.agentRequests.map(row => row.requestId).sort(), ['first-question', 'second-approval']);
  assert.equal(frame.fields.pendingMessageQueue[0].id, 'queued-input');
  assert.equal(frame.fields.pendingMessageQueue[0].held, true);
  assert.equal(frame.fields.pendingMessageQueue[0].commandRevision, 1);
});

test('project activity includes queued work before its execution is created', t => {
  const f = fixture(t);
  const provenance = { version: 1, actor: 'human', source: 'composer', kind: 'human_message' };
  f.repository.admitCommand({ version: 1, commandId: 'early-input', chatId: 'chat', kind: 'send', message: 'Investigate',
    requestedAt: 1000, provenance }, { producerId: 'human', requestKey: 'queued' });
  assert.ok(f.repository.listActiveChatIds({ projectId: 'project' }).includes('chat'));
});

test('initial project activity replay is bounded, lightweight and ignores an older active-looking execution', t => {
  const f = fixture(t);
  for (let index = 0; index < 105; index += 1) {
    const chatId = 'active-' + String(index).padStart(3, '0');
    f.repository.createChat({ id: chatId, name: chatId, workspacePath: 'C:/fixture', providerId: 'provider', modelId: 'model', modeId: 'build' });
    f.repository.ensureManagedChat(chatId, { projectId: 'project' });
    f.repository.createExecution({ chatId, executionId: 'active-execution-' + index, captured: { prompt: 'PRIVATE_PROFILE' } });
  }
  f.repository.createExecution({ chatId: 'chat', executionId: 'stale-queued' });
  const latest = f.claim('newer-completed'); f.settle(latest);
  const attention = f.claim('attention', 'sibling');
  f.repository.saveRequest({ version: 1, requestId: 'attention-question', kind: 'question', chatId: 'sibling',
    executionId: attention.executionId, toolCallId: 'question', title: 'PRIVATE_QUESTION_BODY', presentation: { question: 'PRIVATE_QUESTION_BODY' },
    createdAt: 1000, state: 'pending' }, { fence: attention });
  const all = [], foreign = [];
  f.presentation.subscribe({ projectId: 'project', send: value => all.push(value) });
  f.presentation.subscribe({ projectId: 'other-project', send: value => foreign.push(value) });
  assert.equal(all.length, 100); assert.equal(foreign.length, 0);
  assert.ok(all.every(value => value.kind === 'chat-changed' && value.fields && !value.history && !value.frame));
  assert.equal(all.some(value => value.chatId === 'chat'), false);
  assert.equal(JSON.stringify(all).includes('PRIVATE_PROFILE'), false);
  assert.equal(JSON.stringify(all).includes('PRIVATE_QUESTION_BODY'), false);
  assert.deepEqual(all.find(value => value.chatId === 'sibling').fields.agentRequestSummary,
    [{ requestId: 'attention-question', kind: 'question' }]);
  assert.deepEqual(f.repository.listActiveChatIds({ projectId: 'project', limit: 1 }), ['sibling']);
  assert.throws(() => f.repository.listActiveChatIds({ projectId: 'project', limit: 101 }), error => error.code === 'invalid_request');
});

test('unresolved current-epoch tasks project separate attention after the parent turn ends and never fabricate a live spinner', t => {
  let now = 1000;
  const f = fixture(t, { now: () => now }), fence = f.claim();
  const tasks = createChatTaskRepository({ repository: f.repository });
  for (const runId of ['child-one', 'child-two']) tasks.ensureSubscription({ runId, policy: { version: 1, kind: 'wake_delegator',
    recipientChatId: 'chat', subscriptionId: 'wake-' + runId, cancellationEpoch: 0 } });
  now = 2000;
  createChatTranscriptStore({ chatId: 'chat', fence, repository: f.repository })
    .append('chat', { role: 'assistant', content: 'Waiting for the agents.' });
  f.settle(fence);
  const frame = f.presentation.frame('chat');
  assert.equal(frame.fields.sidebarActivityAt, 1000);
  assert.equal(frame.fields.agentExecution.status, 'completed');
  assert.equal(frame.running, false);
  assert.deepEqual(frame.fields.agentTaskAttention, { status: 'waiting_for_agents', pendingCount: 2 });
  const notices = [];
  f.presentation.subscribe({ projectId: 'project', send: value => notices.push(value) });
  assert.deepEqual(notices[0].fields.agentTaskAttention, frame.fields.agentTaskAttention);
  f.repository.advanceCancellationEpoch('chat');
  assert.equal(f.presentation.frame('chat').fields.agentTaskAttention, null);
});

test('an embedded frame subscription omits duplicate project baselines and notices', async t => {
  const f = fixture(t), received = [];
  f.claim('other', 'sibling');
  f.claim();
  f.presentation.subscribe({ projectId: 'project', chatId: 'chat', framesOnly: true, send: event => received.push(event) });
  f.presentation.onServiceEvent({ type: 'configuration', chatId: 'sibling' });
  f.presentation.onEvent({ chatId: 'chat', executionId: 'execution', event: { type: 'round_start' } });
  f.presentation.onEvent({ chatId: 'chat', executionId: 'execution', event: { type: 'delta', text: 'visible' } });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(received.length >= 2);
  assert.ok(received.every(event => event.kind === 'frame' && event.frame.chatId === 'chat'));
  assert.equal(received.at(-1).frame.live.lastDelta, 'visible');
});

test('prompt progress is live only until the round produces output', t => {
  const f = fixture(t), fence = f.claim();
  const send = event => f.presentation.onEvent({ chatId: 'chat', executionId: fence.executionId, event });
  const live = () => f.presentation.frame('chat', { metadata: false, history: false }).live;
  const progress = { total: 11700, cache: 0, processed: 6200, time_ms: 1 };
  send({ type: 'round_start', index: 0 });
  assert.equal(live().promptProgress, undefined);
  send({ type: 'stream_meta', runtime: { prompt_progress: progress } });
  assert.deepEqual(live().promptProgress, progress);
  send({ type: 'delta', text: 'Hi' });
  assert.equal(live().promptProgress, undefined);
  send({ type: 'round_start', index: 1 });
  assert.equal(live().promptProgress, undefined);
});

test('context ticks reach mounted viewers without writing activity, replaying history or leaking between rounds', t => {
  const f = fixture(t), fence = f.claim();
  const send = event => f.presentation.onEvent({ chatId: 'chat', executionId: fence.executionId, event });
  const frame = () => f.presentation.frame('chat', { metadata: false, history: false });
  const before = f.db.prepare('SELECT total_changes() AS count').get().count;
  send({ type: 'round_start', index: 0 });
  const contextUsage = { used: 1380, limit: 8192, isEstimate: false, compressAtTokens: 6670 };
  send({ type: 'stream_meta', contextUsage, usage: { total_tokens: 9999 } });
  assert.deepEqual(frame().live.contextUsage, contextUsage);
  assert.equal(frame().live.usage, undefined);
  assert.equal(frame().history, undefined);
  assert.equal(frame().fields, undefined);
  send({ type: 'tool_dispatch', id: 't', name: 'read_file' });
  assert.deepEqual(frame().live.contextUsage, contextUsage);
  send({ type: 'response_restart' });
  assert.equal(frame().live.contextUsage, undefined);
  send({ type: 'stream_meta', contextUsage });
  send({ type: 'round_end', toolCallCount: 1 });
  assert.equal(frame().live, null);
  send({ type: 'round_start', index: 1 });
  assert.equal(frame().live.contextUsage, undefined);
  assert.equal(f.db.prepare('SELECT total_changes() AS count').get().count, before);
});
