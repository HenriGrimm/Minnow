import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createProductionRuntimeTestEnvironment } from './production-runtime-fixture.mjs';

let environment;
before(async () => { environment = await createProductionRuntimeTestEnvironment(); });
after(async () => { await environment?.dispose(); });

async function until(predicate, label) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.fail('Timed out waiting for ' + label);
}

test('16 admitted chats keep separate receipts, cancellation and final transcripts under provider contention', { timeout: 90000 }, async t => {
  const ids = Array.from({ length: 16 }, (_, i) => 'concurrent-' + i);
  const requests = new Set();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const fixture = await environment.fixture(t, {
    chats: Object.fromEntries(ids.map(id => [id, {}])),
    toolNames: [],
    async respond(body) {
      const text = String(body.messages.filter(m => m.role === 'user').at(-1)?.content);
      requests.add(text);
      if (text === ids[0]) await held;
      return 'Answer for ' + text;
    },
  });
  const { request, repository } = fixture;
  const send = id => request('/api/chats/' + id + '/commands', { action: 'send', text: id, clientRequestId: 'send-' + id });
  try {
    const accepted = await Promise.all(ids.map(send));
    for (const result of accepted) assert.equal(result.status, 202, JSON.stringify(result.body));
    await until(() => requests.has(ids[0]), 'first provider request');
    const repeated = await send(ids[1]);
    assert.equal(repeated.status, 202);
    const stop = await request('/api/chats/' + ids[0] + '/commands', {
      action: 'stop', scope: 'turn', clientRequestId: 'stop-first',
    });
    assert.equal(stop.status, 202, JSON.stringify(stop.body));
  } finally { release(); }
  await until(() => ids.every(id => ['completed', 'stopped'].includes(repository.getActivity(id).agentExecution?.status)), 'all terminal receipts');
  for (const id of ids) {
    const rows = repository.readTranscript(id).messages;
    assert.deepEqual(rows.filter(m => m.role === 'user').map(m => m.content), [id]);
    assert.equal(repository.getActivity(id).agentExecution.status, id === ids[0] ? 'stopped' : 'completed');
    if (id !== ids[0]) assert.deepEqual(rows.filter(m => m.role === 'assistant').map(m => m.content), ['Answer for ' + id]);
    const reopened = await request('/api/chats/' + id);
    assert.equal(reopened.status, 200);
    assert.deepEqual(reopened.body.frame.history.messages, rows);
  }
  assert.equal(fixture.calls.length, ids.length);
});

test('32 admitted chats finish exactly once through two provider slots', { timeout: 90000 }, async t => {
  const ids = Array.from({ length: 32 }, (_, i) => 'queued-' + i);
  const waiting = [];
  let active = 0, peak = 0, queued = 0;
  const fixture = await environment.fixture(t, {
    chats: Object.fromEntries(ids.map(id => [id, {}])),
    toolNames: [],
    async respond(body) {
      const id = body.messages.filter(m => m.role === 'user').at(-1).content;
      if (active === 2) {
        queued++;
        await new Promise(resolve => waiting.push(resolve));
      } else active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 60));
      const next = waiting.shift();
      if (next) next();
      else active--;
      return 'Finished ' + id;
    },
  });
  const responses = await Promise.all(ids.map(id => fixture.request('/api/chats/' + id + '/commands',
    { action: 'send', text: id, clientRequestId: 'send-' + id })));
  for (const response of responses) assert.equal(response.status, 202, JSON.stringify(response.body));
  await until(() => ids.every(id => fixture.repository.getActivity(id).agentExecution?.status === 'completed'), '32 queued chats');
  assert.equal(peak, 2);
  assert.ok(queued > 0);
  assert.equal(fixture.calls.length, ids.length);
  for (const id of ids) {
    const rows = fixture.repository.readTranscript(id).messages;
    assert.deepEqual(rows.filter(m => m.role === 'assistant').map(m => m.content), ['Finished ' + id]);
  }
});
