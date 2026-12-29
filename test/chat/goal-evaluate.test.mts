import assert from 'node:assert/strict';
import { after, afterEach, before, describe, test } from 'node:test';
import { Window } from 'happy-dom';
import {
  evaluateGoal,
  maybeContinueGoalAfterTurn,
  noteManagedGoalExecution,
  resetManagedGoalExecutionsForTests,
  setGoalContinuationForTests,
  setGoalEvalAgentImplForTests,
  resumeGoal,
  shouldEvaluateGoalAfterTurn,
} from '../../src/chat/goal/evaluate.ts';
import { buildGoalTranscriptExcerpt } from '../../src/chat/goal/prompt.ts';
import { managedChatPresentationForWire } from '../../src/config/api-client.ts';
import { ensureActiveGoal } from '../../src/state/session-schema.mjs';
import { assessGoalReport } from '../../src/chat/goal/report.ts';
import {
  createEmptyChatObject,
  flushScheduledSessionSaveForTests,
  setActiveGoal,
  setSessionStateForTests,
} from '../../src/state/sessions.ts';

const FIXED_CHAT_ID = '11111111-1111-1111-1111-111111111111';
const CONDITION = 'all unit tests pass';

function seedChat(turnCount = 0) {
  const chat = createEmptyChatObject('m1');
  chat.id = FIXED_CHAT_ID;
  chat.providerId = 'lmstudio';
  chat.modelId = 'test-model';
  setActiveGoal(chat, CONDITION);
  chat.activeGoal!.turnCount = turnCount;
  setSessionStateForTests({
    version: 3,
    activeId: chat.id,
    sidebarCollapsed: false,
    chats: [chat],
  });
  return chat;
}

function verdict(raw: string) {
  const tools = ['execute_command'];
  return { raw, tools, decision: assessGoalReport(raw, CONDITION, [], tools) };
}

const complete = JSON.stringify({
  met: true, reason: 'Verified tests.', remaining: [],
  checks: [{ requirement: CONDITION, status: 'verified', method: 'tool', detail: 'Tests passed', evidence: [1] }],
});

describe('evaluateGoal', () => {
  afterEach(() => {
    setGoalEvalAgentImplForTests(null);
    flushScheduledSessionSaveForTests();
    setSessionStateForTests(null);
  });

  test('requires an independent review and honors its disagreement', async () => {
    const chat = seedChat();
    setGoalEvalAgentImplForTests(async (_chat, _condition, _signal, review) => {
      if (!review) return verdict(complete);
      assert.equal(review[0].requirement, CONDITION);
      return verdict('NO: integration tests missing.');
    });
    const result = await evaluateGoal(chat);
    assert.equal(result.met, false);
    assert.deepEqual(result.reviews.map(item => item.outcome), ['candidate', 'continue']);
  });

  test('a small goal can finish after two independent checks in one round', async () => {
    const chat = seedChat();
    setGoalEvalAgentImplForTests(async () => verdict(complete));
    const result = await evaluateGoal(chat);
    assert.equal(result.met, true);
    assert.deepEqual(result.reviews.map(item => item.outcome), ['candidate', 'achieved']);
  });
});

describe('shouldEvaluateGoalAfterTurn', () => {
  afterEach(() => {
    flushScheduledSessionSaveForTests();
    setSessionStateForTests(null);
  });

  test('returns true for persisted active goal after reload (goalDriven false)', () => {
    const chat = seedChat();
    assert.equal(shouldEvaluateGoalAfterTurn(chat, false), true);
  });

  test('returns false when goal is achieved', () => {
    const chat = seedChat();
    chat.activeGoal!.achieved = true;
    assert.equal(shouldEvaluateGoalAfterTurn(chat, false), false);
  });

  test('returns false when chat has no goal', () => {
    const chat = createEmptyChatObject('m1');
    chat.id = FIXED_CHAT_ID;
    assert.equal(shouldEvaluateGoalAfterTurn(chat, false), false);
  });
});

describe('noteManagedGoalExecution', () => {
  afterEach(() => {
    resetManagedGoalExecutionsForTests();
    flushScheduledSessionSaveForTests();
    setSessionStateForTests(null);
  });

  function managedChat() {
    const chat = seedChat(0);
    chat.chatCommandVersion = 1;
    return chat;
  }

  function recorder() {
    const calls: string[] = [];
    return { calls, continueGoal: async (chat: { id: string }) => { calls.push(chat.id); } };
  }

  test('continues once when an observed server execution completes', () => {
    const chat = managedChat();
    const { calls, continueGoal } = recorder();
    noteManagedGoalExecution(chat, { executionId: 'e1', status: 'running' }, continueGoal);
    noteManagedGoalExecution(chat, { executionId: 'e1', status: 'completed' }, continueGoal);
    noteManagedGoalExecution(chat, { executionId: 'e1', status: 'completed' }, continueGoal);
    assert.deepEqual(calls, [FIXED_CHAT_ID]);
  });

  test('does not continue an execution first seen as completed (reload)', () => {
    const chat = managedChat();
    const { calls, continueGoal } = recorder();
    noteManagedGoalExecution(chat, { executionId: 'e1', status: 'completed' }, continueGoal);
    assert.deepEqual(calls, []);
  });

  test('does not continue after Stop, failure, or a cleared goal', () => {
    const chat = managedChat();
    const { calls, continueGoal } = recorder();
    noteManagedGoalExecution(chat, { executionId: 'e1', status: 'running' }, continueGoal);
    noteManagedGoalExecution(chat, { executionId: 'e1', status: 'stopped' }, continueGoal);
    noteManagedGoalExecution(chat, { executionId: 'e1', status: 'completed' }, continueGoal);
    noteManagedGoalExecution(chat, { executionId: 'e2', status: 'running' }, continueGoal);
    noteManagedGoalExecution(chat, { executionId: 'e2', status: 'failed' }, continueGoal);
    noteManagedGoalExecution(chat, { executionId: 'e3', status: 'running' }, continueGoal);
    chat.activeGoal = undefined;
    noteManagedGoalExecution(chat, { executionId: 'e3', status: 'completed' }, continueGoal);
    assert.deepEqual(calls, []);
  });

  test('ignores legacy renderer-run chats', () => {
    const chat = seedChat(0);
    const { calls, continueGoal } = recorder();
    noteManagedGoalExecution(chat, { executionId: 'e1', status: 'running' }, continueGoal);
    noteManagedGoalExecution(chat, { executionId: 'e1', status: 'completed' }, continueGoal);
    assert.deepEqual(calls, []);
  });
});

describe('maybeContinueGoalAfterTurn', () => {
  const sent: string[] = [];
  const saved: Record<string, unknown> = {};
  before(() => {
    // The loop refreshes composer/sidebar status, which needs a document.
    const window = new Window();
    for (const key of ['document', 'window', 'HTMLElement']) saved[key] = (globalThis as Record<string, unknown>)[key];
    Object.assign(globalThis, { document: window.document, window, HTMLElement: window.HTMLElement });
  });
  after(() => { Object.assign(globalThis, saved); });
  afterEach(() => {
    sent.length = 0;
    setGoalContinuationForTests(null);
    setGoalEvalAgentImplForTests(null);
    flushScheduledSessionSaveForTests();
    setSessionStateForTests(null);
  });

  function managed(turnCount = 0) {
    const chat = seedChat(turnCount);
    chat.chatCommandVersion = 1;
    chat.agentExecution = { executionId: 'e1', status: 'completed' };
    setGoalContinuationForTests(async (_chat, directive) => { sent.push(directive); });
    return chat;
  }

  test('a NO verdict counts the round and sends one continuation with the feedback', async () => {
    const chat = managed();
    setGoalEvalAgentImplForTests(async () => verdict('NO: tests still failing.'));
    await maybeContinueGoalAfterTurn(chat);
    assert.equal(chat.activeGoal!.turnCount, 1);
    assert.equal(chat.activeGoal!.lastReason, 'tests still failing.');
    assert.equal(chat.activeGoal!.paused, undefined);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Evaluator feedback: tests still failing\./);
  });

  test('an evaluator failure pauses the loop instead of re-running the agent', async () => {
    const chat = managed();
    setGoalEvalAgentImplForTests(async () => ({
      raw: '', tools: [], decision: { met: false, failed: true, checks: [], reason: 'Background use of this CLI is off.' },
    }));
    await maybeContinueGoalAfterTurn(chat);
    assert.deepEqual(sent, []);
    assert.equal(chat.activeGoal!.paused, true);
    assert.match(chat.activeGoal!.lastReason ?? '', /^Paused: .*Background use of this CLI is off/);
    // Resume clears the pause and continues on a real verdict.
    setGoalEvalAgentImplForTests(async () => verdict('NO: not done.'));
    await maybeContinueGoalAfterTurn(chat);
    assert.equal(chat.activeGoal!.paused, true);
    await resumeGoal(chat);
    assert.equal(chat.activeGoal!.paused, undefined);
    assert.equal(sent.length, 1);
  });

  test('a thrown evaluator error pauses without an unhandled rejection', async () => {
    const chat = managed();
    setGoalEvalAgentImplForTests(async () => { throw new Error('boom'); });
    await maybeContinueGoalAfterTurn(chat);
    assert.deepEqual(sent, []);
    assert.equal(chat.activeGoal!.paused, true);
  });

  test('achievement on a server-run chat never writes a local transcript row', async () => {
    const chat = managed();
    const before = chat.history.length;
    setGoalEvalAgentImplForTests(async () => verdict(complete));
    await maybeContinueGoalAfterTurn(chat);
    assert.equal(chat.activeGoal!.achieved, true);
    assert.equal(chat.history.length, before);
    assert.deepEqual(sent, []);
  });

  test('ordinary managed turns before and after reload leave achievement and its reviews intact', async () => {
    const chat = managed();
    chat.history.push({ role: 'user', content: CONDITION });
    let evaluations = 0;
    let continuations = 0;
    setGoalEvalAgentImplForTests(async () => { evaluations++; return verdict(complete); });
    await maybeContinueGoalAfterTurn(chat);
    const saved = JSON.parse(JSON.stringify(managedChatPresentationForWire(chat))).activeGoal;
    assert.equal(saved.achieved, true);
    for (const id of ['follow-up', 'reloaded']) {
      if (id === 'reloaded') {
        resetManagedGoalExecutionsForTests();
        chat.activeGoal = ensureActiveGoal(saved);
      }
      for (const status of ['running', 'completed'] as const) {
        chat.agentExecution = { executionId: id, status };
        noteManagedGoalExecution(chat, chat.agentExecution, async () => { continuations++; });
      }
      await maybeContinueGoalAfterTurn(chat);
      assert.deepEqual(chat.activeGoal, saved);
    }
    assert.equal(evaluations, 2);
    assert.equal(continuations, 0);
    assert.deepEqual(sent, []);
    setActiveGoal(chat, 'New goal');
    assert.equal(shouldEvaluateGoalAfterTurn(chat, true), true);
  });

  test('the legacy Loquat verdict continues with the open work and never writes an achievement marker', async () => {
    const chat = seedChat(4);
    chat.activeGoal!.conditionText = 'Finish the fully working UI and UX design system';
    setGoalContinuationForTests(async (_chat, directive) => { sent.push(directive); });
    setGoalEvalAgentImplForTests(async () => verdict(
      'Checks passed.\nYES: Image drawing works, though the full goal remains an ongoing goal with items still open.',
    ));
    await maybeContinueGoalAfterTurn(chat);
    assert.equal(chat.activeGoal!.turnCount, 5);
    assert.equal(chat.activeGoal!.achieved, undefined);
    assert.equal(chat.history.length, 0);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /still open/);
  });

  test('replacing a goal cancels its evaluator and prevents a stale continuation', async () => {
    const chat = managed();
    setGoalEvalAgentImplForTests(async (_chat, _condition, signal) => {
      setActiveGoal(chat, 'Replacement');
      assert.ok(signal.aborted);
      return verdict('NO: obsolete');
    });
    await maybeContinueGoalAfterTurn(chat);
    assert.equal(chat.activeGoal!.conditionText, 'Replacement');
    assert.equal(chat.activeGoal!.lastReason, undefined);
    assert.deepEqual(sent, []);
  });

  test('reopens an older achieved goal, preserves history and continues once', async () => {
    const chat = managed(5);
    Object.assign(chat.activeGoal!, { achieved: true, lastReason: 'Earlier verdict' });
    setGoalEvalAgentImplForTests(async () => verdict('NO: missing styles'));
    await resumeGoal(chat);
    assert.equal(chat.activeGoal!.achieved, undefined);
    assert.equal(sent.length, 1);
    assert.deepEqual(ensureActiveGoal(chat.activeGoal)?.reviews?.map(row => row.outcome), ['achieved', 'continue']);
  });

  test('discards an obsolete result and evaluates the newer completed turn exactly once', async () => {
    const chat = managed();
    let calls = 0;
    setGoalEvalAgentImplForTests(async () => {
      if (++calls === 1) {
        noteManagedGoalExecution(chat, { executionId: 'e2', status: 'running' });
        chat.agentExecution = { executionId: 'e2', status: 'completed' };
        noteManagedGoalExecution(chat);
        return verdict(complete);
      }
      return verdict('NO: newer work needs testing');
    });
    await maybeContinueGoalAfterTurn(chat);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 2);
    assert.equal(chat.activeGoal!.achieved, undefined);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /newer work needs testing/);
  });

  test('rejects completion if a newer execution starts during evaluation', async () => {
    const chat = managed();
    setGoalEvalAgentImplForTests(async () => {
      chat.agentExecution = { executionId: 'new', status: 'running' };
      return verdict(complete);
    });
    await maybeContinueGoalAfterTurn(chat);
    assert.equal(chat.activeGoal!.achieved, undefined);
    assert.deepEqual(sent, []);
  });

  test('pauses after three identical findings and can explicitly resume', async () => {
    const chat = managed();
    setGoalEvalAgentImplForTests(async () => verdict('NO: same missing styles'));
    for (let round = 0; round < 3; round++) await maybeContinueGoalAfterTurn(chat);
    assert.equal(chat.activeGoal!.paused, true);
    assert.equal(sent.length, 2);
    await resumeGoal(chat);
    assert.equal(sent.length, 3);
  });

  test('skips evaluation while a server turn is running or queued', async () => {
    const chat = managed();
    let calls = 0;
    setGoalEvalAgentImplForTests(async () => { calls += 1; return verdict('NO: x'); });
    chat.agentExecution = { executionId: 'e2', status: 'running' };
    await maybeContinueGoalAfterTurn(chat);
    chat.agentExecution = { executionId: 'e2', status: 'completed' };
    chat.agentPendingCommand = { commandId: 'c1', state: 'queued', held: false } as never;
    await maybeContinueGoalAfterTurn(chat);
    assert.equal(calls, 0);
    assert.equal(chat.activeGoal!.turnCount, 0);
  });
});

describe('goal transcript and persistence', () => {
  afterEach(() => {
    flushScheduledSessionSaveForTests();
    setSessionStateForTests(null);
  });

  test('transcript excerpt tolerates content-part arrays and object tool arguments', () => {
    const chat = seedChat();
    chat.history = [
      { role: 'user', content: [{ type: 'text', text: 'Build it' }] as never },
      { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: { path: 'a' } as never } }] } as never,
      { role: 'tool', tool_call_id: 't1', content: [{ type: 'text', text: 'file body' }] as never } as never,
      { role: 'user', content: 'Continue working toward the active goal.\n\nGoal: x' },
    ];
    const excerpt = buildGoalTranscriptExcerpt(chat);
    assert.match(excerpt, /User: Build it/);
    assert.match(excerpt, /read_file\(\{"path":"a"\}\)/);
    assert.match(excerpt, /Tool \(t1\): file body/);
    assert.doesNotMatch(excerpt, /Continue working toward/);
  });

  test('managed saves always carry goal state, with null when cleared', () => {
    const chat = seedChat();
    chat.chatCommandVersion = 1;
    const wire = managedChatPresentationForWire(chat) as unknown as Record<string, unknown>;
    assert.deepEqual(wire.activeGoal, chat.activeGoal);
    chat.activeGoal = undefined;
    assert.equal((managedChatPresentationForWire(chat) as unknown as Record<string, unknown>).activeGoal, null);
  });
});
