import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, before, after } from 'node:test';
import { createProductionRuntimeTestEnvironment } from './production-runtime-fixture.mjs';

let environment, tools, exchange, pathKey;
before(async () => {
  environment = await createProductionRuntimeTestEnvironment();
  tools = await import('../../server/chats/tools.js');
  ({ normalizeWorkspacePathKey: pathKey } = await import('../../server/workspace/safe-path.js'));
  exchange = await import('../../server/computers/lead-exchange.js');
});
after(async () => { await environment?.dispose(); });

const LAPTOP = 'a'.repeat(24), STUDIO = 'b'.repeat(24), KEY = 'github.com/acme/app';
const tool = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const lastUser = body => { const { content } = body.messages.filter(row => row.role === 'user').at(-1); return typeof content === 'string' ? content : JSON.stringify(content); };
/** The person's words; the turn's own context may surround them. */
const assigned = text => /\bAssign\b/.test(text);
const outputs = body => body.messages.slice(body.messages.findLastIndex(row => row.role === 'user') + 1).filter(row => row.role === 'tool').map(row => row.content);
const loadSkill = async id => ({ body: `Workflow skill: ${id}`, access: id === 'lead' ? 'lead' : null });
const until = async (check, label, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error('Timed out waiting for ' + label);
};
const TOOLS = ['chat_create', 'chat_list', 'chat_send', 'chat_read', 'chat_wait', 'chat_stop', 'ask_question'];

/** Windows gives one folder several spellings: slashes, case and short names. */
const sameFolder = (a, b) => pathKey(a) === pathKey(b);

/** Two real runtimes. The laptop connected to the studio, so only the laptop can start a request. */
async function pair(t, { laptop = () => 'Done.', studio = () => 'Done.', chats = { first: {}, second: {} }, level = 'full', worker = 'b' } = {}) {
  const wire = { up: true }, sides = {}, renamed = {};
  async function side(id, name, respond) {
    const host = {
      self: () => ({ id, name }), onChange() {},
      listProjects: async () => sides[id] ? [{ path: sides[id].workspace, name: 'app', remote: KEY }] : [],
      keyFor: async workspace => sides[id] && sameFolder(workspace, sides[id].workspace) ? KEY : '',
      nameFor: async other => renamed[`${id}>${other}`] ?? '',
      canReach: async other => id === LAPTOP && other === STUDIO, isGuest: other => id === STUDIO && other === LAPTOP,
      listReachable: async () => id === LAPTOP ? [STUDIO] : [],
      async post(other, frame, { signal }) {
        if (!wire.up) throw new Error('offline');
        const reply = await Promise.race([exchange.answerLeadExchange(sides[other].runtime.leadSharing, id, structuredClone(frame), { signal, holdMs: 2000 }),
          new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); })]);
        if (!wire.up) throw new Error('offline');
        return structuredClone(reply);
      },
    };
    sides[id] = await environment.fixture(t, { chats, loadSkill, toolNames: TOOLS, respond, install: async runtime => tools.installChatTools(runtime),
      runtimeOptions: { leadHost: host },
      prepareWorkspace(cwd) {
        execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
        execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'base'], { cwd });
      } });
    sides[id].settings.meta.toolSecurity.permissionLevel = level;
    const f = sides[id];
    f.lead = (chatId, body = {}) => f.request(`/api/chats/${chatId}/lead`, { clientRequestId: `lead-${Math.random().toString(36).slice(2)}`, ...body });
    f.say = (chatId, text) => f.request(`/api/chats/${chatId}/commands`, { action: 'send', text, clientRequestId: `say-${Math.random().toString(36).slice(2)}` });
    f.status = async chatId => (await f.request(`/api/chats/${chatId}/lead`)).body;
    f.replies = chatId => (f.repository.readTranscript(chatId)?.messages ?? []).filter(row => row.role === 'assistant').map(row => row.content);
    return f;
  }
  const a = await side(LAPTOP, 'Laptop', laptop), b = await side(STUDIO, 'Studio', studio);
  // The Lead's provider does not exist on the other computer, which then uses its own last model.
  await writeFile(path.join(environment.root, 'home', 'default-model.json'), JSON.stringify({ value: `${(worker === 'a' ? a : b).providerId}\u001fmodel` }));
  return { a, b, wire, renamed,
    async share(on = true) {
      await a.runtime.leadSharing.setShared(STUDIO, on, 'Studio');
      await a.runtime.leadExchange.check();
      await until(() => b.runtime.leadSharing.isOn(LAPTOP) === on && !a.runtime.leadSharing.shares().some(row => row.toldRevision !== row.revision), 'both sides to know');
    } };
}
const startTurn = args => body => {
  const text = lastUser(body);
  if (assigned(text) && !outputs(body).length) return [tool('chat_create', { title: 'Check it', requires_edits: false, message: 'Look into the export', ...args }, 'create')];
  return text.includes('[Updates from chats') ? 'Reported.' : 'Assigned.';
};

for (const [from, to, name] of [['a', 'b', 'Studio'], ['b', 'a', 'Laptop']]) {
  test(`the Lead starts a chat on ${name}, hears back, reads it and follows up`, { timeout: 30_000 }, async t => {
    let wake, read, child, contextLine;
    const leadSide = body => {
      const text = lastUser(body), done = outputs(body);
      if (text.includes('[Updates from chats')) {
        wake ??= text;
        if (text.includes('follow-up done') || !text.includes('The export works')) return 'Reported.';
        if (!done.length) return [tool('chat_read', { chat_id: child }, 'read')];
        if (done.length === 1) { read = JSON.parse(done[0]); return [tool('chat_send', { chat_id: child, message: 'Now check the import', requires_edits: false }, 'follow')]; }
        return 'Reported.';
      }
      if (done.length) { child = JSON.parse(done[0]).chat_id; return 'Assigned.'; }
      contextLine = JSON.stringify(body.messages);
      return [tool('chat_create', { title: 'Check export', requires_edits: true, message: 'Look into the export', computer: name.toLowerCase() }, 'create')];
    };
    const workerSide = body => lastUser(body).includes('Now check the import') ? 'follow-up done' : 'The export works.';
    const p = await pair(t, from === 'a' ? { laptop: leadSide, studio: workerSide } : { laptop: workerSide, studio: leadSide, worker: 'a' });
    const lead = p[from], worker = p[to];
    await p.share();
    assert.equal((await lead.lead('first')).status, 201);
    await lead.runtime.leadExchange.check();
    await until(() => worker.runtime.leadSharing.overview().leads.length, 'the other computer to know the Lead');
    await lead.say('first', 'Assign');
    await until(() => child && worker.replies(child).includes('follow-up done'), 'the follow-up');
    assert.match(contextLine, new RegExp(`${name}: online`));
    assert.match(wake, new RegExp(`"computer":"${name}"`));
    assert.equal(read.messages.at(-1).content, 'The export works.');
    const chat = worker.repository.getChat(child);
    assert.equal(chat.name, 'Check export');
    assert.ok(chat.worktreeRoot, 'edits get their own checkout');
    assert.deepEqual(chat.leadElsewhere, { computerId: from === 'a' ? LAPTOP : STUDIO, name: from === 'a' ? 'Laptop' : 'Studio', chatId: 'first' });
    const status = await until(async () => { const value = await lead.status('first'); return value.chats[0]?.state === 'ready' && value; }, 'the list');
    assert.equal(status.chats[0].computer.name, name);
    assert.equal((await worker.lead('second')).status, 400, 'a second Lead cannot start while the main one is elsewhere');
  });
}

test('work for an offline computer waits, starts once and is reported', { timeout: 30_000 }, async t => {
  let receipt;
  const respond = startTurn({ computer: 'Studio' });
  const p = await pair(t, { laptop: body => { if (outputs(body).length && assigned(lastUser(body))) receipt = JSON.parse(outputs(body)[0]); return respond(body); } });
  await p.share();
  await p.a.lead('first');
  await p.a.runtime.leadExchange.check();
  await until(() => p.b.runtime.leadSharing.overview().leads.length, 'the main Lead to be known');
  p.wire.up = false;
  await until(() => !p.a.runtime.leadSharing.overview().shares[0].online, 'offline to be noticed');
  await p.a.say('first', 'Assign');
  await until(() => receipt, 'the receipt');
  assert.equal(receipt.disposition, 'waiting_for_computer');
  assert.equal((await p.a.status('first')).chats[0].state, 'waiting');
  p.wire.up = true;
  await until(() => p.b.replies(receipt.chat_id).length, 'the chat to run', 15_000);
  await until(async () => (await p.a.status('first')).chats[0].state === 'ready', 'the report');
  assert.equal(p.b.db.prepare('SELECT count(*) AS n FROM chat_commands WHERE chat_id=?').get(receipt.chat_id).n, 1);
});

test('two Leads become one: the most recently used stays, the other becomes an ordinary chat whose chats report to it', { timeout: 30_000 }, async t => {
  const updates = [];
  let resume;
  const held = new Promise(resolve => { resume = resolve; });
  const p = await pair(t, {
    laptop: body => { if (lastUser(body).includes('[Updates from chats')) updates.push(lastUser(body)); return 'Noted.'; },
    studio: async body => { if (lastUser(body).includes('Look into')) { await held; return 'Export is fine.'; } return startTurn({})(body); },
  });
  t.after(() => resume());
  await p.b.lead('first'); await p.b.say('first', 'Assign');
  const [watch] = await until(() => { const rows = p.b.runtime.leads.listWatches('first'); return rows.length && rows; }, 'the studio chat');
  await until(() => p.b.replies('first').includes('Assigned.'), 'the studio turn to end');
  await p.a.lead('second'); await p.a.say('second', 'Hello');
  await until(() => p.a.replies('second').length, 'the laptop Lead');
  await p.share();
  await until(() => !p.b.repository.getChat('first').lead, 'the studio Lead to step back');
  assert.ok(p.a.repository.getChat('second').lead);
  assert.equal(p.b.repository.getChat(watch.targetChatId).leadElsewhere.chatId, 'second');
  assert.ok(p.b.replies('first').length, 'its history stays');
  await until(async () => (await p.a.status('second')).chats[0]?.state === 'working', 'the chat to be listed');
  resume();
  await until(() => updates.some(text => text.includes('Export is fine')), 'the update on the laptop');

  // Turning it off gives each computer its own Lead back.
  await p.share(false);
  assert.ok(p.b.repository.getChat('first').lead);
  assert.equal(p.b.runtime.leads.getWatch(watch.targetChatId).leadChatId, 'first');
  assert.equal((await p.a.status('second')).chats.length, 0);
});

test('any chat can become the main Lead, on either computer and while the other is offline', { timeout: 30_000 }, async t => {
  const p = await pair(t);
  await p.a.lead('first');
  await p.share();
  await until(() => p.b.runtime.leadSharing.overview().leads[0]?.chatId === 'first', 'the first Lead');
  p.wire.up = false;
  const made = await p.b.lead('second', { main: true });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.ok(p.b.repository.getChat('second').lead);
  assert.ok(p.a.repository.getChat('first').lead, 'not told yet');
  p.wire.up = true;
  await until(() => !p.a.repository.getChat('first').lead, 'the laptop to hear about it', 15_000);
  assert.deepEqual(p.a.runtime.leadSharing.overview().leads.map(row => [row.chatId, row.computerName]), [['second', 'Studio']]);
  // On one computer it simply moves the role.
  await p.b.lead('first', { main: true });
  assert.ok(p.b.repository.getChat('first').lead);
  assert.ok(!p.b.repository.getChat('second').lead);
  await until(() => p.a.runtime.leadSharing.overview().leads[0]?.chatId === 'first', 'the new main Lead');
});

test('chats on two computers write to each other through the Lead’s computer', { timeout: 30_000 }, async t => {
  const chats = {};
  let list, answered;
  const worker = body => {
    const text = lastUser(body), done = outputs(body);
    if (text.includes('Ask the other chat')) {
      if (!done.length) return [tool('chat_list', {}, 'list')];
      if (done.length === 1) { list = JSON.parse(done[0]).chats; return [tool('chat_send', { chat_id: chats.local, message: 'Which port?' }, 'ask')]; }
      return 'Asked.';
    }
    if (text.includes('Port 4000')) { answered = true; return 'Thanks.'; }
    return 'Ready.';
  };
  const p = await pair(t, { studio: worker, laptop: body => {
    const text = lastUser(body), done = outputs(body);
    if (assigned(text)) {
      if (!done.length) return [tool('chat_create', { title: 'API', requires_edits: true, message: 'Prepare the API' }, 'local')];
      if (done.length === 1) { chats.local = JSON.parse(done[0]).chatId; return [tool('chat_create', { title: 'Site', requires_edits: true, message: 'Ask the other chat', computer: 'Studio' }, 'remote')]; }
      chats.remote = JSON.parse(done[1]).chat_id;
      return 'Assigned.';
    }
    if (text.includes('Which port?')) return done.length ? 'Answered.' : [tool('chat_send', { chat_id: chats.remote, message: 'Port 4000' }, 'reply')];
    return 'Ready.';
  } });
  await p.share();
  await p.a.lead('first');
  await p.a.runtime.leadExchange.check();
  await until(() => p.b.runtime.leadSharing.overview().leads.length, 'the main Lead to be known');
  await p.a.say('first', 'Assign');
  await until(() => answered, 'the answer to arrive', 20_000);
  assert.deepEqual(list.filter(row => row.computer).map(row => [row.title, row.computer, row.can_message]), [['API', 'Laptop', true]]);
});

test('a question from another computer reaches the Lead, which answers it there', { timeout: 30_000 }, async t => {
  let child, result;
  const p = await pair(t, {
    studio: body => {
      const done = outputs(body);
      if (!done.length) return [tool('ask_question', { title: 'Format', questions: [{ id: 'format', prompt: 'Which format?', options: [{ id: 'csv', label: 'CSV' }, { id: 'json', label: 'JSON' }] }] }, 'q')];
      result = JSON.parse(done[0]); return 'Done.';
    },
    laptop: body => {
      const text = lastUser(body), done = outputs(body);
      if (assigned(text)) { if (!done.length) return startTurn({ computer: 'Studio' })(body); child = JSON.parse(done[0]).chat_id; return 'Assigned.'; }
      if (!text.includes('needs_you')) return 'Noted.';
      if (!done.length) return [tool('chat_read', { chat_id: child, view: 'activity' }, 'read')];
      if (done.length === 1) {
        const [question] = JSON.parse(done[0]).pending_questions;
        return [tool('chat_answer', { chat_id: child, request_id: question.request_id, execution_id: question.execution_id, action: 'answer',
          basis: 'The person asked for JSON.', answers: [{ question_id: 'format', selected_ids: ['json'] }] }, 'answer')];
      }
      return 'Answered.';
    } });
  await p.share();
  await p.a.lead('first'); await p.a.runtime.leadExchange.check();
  await until(() => p.b.runtime.leadSharing.overview().leads.length, 'the main Lead to be known');
  await p.a.say('first', 'Assign');
  await until(() => result, 'the answer', 20_000);
  assert.equal(result.answers[0].selectedIds?.[0] ?? result.answers[0].selected_ids?.[0], 'json');
});

test('human steering interrupts the remote wait without stopping its assignment', { timeout: 30000 }, async t => {
  let child, correction;
  const held = Promise.withResolvers();
  const p = await pair(t, { studio: async () => { await held.promise; return 'Late.'; }, laptop: body => {
    const done = outputs(body);
    if (lastUser(body).includes('Assign')) {
      if (!done.length) return startTurn({ computer: 'Studio' })(body);
      child = JSON.parse(done[0]).chat_id;
    }
    if (lastUser(body).includes('Wait here') && !done.length) return [tool('chat_wait', { chat_id: child, timeout_ms: 10000 }, 'wait')];
    if (lastUser(body).includes('New direction')) correction = body;
    return 'Noted.';
  } });
  try {
    await p.share();
    await p.a.lead('first'); await p.a.runtime.leadExchange.check();
    await until(() => p.b.runtime.leadSharing.overview().leads.length, 'the main Lead to be known');
    await p.a.say('first', 'Assign');
    await until(async () => child && (await p.a.status('first')).chats[0]?.state === 'working', 'remote child');
    await p.a.say('first', 'Wait here');
    await until(() => p.a.runtime.presentation.frame('first').live?.currentTool === 'chat_wait', 'remote wait');
    const execution = p.a.repository.getLatestExecution('first').executionId;
    const steer = { action: 'steer', text: 'New direction', clientRequestId: 'now' };
    assert.equal((await p.a.request('/api/chats/first/commands', steer)).status, 202);
    await until(() => correction, 'remote correction before timeout', 3000);
    const result = JSON.parse(correction.messages.filter(row => row.role === 'tool').at(-1).content);
    assert.equal(result.state, 'interrupted');
    assert.equal(result.reason, 'steer');
    assert.equal(result.status, 'working');
    assert.equal(result.chat_id, child);
    assert.equal(p.b.repository.getLatestExecution(child).status, 'running');
    assert.equal(p.a.repository.getLatestExecution('first').executionId, execution);
  } finally { held.resolve(); }
});

test('the Lead stops a chat on another computer, which never gets more permission than the Lead has', { timeout: 30_000 }, async t => {
  let child, stopped;
  const held = Promise.withResolvers();
  const p = await pair(t, { level: 'auto', studio: async () => { await held.promise; return 'Late.'; }, laptop: body => {
    const done = outputs(body);
    if (/\bAssign\b/.test(lastUser(body))) { if (!done.length) return startTurn({ computer: 'Studio' })(body); child = JSON.parse(done[0]).chat_id; return 'Assigned.'; }
    if (!lastUser(body).includes('Stop it')) return 'Noted.';
    if (!done.length) return [tool('chat_wait', { chat_id: child, timeout_ms: 0 }, 'wait')];
    if (done.length === 1) { assert.equal(JSON.parse(done[0]).state, 'timed_out'); return [tool('chat_stop', { chat_id: child }, 'stop')]; }
    stopped = JSON.parse(done[1]); return 'Stopped.';
  } });
  t.after(() => held.resolve());
  p.b.settings.meta.toolSecurity.permissionLevel = 'full';
  await p.share();
  await p.a.lead('first'); await p.a.runtime.leadExchange.check();
  await until(() => p.b.runtime.leadSharing.overview().leads.length, 'the main Lead to be known');
  await p.a.say('first', 'Assign');
  await until(async () => child && (await p.a.status('first')).chats[0]?.state === 'working', 'the chat to work');
  assert.equal(p.b.repository.getLatestExecution(child).captured.policy.permissionLevel, 'auto');
  await p.a.say('first', 'Stop it');
  await until(() => stopped, 'the stop');
  await until(async () => (await p.a.status('first')).chats[0].state === 'stopped', 'the stopped state');
});

test('the other computer refuses what the Lead may not do there', { timeout: 30_000 }, async t => {
  const p = await pair(t, { level: 'auto' });
  await assert.rejects(p.b.runtime.leadSharing.setShared(LAPTOP, true), /Turn this on from the computer that connected/);
  await p.share();
  const push = async body => {
    const sharing = p.b.runtime.leadSharing;
    const frame = p.a.runtime.leadSharing.frame(STUDIO);
    await sharing.receive(LAPTOP, { ...frame, state: undefined, epoch: `forged-${Math.random()}`, messages: [{ seq: 1, body }] });
    return sharing.frame(LAPTOP).messages.at(-1)?.body;
  };
  const remote = { chatId: 'first', turnId: 'turn', causalRootId: 'root', causalDepth: 1 };
  const refused = await push({ type: 'send', id: 'send-1', projectKey: KEY, chatId: 'second', message: 'Hi', level: 'full', remote });
  assert.equal(refused.ok, false, 'no main Lead on the laptop yet');
  await p.a.lead('first'); await p.a.runtime.leadExchange.check();
  await until(() => p.b.runtime.leadSharing.overview().leads.length, 'the main Lead to be known');
  const stranger = await push({ type: 'send', id: 'send-2', projectKey: KEY, chatId: 'second', message: 'Hi', level: 'full', remote });
  assert.match(stranger.error.message, /did not start this chat/);
  const other = await push({ type: 'create', id: 'create-1', projectKey: 'github.com/acme/secret', chatId: `chat-${'0'.repeat(40)}`, title: 'x', message: 'x', requiresEdits: false, level: 'full', remote });
  assert.equal(other.ok, false);
  assert.equal(p.b.replies('second').length, 0);
});

test('the names the person gave their computers are used, not the names the computers report', { timeout: 30_000 }, async t => {
  const p = await pair(t);
  p.renamed[`${LAPTOP}>${STUDIO}`] = 'Attic';
  p.renamed[`${STUDIO}>${LAPTOP}`] = 'Travel laptop';
  await p.share();
  await p.a.lead('first');
  await p.a.runtime.leadExchange.check();
  await p.b.runtime.leadSharing.refresh();
  const elsewhere = await until(() => p.b.runtime.leadSharing.overview().leads[0], 'the Lead to be known');
  assert.equal(elsewhere.computerName, 'Travel laptop');
  assert.equal(p.a.runtime.leadSharing.overview().shares[0].name, 'Attic');
});
