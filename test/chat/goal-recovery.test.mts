import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mountGraphiteThreadHeader } from '../../src/ui/thread-card.ts';
import { createEmptyChatObject, flushScheduledSessionSaveForTests, setSessionStateForTests } from '../../src/state/sessions.ts';
import { setGoalContinuationForTests, setGoalEvalAgentImplForTests } from '../../src/chat/goal/evaluate.ts';
import { closeAllPopovers } from '../../src/ui/components/popover.ts';

test('the thread menu reopens a historical completion and displays both decisions', async t => {
  t.after(() => {
    closeAllPopovers();
    setGoalContinuationForTests(null);
    setGoalEvalAgentImplForTests(null);
    flushScheduledSessionSaveForTests();
    setSessionStateForTests(null);
  });
  document.body.innerHTML = '<header id="graphiteThreadHeader"></header>';
  window.location.hash = '#/app/code/chat';
  const chat = createEmptyChatObject('model', '/tmp/test-goal');
  chat.history = [{ role: 'user', content: 'Finish the editor' }];
  chat.activeGoal = { conditionText: 'Finish the editor', startedAt: 1, turnCount: 5, tokenBaseline: 0,
    achieved: true, lastReason: 'Image rendering passed' };
  setSessionStateForTests({ version: 5, activeId: chat.id, chats: [chat], groups: [] });
  const sent: string[] = [];
  setGoalContinuationForTests(async (_chat, message) => { sent.push(message); });
  setGoalEvalAgentImplForTests(async () => ({
    raw: '', tools: [], decision: { met: false, reason: 'Finish styles', checks: [
      { requirement: 'Text styles', method: 'interaction', status: 'open', detail: 'Implement apply', evidence: [] },
    ] },
  }));
  mountGraphiteThreadHeader();
  function button(label: string) {
    const match = Array.from(document.querySelectorAll('button')).find(node => node.textContent === label && !node.hidden);
    assert.ok(match, 'Missing button ' + label + ' in ' + document.body.textContent);
    return match;
  }
  button('Goal').click();
  await t.waitFor(() => assert.ok(document.querySelector('.graphite-goal-card')));
  button('Review changes');
  button('Reopen goal').click();
  await t.waitFor(() => assert.equal(sent.length, 1));
  assert.match(sent[0], /Text styles: Implement apply/);
  assert.equal(chat.activeGoal.achieved, undefined);
  button('Goal').click();
  await t.waitFor(() => assert.ok(document.querySelector('.graphite-goal-card')));
  const history = document.querySelector('.graphite-goal-card__history')!.textContent;
  assert.match(history, /Image rendering passed/);
  assert.match(history, /Text styles · open/);
  button('Resume loop');
});
