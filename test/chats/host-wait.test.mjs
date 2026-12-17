/**
 * Host tools fail without starting when no host can take them (usability review item 4).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { initSessionsSchema } from '../../server/config/sessions-schema.js';
import { createChatRepository } from '../../server/chats/repository.js';
import { createChatHostCapabilities } from '../../server/chats/host-capabilities.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(options = {}) {
  const db = new Database(':memory:'); initSessionsSchema(db);
  let clock = 1000;
  const repository = createChatRepository({ db, now: () => clock });
  repository.createChat({ id: 'chat', workspacePath: 'C:/project' });
  const fence = repository.claimExecution({ chatId: 'chat', executionId: 'execution', ownerId: 'server' });
  const broker = createChatHostCapabilities({ repository, resolveProject: () => ({ projectId: 'project', workspaceRoot: 'C:/project' }), retryMs: 20, now: () => clock, ...options });
  const controller = new AbortController();
  const input = { name: 'browser_click', args: { ref: 'button', surface: 'user' }, ctx: { toolCallId: 'click' }, chatId: 'chat', executionId: 'execution', fence,
    signal: controller.signal, prepared: { policy: { modeId: 'plan' }, toolContext: { workAgentId: 'planner' } } };
  const frames = [];
  const register = (hostId = 'host', projectId = 'project', capabilities = ['tool:browser_click']) => broker.register({ hostId, projectId, capabilities, send: envelope => frames.push(envelope) });
  return { db, repository, broker, controller, input, frames, register, advance: ms => { clock += ms; }, cleanup() { broker.dispose(); db.close(); } };
}

test('a call no host can take fails without starting after the host wait', async () => {
  const s = fixture({ hostWaitMs: 30 });
  // The broker's timers are unref'd; keep the loop alive while waiting on one.
  const keepAlive = setInterval(() => {}, 10);
  try {
    const waiting = s.broker.executeHostTool(s.input);
    await assert.rejects(waiting, (error) => {
      assert.equal(error.code, 'capability_unavailable');
      assert.equal(error.hostUnavailable, true);
      assert.equal(error.effectNotStarted, true);
      assert.match(error.message, /needs the Minnow desktop app/);
      return true;
    });
    assert.equal(s.broker.pendingCount, 0);
  } finally { clearInterval(keepAlive); s.cleanup(); }
});

test('a call already pinned to a host is not failed by the host wait', async () => {
  const s = fixture({ hostWaitMs: 30 });
  try {
    s.register();
    const waiting = s.broker.executeHostTool(s.input); await tick();
    const invocationId = s.frames[0].invocationId;
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(s.broker.pendingCount, 1);
    s.broker.respond({ hostId: 'host', invocationId, result: { content: 'Clicked' } });
    assert.deepEqual(await waiting, { content: 'Clicked' });
  } finally { s.cleanup(); }
});
