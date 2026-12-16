/**
 * Automation run chats are tagged and kept out of the Code chat list
 * (fix plan workstream 1: owned runs).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { initSessionsSchema } from '../../server/config/sessions-schema.js';
import { upsertChatRow } from '../../server/config/sessions-import.js';
import { dropRunChatsInDb, tagAutomationRunChats } from '../../server/scheduler/run-chats.js';
import { MAX_RUNS_PER_JOB, retainRuns } from '../../server/scheduler/runner.js';
import { ensureAutomationRef, normalizeChatRow } from '../../src/state/session-schema.mjs';

function db() {
  const database = new Database(':memory:');
  initSessionsSchema(database);
  return database;
}
const meta = (database, id) => JSON.parse(database.prepare('SELECT meta_json FROM chats WHERE id = ?').get(id).meta_json);

test('tags only chats whose id is a run in an automation history, once', async () => {
  const database = db();
  try {
    upsertChatRow(database, { id: 'run-1', name: 'PR Manager', workspacePath: '/w', history: [] }, 0, { messageCount: 0, lastMessagePreview: '', historyDigest: '' });
    upsertChatRow(database, { id: 'run-2', name: 'PR Manager', workspacePath: '/w', history: [], automation: { jobId: 'job-a', runId: 'run-2' } }, 1, { messageCount: 0, lastMessagePreview: '', historyDigest: '' });
    upsertChatRow(database, { id: 'chat-1', name: 'My chat', workspacePath: '/w', history: [] }, 2, { messageCount: 0, lastMessagePreview: '', historyDigest: '' });
    const deps = {
      db: database,
      jobs: async () => [{ id: 'job-a' }, { id: 'job-b' }],
      runs: async (jobId) => jobId === 'job-a' ? [{ id: 'run-1' }, { id: 'run-2' }, { id: 'gone' }] : [],
    };
    assert.equal(await tagAutomationRunChats(deps), 1);
    assert.deepEqual(meta(database, 'run-1').automation, { jobId: 'job-a', runId: 'run-1' });
    assert.deepEqual(meta(database, 'run-2').automation, { jobId: 'job-a', runId: 'run-2' });
    assert.equal(meta(database, 'chat-1').automation, undefined);
    assert.equal(await tagAutomationRunChats(deps), 0);
  } finally {
    database.close();
  }
});

test('a later save from a stale view keeps the tag', () => {
  const database = db();
  try {
    upsertChatRow(database, { id: 'run-1', name: 'Run', workspacePath: '/w', history: [], automation: { jobId: 'job-a', runId: 'run-1' } }, 0, { messageCount: 0, lastMessagePreview: '', historyDigest: '' });
    upsertChatRow(database, { id: 'run-1', name: 'Run (renamed)', workspacePath: '/w', history: [] }, 0, { messageCount: 0, lastMessagePreview: '', historyDigest: '' });
    assert.deepEqual(meta(database, 'run-1').automation, { jobId: 'job-a', runId: 'run-1' });
  } finally {
    database.close();
  }
});

test('the shared chat schema keeps a valid automation ref and drops a broken one', () => {
  assert.deepEqual(normalizeChatRow({ id: 'r', automation: { jobId: 'j', runId: 'r', extra: 1 } }).automation, { jobId: 'j', runId: 'r' });
  assert.equal(normalizeChatRow({ id: 'r', automation: { jobId: '', runId: 'r' } }).automation, undefined);
  assert.equal(ensureAutomationRef('nope'), undefined);
});

test('retention drops only chats still owned by the job', () => {
  const database = db();
  try {
    const derived = { messageCount: 0, lastMessagePreview: '', historyDigest: '' };
    upsertChatRow(database, { id: 'run-1', name: 'Run', workspacePath: '/w', history: [], automation: { jobId: 'job-a', runId: 'run-1' } }, 0, derived);
    upsertChatRow(database, { id: 'run-2', name: 'Run', workspacePath: '/w', history: [], automation: { jobId: 'job-b', runId: 'run-2' } }, 1, derived);
    upsertChatRow(database, { id: 'run-3', name: 'Moved to Code', workspacePath: '/w', history: [] }, 2, derived);
    assert.equal(dropRunChatsInDb(database, 'job-a', ['run-1', 'run-2', 'run-3']), 1);
    const ids = database.prepare('SELECT id FROM chats ORDER BY id').all().map((row) => row.id);
    assert.deepEqual(ids, ['run-2', 'run-3']);
  } finally {
    database.close();
  }
});

test('retention keeps the newest 50 runs, anything from the last 30 days, pinned and running runs', () => {
  const now = Date.parse('2026-12-16T12:00:00Z');
  const day = 24 * 60 * 60_000;
  const runs = Array.from({ length: MAX_RUNS_PER_JOB + 10 }, (_, i) => ({
    id: `r${i}`,
    // Ten runs a day: the first 50 cover five days, the rest are older.
    startedAt: new Date(now - (i < MAX_RUNS_PER_JOB ? i * day / 10 : 40 * day)).toISOString(),
    status: 'completed',
  }));
  runs[MAX_RUNS_PER_JOB + 1].pinned = true;
  runs[MAX_RUNS_PER_JOB + 2].status = 'running';
  runs[MAX_RUNS_PER_JOB + 3].startedAt = new Date(now - 29 * day).toISOString();
  const kept = retainRuns(runs, now).map((run) => run.id);
  assert.equal(kept.length, MAX_RUNS_PER_JOB + 3);
  assert.ok(kept.includes(`r${MAX_RUNS_PER_JOB + 1}`), 'pinned');
  assert.ok(kept.includes(`r${MAX_RUNS_PER_JOB + 2}`), 'running');
  assert.ok(kept.includes(`r${MAX_RUNS_PER_JOB + 3}`), 'inside 30 days');
  assert.ok(!kept.includes(`r${MAX_RUNS_PER_JOB}`), 'old and past 50');
});
