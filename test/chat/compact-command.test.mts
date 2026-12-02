import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Window } from 'happy-dom';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';
import { compactChatHistory } from '../../src/chat/context/compact-command.ts';
import { getContextBudget } from '../../src/chat/context-usage.ts';
import { sendMessageWithTools } from '../../src/chat/messaging.ts';
import { parseCompactSlashInput } from '../../src/chat/context/parse-compact-command.ts';
import { estimateTokensFromText } from '../../src/chat/prompts/token-estimate-core.ts';
import { resetSessionPersistenceForTests, setSessionStateForTests } from '../../src/state/sessions.ts';
import type { Chat, Message } from '../../src/types.ts';
import { compactionDividerLabel } from '../../src/ui/compaction-divider.ts';
import { closeContextUsageBreakdown } from '../../src/ui/context-usage-breakdown.ts';
import { getLastContextBudget, initContextUsageRing, refreshContextUsageRing } from '../../src/ui/context-usage-ring.ts';
import { resetToastsForTests } from '../../src/ui/toast.ts';

function chatWithTurns(turns: number): Chat {
  const history: Message[] = [];
  for (let index = 0; index < turns; index += 1) {
    history.push({ role: 'user', content: `request ${index} ${'old context '.repeat(500)}` });
    history.push({ role: 'assistant', content: `answer ${index}` });
  }
  return {
    id: 'compact-test-chat',
    name: 'Compact test',
    createdAt: 1,
    updatedAt: 1,
    modelId: 'unknown-context-fixture',
    history,
  };
}

describe('/compact command', () => {
  test('parses the command, focus notes, and aliases without accepting partial tokens', () => {
    assert.deepEqual(parseCompactSlashInput('/compact'), { notes: null });
    assert.deepEqual(parseCompactSlashInput('/compress keep decisions'), {
      notes: 'keep decisions',
    });
    assert.deepEqual(parseCompactSlashInput('/summarize'), { notes: null });
    assert.equal(parseCompactSlashInput('/compacted'), null);
    assert.equal(parseCompactSlashInput('compact'), null);
  });

  test('writes a manual checkpoint with no known model window and preserves the transcript rows', async () => {
    const chat = chatWithTurns(4);
    const originalLength = chat.history.length;

    const result = await compactChatHistory(chat, 'keep the API decisions');

    assert.equal(result.ok, true);
    assert.equal(chat.history.length, originalLength + 1);
    assert.equal(chat.history.some((row) => row.role === 'user' && row.content === '/compact'), false);
    const notice = chat.history.at(-1);
    assert.equal(notice?.role, 'context');
    if (notice?.role === 'context') {
      assert.equal(notice.compaction?.trigger, 'manual');
      assert.match(notice.compaction?.summary ?? '', /keep the API decisions/);
    }
    const budget = await getContextBudget({ chat });
    assert.equal(budget.limit, null);
    assert.ok(budget.breakdown.some(row => row.key === 'compressed'));
    assert.ok(budget.used < (notice?.role === 'context' ? notice.compactionContextUsage!.before : 0));
  });

  test('does not append a renderer-only checkpoint to a server-managed transcript', async () => {
    const chat = { ...chatWithTurns(4), chatCommandVersion: 1 as const };
    assert.equal((await compactChatHistory(chat)).ok, false);
    assert.equal(chat.history.length, 8);
  });

  test('concurrent compactions cannot both append a checkpoint from the same history', async () => {
    const chat = chatWithTurns(4);
    const results = await Promise.all([compactChatHistory(chat), compactChatHistory(chat)]);
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(chat.history.length, 9);
  });

  test('Compact now and /compact update the wheel and open popover before another request', async () => {
    const dom = new Window();
    installHappyDomGlobals(dom);
    const chat = chatWithTurns(4);
    chat.modelInfo = { context_length: 100_000 };
    chat.history[7] = { role: 'assistant', content: 'answer 3', usage: { prompt_tokens: 30_000, completion_tokens: 500 } };
    setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
    document.body.innerHTML = `
      <textarea id="msgInput"></textarea>
      <button id="contextUsageRing"><svg class="context-usage-ring__svg"></svg></button>
      <div id="contextUsageBreakdown" class="hidden"></div>`;
    const ring = document.querySelector<HTMLButtonElement>('#contextUsageRing')!;
    const panel = document.getElementById('contextUsageBreakdown')!;
    const summary = () => panel.querySelector('.context-usage-breakdown__summary strong')?.textContent;
    const until = async (ready: () => boolean) => {
      for (let attempt = 0; attempt < 100 && !ready(); attempt++) await delay(10);
      assert.ok(ready(), 'context UI finished updating');
    };
    try {
      initContextUsageRing();
      refreshContextUsageRing();
      await until(() => getLastContextBudget()?.used === 30_500);
      ring.click();
      assert.equal(summary(), '30,500');
      panel.querySelector<HTMLButtonElement>('[data-context-action="compact"]')!.click();
      await until(() => summary()?.startsWith('~') === true);
      const notice = chat.history.at(-1);
      assert.ok(notice?.role === 'context');
      const current = getLastContextBudget()!;
      assert.ok(current.used < 30_500);
      assert.equal(current.lastTurnTotalTokens, 30_500, 'last request usage remains visible');
      assert.equal(notice.compactionContextUsage?.after, current.used);
      assert.ok(compactionDividerLabel(notice).includes(`30,500 → ${summary()} tokens`));
      assert.ok(ring.getAttribute('aria-label')!.includes(`${summary()} of`));
      const draft = 'x'.repeat(40);
      const withDraft = await getContextBudget({ chat, pendingComposerText: draft, pendingAttachmentTokens: 25 });
      assert.equal(withDraft.used, current.used + estimateTokensFromText(draft) + 25);

      const reopened = JSON.parse(JSON.stringify(chat)) as Chat;
      assert.equal((await getContextBudget({ chat: reopened })).used, current.used);
      reopened.history.push({ role: 'assistant', content: 'New reply', usage: { prompt_tokens: 12_000, completion_tokens: 45 } });
      assert.equal((await getContextBudget({ chat: reopened })).used, 12_045);

      const slashChat = { ...chatWithTurns(4), id: 'slash-fixture', modelInfo: chat.modelInfo };
      setSessionStateForTests({ version: 6, activeId: slashChat.id, sidebarCollapsed: false, chats: [slashChat] });
      const input = document.querySelector<HTMLTextAreaElement>('#msgInput')!;
      input.value = '/compact keep decisions';
      await sendMessageWithTools();
      assert.equal(input.value, '');
      const slashNotice = slashChat.history.at(-1);
      assert.ok(slashNotice?.role === 'context');
      const expected = `~${slashNotice.compactionContextUsage!.after.toLocaleString()}`;
      await until(() => summary() === expected && ring.getAttribute('aria-label')!.includes(`${expected} of`));
    } finally {
      closeContextUsageBreakdown();
      resetToastsForTests();
      resetSessionPersistenceForTests();
      setSessionStateForTests(null);
      await dom.happyDOM.close();
    }
  });
});
