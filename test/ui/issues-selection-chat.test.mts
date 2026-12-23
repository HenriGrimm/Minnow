import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, seedMinimalSession, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { addIssue, findIssueById, setIssuesStateForTests, updateIssue } from '../../src/state/issues-store.ts';
import { sessionState } from '../../src/state/sessions.ts';
import { runIssueWorkspaceChat } from '../../src/chat/issues/workspace-chat.ts';
import { markIssuesReviewForChatComplete } from '../../src/chat/issues/chat-review.ts';
import type { sendProgrammaticChatText } from '../../src/chat/messaging.ts';

const sends: Parameters<typeof sendProgrammaticChatText>[] = [];
mock.module('../../src/chat/messaging.ts', { namedExports: {
  sendProgrammaticChatText: async (...args: Parameters<typeof sendProgrammaticChatText>) => { sends.push(args); },
} });

const win = new Window();
installHappyDomGlobals(win);
seedMinimalSession('selection');
setStorageModeForTests('localStorage');
setWorkspaceFromServer({ path: '/repo', label: 'Project', isDefault: false });
setIssuesStateForTests({ version: 2, schemaRevision: 3, nextId: 1, issues: [] });
after(async () => {
  setIssuesStateForTests(null);
  await teardownHappyDomAsync(win);
});
const model = { modelId: 'test-model' };

test('one send and one shared chat carry all selected issues, refs and review transitions', async () => {
  const ids = ['Search', 'Filter', 'Sort'].map(title => {
    const { id } = addIssue({ title, description: `Fix ${title}`, workspacePath: '/repo' });
    updateIssue(id, { codeRefs: [{ path: `${title}.ts`, snippet: title }] });
    return id;
  });
  const other = addIssue({ title: 'Unselected', workspacePath: '/repo' });
  const before = sessionState!.chats.length;
  const result = await runIssueWorkspaceChat([...ids, ids[0]], 'build', undefined, model);
  assert.ok(result.ok, result.error);
  assert.equal(sessionState!.chats.length, before + 1);
  assert.equal(sends.length, 1);
  const [chat, text, options] = sends[0];
  assert.equal(chat.id, result.chatId);
  assert.equal(options?.issue, undefined);
  assert.equal(new Set(options?.validAttachments?.map(ref => ref.id)).size, 3);
  assert.deepEqual(options?.validAttachments?.map(ref => ref.text), ['Search', 'Filter', 'Sort']);
  assert.deepEqual(text.split('\n').filter(line => line.startsWith('Issue: ')), ids.map(id => `Issue: ${id}`));
  assert.ok(!text.includes('Unselected'));
  assert.ok(!findIssueById(other.id)?.chatIds?.length);
  for (const id of ids) {
    const card = findIssueById(id)!;
    assert.ok(text.includes(card.description));
    assert.deepEqual(card.chatIds, [chat.id]);
    assert.equal(card.status, 'in_progress');
    assert.equal(card.activity?.filter(event => event.kind === 'chat-started').length, 1);
  }
  assert.deepEqual(markIssuesReviewForChatComplete(chat.id, 'completed').sort(), [...ids].sort());
});

test('a stale, closed or incompatible target never starts a partial chat', async () => {
  const open = addIssue({ title: 'Open', workspacePath: '/repo' });
  const closed = addIssue({ title: 'Closed', workspacePath: '/repo', status: 'done' });
  const foreign = addIssue({ title: 'Elsewhere', workspacePath: '/other' });
  const before = sessionState!.chats.length;
  const count = sends.length;
  for (const id of ['MISSING-42', closed.id, foreign.id]) {
    const result = await runIssueWorkspaceChat([open.id, id], 'build', undefined, model);
    assert.equal(result.ok, false);
  }
  assert.equal(sessionState!.chats.length, before);
  assert.equal(sends.length, count);
  assert.ok(!findIssueById(open.id)?.chatIds?.length);
});
