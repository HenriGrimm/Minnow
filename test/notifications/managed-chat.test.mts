import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Chat } from '../../src/types.ts';
import type { PushNotificationInput } from '../../src/notifications/types.ts';
import { createManagedChatNotificationProducer } from '../../src/notifications/managed-chat.ts';
import { appendNotification, getNotifications, resetNotificationStoreForTests } from '../../src/notifications/store.ts';

test('resolved managed requests clear only their own question notification', () => {
  resetNotificationStoreForTests();
  const f = fixture();
  try {
    f.chat.agentRequestSummary = [{ requestId: 'a', kind: 'question' }, { requestId: 'b', kind: 'question' }]; f.change();
    for (const [index, notice] of f.notices.entries()) appendNotification({ ...notice, id: String(index), createdAt: 0, read: false });
    f.chat.agentRequestSummary = [{ requestId: 'b', kind: 'question' }]; f.change();
    assert.equal(getNotifications().find(row => row.dedupeKey === 'request:a')?.resolved, true);
    assert.equal(getNotifications().find(row => row.dedupeKey === 'request:b')?.resolved, undefined);
  } finally { f.dispose(); resetNotificationStoreForTests(); }
});

function fixture() {
  const chat = { id: 'child', name: 'Reviewer', workspacePath: '/project', chatCommandVersion: 1,
    agentExecution: { executionId: 'execution-a', status: 'running' } } as Chat;
  const notices: PushNotificationInput[] = []; let listener: ((id: string, metadata?: { baseline?: boolean }) => void) | undefined;
  const dispose = createManagedChatNotificationProducer({ chats: () => [chat], push: notice => notices.push(notice), pushOutcome: notice => notices.push(notice),
    subscribe: fn => { listener = fn; return () => { listener = undefined; }; } });
  return { chat, notices, dispose, change: (baseline = false) => listener?.('child', { baseline }) };
}
test('one terminal execution transition emits once with child identity while initial/reconnect baselines stay silent', () => {
  const f = fixture(); f.chat.agentExecution!.status = 'completed'; f.change(); f.change();
  assert.equal(f.notices.length, 1); assert.equal(f.notices[0].activityId, 'execution:execution-a'); assert.equal(f.notices[0].dedupeKey, 'execution:execution-a');
  assert.equal(f.notices[0].chatId, 'child'); assert.equal(f.notices[0].kind, 'chat_turn_complete');
  f.chat.agentExecution = { executionId: 'execution-b', status: 'failed' }; f.change(true); f.change(); assert.equal(f.notices.length, 1);
  f.chat.agentExecution = { executionId: 'execution-c', status: 'running' }; f.change(); f.chat.agentExecution.status = 'recovery_required'; f.change();
  assert.equal(f.notices.length, 2); assert.equal(f.notices[1].activityStatus, 'failed'); assert.match(f.notices[1].preview, /interrupted/);
  f.dispose(); f.chat.agentExecution = { executionId: 'after-dispose', status: 'failed' }; f.change(); assert.equal(f.notices.length, 2);
});
test('concurrent requests use separate request keys under one execution and never repeat after close or reconnect', () => {
  const f = fixture(); f.chat.agentRequestSummary = [{ requestId: 'a', kind: 'approval' }, { requestId: 'b', kind: 'question' }]; f.change(); f.change();
  assert.deepEqual(f.notices.map(row => row.activityId), ['request:a', 'request:b']);
  assert.equal(f.notices[0].parentActivityId, 'execution:execution-a'); assert.match(f.notices[0].preview, /approval/);
  f.chat.agentRequestSummary = []; f.change(); f.chat.agentRequestSummary = [{ requestId: 'a', kind: 'approval' }]; f.change();
  assert.equal(f.notices.length, 2);
  f.chat.agentRequestSummary.push({ requestId: 'old-baseline', kind: 'question' }); f.change(true); f.change(); assert.equal(f.notices.length, 2);
  f.dispose();
});
test('a raw renderer approval can alert through the same request identity without manufacturing a managed execution', () => {
  const f = fixture(); delete f.chat.chatCommandVersion; delete f.chat.agentExecution; f.change();
  f.chat.agentRequestSummary = [{ requestId: 'raw-approval', kind: 'approval' }]; f.change();
  assert.equal(f.notices.length, 1); assert.equal(f.notices[0].activityId, 'request:raw-approval');
  assert.equal(f.notices[0].parentActivityId, undefined); assert.equal(f.chat.chatCommandVersion, undefined); f.dispose();
});

test('a parent awaiting delegated work never announces overall completion for its ended dispatch turn', () => {
  const f = fixture(); f.chat.agentTaskAttention = { status: 'waiting_for_agents', pendingCount: 2 };
  f.chat.agentExecution!.status = 'completed'; f.change(); assert.equal(f.notices.length, 0);
  delete f.chat.agentTaskAttention; f.change(); assert.equal(f.notices.length, 0, 'clearing obligations does not reannounce the old reply');
  f.chat.agentExecution = { executionId: 'wake-execution', status: 'running' }; f.change();
  f.chat.agentExecution.status = 'completed'; f.change();
  assert.equal(f.notices.length, 1); assert.equal(f.notices[0].activityId, 'execution:wake-execution'); f.dispose();
});

test('a Lead stays quiet while chats it started still work, including one parked on a wait timer', () => {
  const lead = { id: 'lead', name: 'Lead', workspacePath: '/project', chatCommandVersion: 1, lead: { version: 1, projectId: 'project' },
    agentExecution: { executionId: 'dispatch', status: 'running' } } as Chat;
  const child = { id: 'worker', name: 'Worker', workspacePath: '/project', chatCommandVersion: 1, startedByLead: 'lead',
    agentExecution: { executionId: 'work', status: 'running' } } as Chat;
  const notices: PushNotificationInput[] = []; let listener: ((id: string) => void) | undefined;
  const dispose = createManagedChatNotificationProducer({ chats: () => [lead, child], push: notice => notices.push(notice),
    pushOutcome: notice => notices.push(notice), subscribe: fn => { listener = fn; return () => { listener = undefined; }; } });
  child.agentExecution!.status = 'waiting'; listener?.('worker');
  lead.agentExecution!.status = 'completed'; listener?.('lead');
  assert.equal(notices.length, 0, 'the dispatch turn ended but the work has not');
  child.agentExecution!.status = 'completed'; listener?.('worker'); listener?.('lead');
  assert.deepEqual(notices.map(row => row.activityId), ['execution:work'], 'the finished chat reports; the old Lead turn is not reannounced');
  lead.agentExecution = { executionId: 'report', status: 'running' }; listener?.('lead');
  lead.agentExecution.status = 'completed'; listener?.('lead');
  assert.deepEqual(notices.map(row => row.activityId), ['execution:work', 'execution:report']);
  lead.agentExecution = { executionId: 'failed-relay', status: 'running' }; listener?.('lead');
  child.agentExecution = { executionId: 'more-work', status: 'running' }; listener?.('worker');
  lead.agentExecution.status = 'failed'; listener?.('lead');
  assert.equal(notices.at(-1)?.kind, 'chat_turn_error', 'a Lead failure still alerts while its chats work');
  dispose();
});

test('delegated completion stays silent while failures and questions still notify', () => {
  const f = fixture();
  f.chat.agentConversation = { version: 1, childChatId: 'child', parentChatId: 'parent', rootChatId: 'parent', journalOwnerId: 'parent' };
  f.chat.agentExecution!.status = 'completed'; f.change(); f.change();
  assert.equal(f.notices.length, 0);
  f.chat.agentExecution = { executionId: 'failed-child', status: 'failed' }; f.change();
  assert.equal(f.notices[0]?.kind, 'chat_turn_error');
  f.chat.agentRequestSummary = [{ requestId: 'question', kind: 'question' }]; f.change();
  assert.equal(f.notices[1]?.kind, 'chat_question');
  f.dispose();
});

test('a Stop the user pressed stays neutral even when it lands mid-edit', async () => {
  const { noteUserStoppedExecution } = await import('../../src/app-state.ts');
  const f = fixture();
  f.chat.agentExecution = { executionId: 'stopped-mid-edit', status: 'running' }; f.change();
  noteUserStoppedExecution('stopped-mid-edit');
  f.chat.agentExecution.status = 'recovery_required'; f.change();
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].activityStatus, 'stopped');
  assert.equal(f.notices[0].kind, 'chat_turn_complete');
  assert.equal(f.notices[0].os, false);
  assert.match(f.notices[0].preview, /stopped during a file change/);
  f.dispose();
});
