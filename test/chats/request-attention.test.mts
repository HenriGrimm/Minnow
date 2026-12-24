import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { installHappyDomGlobals, setupMinimalComposerDom } from '../os/dom-helpers.mts';
import { captureDirtyTrackingShadowForTests, createEmptyChatObject, resetSessionPersistenceForTests, saveSessionsNow, setDirtyTrackingVerifierForcedForTests, setSessionStateForTests, getSessionDirtyTrackingForTests, waitForSessionSaveForTests } from '../../src/state/sessions.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { defaultSessionState } from '../../src/config/defaults.ts';
import { notifyManagedChatMetadata, notifyManagedChatView } from '../../src/chat/managed-chat-view.ts';
import { focusManagedChatRequest, startManagedChatRequests, syncManagedChatRequests } from '../../src/ui/managed-chat-requests.ts';
import { captureAgentConversationFocus } from '../../src/ui/agent-conversation.ts';
import { resetQuestionCardsModalForTests } from '../../src/ui/question-cards-modal.ts';
import { setSharedChatHost } from '../../src/ui/shared-chat-host-state.ts';
import { handleComposerPrimaryAction, refreshComposerStreamingAffordance, shouldAllowComposerPrimaryAction, syncComposerFromStreamingState } from '../../src/ui/composer-send.ts';
import { resolveAgentAncestorDotStates, resolveChatItemDotState, syncChatItemDotsInDom, type ChatItemDotContext } from '../../src/ui/chat-item-dot.ts';
import type { Chat } from '../../src/types.ts';
import type { ChatRequest } from '../../server/chats/contracts.d.ts';

const originalFetch = globalThis.fetch;
installHappyDomGlobals(window as unknown as import('happy-dom').Window);
Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: window.sessionStorage });
let dispose: (() => void) | undefined;
const records = new Map<string, ChatRequest[]>();
let posts: { chatId: string; requestId?: string; body: any }[] = [];
function chat(id: string, parentId?: string): Chat {
  const value = createEmptyChatObject('model', 'C:/fixture'); value.id = id; value.name = id; value.chatCommandVersion = 1;
  if (parentId) value.agentConversation = { version: 1, childChatId: id, parentChatId: parentId, rootChatId: 'parent', journalOwnerId: 'parent', origin: 'delegated', createdAt: 1, capabilities: { canSend: true, canStop: true, canChooseModel: true } };
  return value;
}
function request(chatId: string, requestId: string, kind: 'approval' | 'question' = 'question'): ChatRequest {
  return { version: 1, chatId, requestId, executionId: `execution-${chatId}`, toolCallId: `tool-${requestId}`, kind, state: 'pending', createdAt: 1, title: kind === 'approval' ? 'Allow save_file?' : 'Question from agent',
    presentation: kind === 'approval' ? { toolName: 'save_file', arguments: { path: 'src/example.ts', content: '<script>text only</script>' }, workspaceRoot: 'C:/fixture' } : { question: { questions: [{ id: 'choice', prompt: `Choose for ${chatId}`, options: [{ id: 'a', label: 'First' }, { id: 'b', label: 'Second' }] }] } } };
}
function setup(chats: Chat[], activeId = chats[0]!.id): HTMLElement {
  document.body.replaceChildren(); setupMinimalComposerDom(document); sessionStorage.clear();
  const shell = document.getElementById('mainColumn')!; shell.className = 'main-column';
  const host = document.createElement('div'); host.id = 'questionHost'; host.className = 'question-host'; host.hidden = true;
  shell.append(host, document.getElementById('msgInput')!, document.getElementById('sendBtn')!);
  setSessionStateForTests({ ...defaultSessionState(), chats, activeId }); notifyManagedChatView(activeId);
  globalThis.fetch = (async (url, options) => {
    const path = String(url).split('?')[0]!, match = /^\/api\/chats\/([^/]+)\/requests(?:\/([^/]+)\/respond)?$/.exec(path);
    if (match) {
      const chatId = decodeURIComponent(match[1]!);
      if (match[2]) {
        const body = JSON.parse(String(options?.body)), requestId = decodeURIComponent(match[2]); posts.push({ chatId, requestId, body });
        const old = records.get(chatId)!.find(item => item.requestId === requestId)!;
        const saved: ChatRequest = { ...old, state: 'answered', settledAt: 2, answerCommandId: body.clientRequestId };
        records.set(chatId, records.get(chatId)!.map(item => item.requestId === requestId ? saved : item)); return Response.json({ request: saved });
      }
      const requests = records.get(chatId) ?? [];
      return Response.json({ requests, pendingCount: requests.filter(item => item.state === 'pending').length, nextCursor: null, truncated: false });
    }
    if (path.endsWith('/commands')) { posts.push({ chatId: path.split('/')[3]!, body: JSON.parse(String(options?.body)) }); return Response.json({ receipt: { commandId: 'stop', chatId: path.split('/')[3], state: 'settled', revision: 1 } }); }
    throw new Error(`Unexpected request ${path}`);
  }) as typeof fetch;
  return document.getElementById('chatArea')!;
}
async function idle(): Promise<void> { await new Promise(resolve => setTimeout(resolve, 10)); }
async function until(check: () => boolean): Promise<void> { for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(check(), 'Expected UI operation to settle'); }
function panel(id: string): HTMLElement { return [...document.querySelectorAll<HTMLElement>('.managed-chat-request')].find(node => node.dataset.requestId === id)!; }
function questionPopup(): HTMLElement { return document.querySelector<HTMLElement>('#questionHost .question-cards-panel')!; }
function clickText(root: HTMLElement, text: string): void { const target = [...root.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === text); assert.ok(target, text); target.click(); }
afterEach(() => { dispose?.(); dispose = undefined; resetQuestionCardsModalForTests(); globalThis.fetch = originalFetch; records.clear(); posts = []; setDirtyTrackingVerifierForcedForTests(false); resetSessionPersistenceForTests(); setSessionStateForTests(null); setStorageModeForTests(null); document.body.replaceChildren(); });

test('interrupted work waits automatically and only asks for confirmation when the host needs it', async () => {
  const owner = chat('recovery-ui'), area = setup([owner]);
  const viewport = document.createElement('div'); viewport.className = 'chat-viewport';
  const notices = document.createElement('div'); notices.className = 'composer-notices';
  const approvalSlot = document.createElement('div'); approvalSlot.id = 'toolApprovalHost'; approvalSlot.hidden = true;
  const todo = document.createElement('details'); todo.className = 'chat-todo-panel';
  document.getElementById('mainColumn')!.prepend(viewport);
  viewport.append(area, notices, todo); notices.append(approvalSlot);
  const normalFetch = globalThis.fetch;
  const review = { executionId: 'stopped-turn', revision: 'review', checkout: 'C:/fixture', ownerReleased: false,
    checkpoints: [{ checkpointId: 'write', cwd: 'C:/fixture', pre: { sha: 'saved-baseline' } }],
    operations: [{ invocationId: 'write', toolName: 'apply_patch', targets: ['effect.txt'], receiptId: null }] };
  globalThis.fetch = async (url, options) => {
    if (!String(url).endsWith('/recovery')) return normalFetch(url, options);
    if (!options?.body) return Response.json(review);
    posts.push({ chatId: owner.id, body: JSON.parse(String(options.body)) }); return Response.json({ receipt: {} });
  };
  syncManagedChatRequests(owner, area);
  owner.agentExecution = { executionId: review.executionId, status: 'recovery_required' }; syncManagedChatRequests(owner, area);
  assert.match(notices.textContent!, /Waiting for interrupted work to stop/);
  assert.equal(notices.nextElementSibling, todo);
  assert.equal(notices.querySelector('.managed-chat-recovery button'), null);
  owner.agentExecution.needsManualRecovery = true;
  syncManagedChatRequests(owner, area);
  assert.equal(notices.querySelector('textarea'), null);
  assert.doesNotMatch(notices.textContent!, /saved-baseline|effect\.txt/);
  clickText(notices, 'Confirm stopped'); await until(() => notices.textContent!.includes('You can continue this chat.'));
  assert.equal(posts.length, 1);
  assert.deepEqual([posts[0]!.body.executionId, posts[0]!.body.revision, posts[0]!.body.note], ['stopped-turn', 'review', undefined]);
});

test('two child questions keep independent selections and answers across chat switching', async () => {
  const parent = chat('parent'), one = chat('child-one', parent.id), two = chat('child-two', parent.id);
  const first = request(one.id, 'question-one'), second = request(two.id, 'question-two'); records.set(one.id, [first]); records.set(two.id, [second]);
  for (const item of [first, second]) (item.presentation.question as any).questions[0].allow_multiple = true;
  one.agentRequestSummary = [{ requestId: first.requestId, kind: 'question' }]; two.agentRequestSummary = [{ requestId: second.requestId, kind: 'question' }];
  const area = setup([parent, one, two], one.id); dispose = startManagedChatRequests(); syncManagedChatRequests(one, area); await idle();
  assert.equal(area.querySelector('input'), null); assert.equal(panel(first.requestId), undefined);
  assert.equal(document.getElementById('mainColumn')!.classList.contains('main-column--question-pending'), true);
  questionPopup().querySelector<HTMLInputElement>('input[value="a"]')!.click();
  const saved = questionPopup(); area.replaceChildren(); setSessionStateForTests({ ...defaultSessionState(), chats: [parent, one, two], activeId: two.id }); notifyManagedChatView(two.id); syncManagedChatRequests(two, area); await idle();
  questionPopup().querySelector<HTMLInputElement>('input[value="b"]')!.click(); clickText(questionPopup(), 'Continue'); await until(() => records.get(two.id)![0]!.state === 'answered'); await idle();
  assert.equal(records.get(two.id)![0]!.state, 'answered'); assert.equal(records.get(one.id)![0]!.state, 'pending');
  area.replaceChildren(); setSessionStateForTests({ ...defaultSessionState(), chats: [parent, one, two], activeId: one.id }); notifyManagedChatView(one.id); syncManagedChatRequests(one, area); await idle();
  assert.equal(questionPopup(), saved); assert.equal(saved.querySelector<HTMLInputElement>('input[value="a"]')!.checked, true);
  clickText(saved, 'Continue'); await until(() => records.get(one.id)![0]!.state === 'answered'); await idle();
  assert.deepEqual(posts.map(item => [item.chatId, item.requestId, item.body.answer.answers[0].selectedIds]), [[two.id, second.requestId, ['b']], [one.id, first.requestId, ['a']]]);
  assert.deepEqual(getSessionDirtyTrackingForTests().dirtyChatIds, []);
});

test('approvals show exact arguments safely and only Allow once or Deny for their owning request', async () => {
  const owner = chat('approval-child'), first = request(owner.id, 'approval-one', 'approval'), second = request(owner.id, 'approval-two', 'approval'); records.set(owner.id, [first, second]);
  owner.agentRequestSummary = [first, second].map(item => ({ requestId: item.requestId, kind: item.kind }));
  const area = setup([owner]); dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  assert.equal(panel(first.requestId).querySelector('script'), null); assert.match(panel(first.requestId).querySelector('pre')!.textContent!, /<script>text only/);
  assert.deepEqual([...panel(first.requestId).querySelectorAll('button')].map(node => node.textContent), ['Allow once', 'Deny']);
  clickText(panel(first.requestId), 'Allow once'); await until(() => records.get(owner.id)![0]!.state === 'answered'); await idle(); assert.equal(panel(second.requestId).querySelector('form')!.hidden, false);
  clickText(panel(second.requestId), 'Deny'); await until(() => records.get(owner.id)![1]!.state === 'answered'); await idle();
  assert.deepEqual(posts.map(item => [item.requestId, item.body.answer.decision]), [[first.requestId, 'allow_once'], [second.requestId, 'deny']]);
});

test('approval buttons read the same in both layouts and say what Allow for this chat covers', async () => {
  const owner = chat('approval-copy');
  const approval = (id: string, grant: { key: string; label: string }, toolName: string): ChatRequest => ({ ...request(owner.id, id, 'approval'), title: 'Run a command?',
    presentation: { toolName, arguments: { command: 'npm test' }, workspaceRoot: 'C:/fixture',
      action: { detail: 'npm test', reasons: [], risk: 'elevated', kind: 'shell', grant } } });
  const npm = approval('copy-npm', { key: 'shell:npm', label: '`npm` commands' }, 'execute_command');
  const bare = approval('copy-bare', { key: 'tool:issue_delete', label: 'issue_delete' }, 'issue_delete');
  records.set(owner.id, [npm, bare]);
  owner.agentRequestSummary = [npm, bare].map(item => ({ requestId: item.requestId, kind: item.kind }));
  const area = setup([owner]);
  const labels = (id: string) => [...panel(id).querySelectorAll('button')].map(node => node.textContent);
  const caption = (id: string) => panel(id).querySelector<HTMLElement>('.managed-chat-request__grant-note');
  dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  assert.deepEqual(labels(npm.requestId), ['Allow once', 'Allow for this chat', 'Deny']);
  assert.equal(caption(npm.requestId)?.textContent, 'Allow for this chat skips this prompt for npm commands.');
  assert.equal(caption(npm.requestId)?.querySelector('code')?.textContent, 'npm');
  assert.equal(caption(bare.requestId)?.textContent, 'Allow for this chat skips this prompt for “Delete issue”.');
  const scope = panel(npm.requestId).querySelector('.managed-chat-request__scope')!.textContent!;
  assert.equal(scope.includes('execute_command'), false, scope);
  assert.equal(scope.includes('Run'), true, scope);
  dispose(); dispose = undefined;
  // The graphite thread layout shows the same three choices.
  const split = document.createElement('div'); split.id = 'workspaceSplit';
  const header = document.createElement('div'); header.id = 'graphiteThreadHeader';
  area.replaceWith(split); split.append(header, area);
  dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  assert.deepEqual(labels(npm.requestId), ['Allow once', 'Allow for this chat', 'Deny']);
  assert.equal(panel(npm.requestId).textContent!.includes('thread'), false);
});

test('ordinary creation shows the full first message before the one-time Create chat action', async () => {
  const owner = chat('ordinary-confirmation');
  owner.composerDraft = 'Do not interrupt this draft';
  const firstMessage = 'Review <example> safely.\nInclude the changelog section.';
  const approval: ChatRequest = { ...request(owner.id, 'create-root', 'approval'), title: 'Create a new chat?',
    presentation: { ordinaryChatConsent: 'fixture', toolName: 'chat_create', arguments: {
      title: 'Release review', model: { providerId: 'fixture', modelId: 'model' }, checkout: 'C:/fixture', firstMessage, reportBack: true,
    } } };
  records.set(owner.id, [approval]);
  owner.agentRequestSummary = [{ requestId: approval.requestId, kind: 'approval' }];
  const area = setup([owner]); dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  const card = panel(approval.requestId);
  assert.equal(card.querySelector('details')!.open, true);
  assert.ok(card.querySelector('pre')!.textContent!.includes(firstMessage));
  assert.equal(card.querySelector('example'), null);
  assert.deepEqual([...card.querySelectorAll('button')].map(node => node.textContent), ['Create chat', 'Deny']);
  clickText(card, 'Create chat'); await until(() => records.get(owner.id)![0]!.state === 'answered');
  assert.equal(posts[0]!.body.answer.decision, 'allow_once');
  assert.equal(owner.composerDraft, 'Do not interrupt this draft');
});

for (const surface of ['Code', 'mobile'] as const) {
  test(`live approval docks beside the ${surface} composer without displaying saved receipts`, async () => {
    const owner = chat('docked-owner'), other = chat('other-chat');
    const area = setup([owner, other]);
    const slot = document.createElement('div'); slot.id = 'toolApprovalHost'; slot.hidden = true;
    const main = document.getElementById('mainColumn')!;
    const shell = surface === 'mobile' ? document.createElement('section') : main;
    if (surface === 'mobile') {
      shell.className = 'shared-chat-host';
      document.body.append(shell);
      setSharedChatHost({ chatId: owner.id, shell, transcript: area });
    }
    shell.append(area, slot);
    try {
      dispose = startManagedChatRequests();
      await idle();
      const approval = request(owner.id, 'docked-approval', 'approval');
      const receipt: ChatRequest = { ...request(owner.id, 'older-answer'), state: 'answered', settledAt: 2, answerCommandId: 'saved-answer' };
      records.set(owner.id, [approval, receipt]);
      owner.agentRequestSummary = [{ requestId: approval.requestId, kind: 'approval' }];
      notifyManagedChatMetadata(owner.id);
      await until(() => Boolean(panel(approval.requestId)));
      const dock = slot.previousElementSibling as HTMLElement;
      assert.equal(dock.hidden, false);
      assert.ok(dock.classList.contains('managed-chat-requests--docked'));
      assert.ok(dock.contains(panel(approval.requestId)));
      assert.equal(panel(receipt.requestId), undefined);
      syncManagedChatRequests(other, area);
      assert.ok(!dock.isConnected);
      syncManagedChatRequests(owner, area);
      assert.equal(slot.previousElementSibling, dock);
      clickText(dock, 'Allow once');
      await until(() => area.contains(dock));
      assert.equal(dock.hidden, true);
      assert.equal(panel(approval.requestId), undefined);
      assert.equal(panel(receipt.requestId), undefined);
      assert.equal(posts[0]?.chatId, owner.id);
    } finally {
      setSharedChatHost(null);
    }
  });
}

test('saved questions stay at their tool rows and reconnect finds new requests', async () => {
  const owner = chat('reconnect-child'), first = request(owner.id, 'old-answer'), expired = request(owner.id, 'expired');
  records.set(owner.id, [{ ...first, state: 'answered', settledAt: 2, answerCommandId: 'answer' }, { ...expired, state: 'expired', settledAt: 2 }]);
  owner.agentRequestSummary = [{ requestId: first.requestId, kind: 'question' }, { requestId: expired.requestId, kind: 'question' }];
  const area = setup([owner]);
  area.innerHTML = `<div class="msg user">Start of chat</div><details><summary>Work</summary><div class="tool-call-msg" data-tool-call-id="${first.toolCallId}"><details><summary class="tool-call-summary">Ask</summary></details></div></details>`;
  dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  assert.equal(area.firstElementChild?.textContent, 'Start of chat');
  assert.equal(area.querySelector('.managed-chat-request'), null);
  assert.equal(questionPopup(), null);
  assert.deepEqual(owner.agentRequestSummary, []);
  await focusManagedChatRequest(owner.id, first.requestId);
  assert.equal(document.activeElement, area.querySelector('.tool-call-summary'));
  assert.equal(area.querySelector('details')!.open, true);
  const next = request(owner.id, 'new-after-reconnect'); records.set(owner.id, [next]); window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-reconnected')); await idle();
  await focusManagedChatRequest(owner.id, next.requestId);
  assert.equal(document.activeElement, questionPopup().querySelector('input'));
});

test('lost answer receipt retries the same identity; a subsequent delayed pending snapshot cannot resurrect it', async () => {
  const owner = chat('retry-child'), pending = request(owner.id, 'retry-answer', 'approval'); owner.agentRequestSummary = [{ requestId: pending.requestId, kind: 'approval' }]; records.set(owner.id, [pending]);
  const area = setup([owner]); const normal = globalThis.fetch; let attempts = 0;
  globalThis.fetch = (async (url, options) => { if (String(url).endsWith('/respond') && ++attempts === 1) { await normal(url, options); throw new TypeError('Connection lost after commit'); } return normal(url, options); }) as typeof fetch;
  dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle(); clickText(panel(pending.requestId), 'Allow once'); await until(() => posts.length === 2); await idle();
  assert.equal(posts.length, 2); assert.equal(posts[0]!.body.clientRequestId, posts[1]!.body.clientRequestId); assert.equal(panel(pending.requestId), undefined);
  records.set(owner.id, [pending]); window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-reconnected')); await idle();
  assert.equal(panel(pending.requestId), undefined); assert.deepEqual(owner.agentRequestSummary, []);
});

test('ordinary raw chat summaries display durable requests without taking ownership of history or draft', async () => {
  const owner = chat('raw-parent'); delete owner.chatCommandVersion; owner.composerDraft = 'Keep this draft'; owner.history = [{ role: 'user', content: 'Keep this transcript' }];
  const pending = request(owner.id, 'raw-approval', 'approval'); records.set(owner.id, [pending]); owner.agentRequestSummary = [{ requestId: pending.requestId, kind: 'approval' }];
  pending.presentation = { name: 'agent_send_message', argsHash: 'hash', argsPreview: '{"chat_id":"target","message":"Review this change"}' };
  const area = setup([owner]); const history = owner.history; dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  assert.match(panel(pending.requestId).textContent!, /Action: agent send message/); assert.doesNotMatch(panel(pending.requestId).textContent!, /agent_send_message/); assert.match(panel(pending.requestId).querySelector('pre')!.textContent!, /Review this change/);
  clickText(panel(pending.requestId), 'Deny'); await until(() => records.get(owner.id)![0]!.state === 'answered'); await idle();
  assert.equal(owner.history, history); assert.equal(owner.composerDraft, 'Keep this draft'); assert.equal(owner.chatCommandVersion, undefined); assert.equal(owner.agentExecution, undefined);
});

test('the composer stops a paused parent and its descendants without transcript stop controls', async () => {
  const parent = chat('stop-parent'), child = chat('stop-child', parent.id); parent.agentExecution = { executionId: 'paused-parent', status: 'waiting_for_input' }; child.agentExecution = { executionId: 'running-child', status: 'running' };
  const area = setup([parent, child]); dispose = startManagedChatRequests(); syncManagedChatRequests(parent, area); await idle();
  assert.equal(area.querySelector<HTMLElement>('.managed-chat-requests')!.hidden, true);
  assert.doesNotMatch(area.textContent!, /Stop chat|Stop agents|Stop requested|Stopping/);
  syncComposerFromStreamingState();
  const stop = document.getElementById('sendBtn') as HTMLButtonElement;
  assert.equal(stop.dataset.mode, 'stop'); assert.equal(stop.disabled, false);
  assert.equal(shouldAllowComposerPrimaryAction(''), true);
  stop.addEventListener('click', handleComposerPrimaryAction); stop.click();
  await until(() => posts.length === 1);
  assert.deepEqual(posts.map(item => [item.body.action, item.body.scope, item.body.executionId]), [['stop', 'tree', 'paused-parent']]);
});

test('the composer keeps Stop for nested agents after the parent finishes and restores Send when they settle', async () => {
  const parent = chat('finished-parent'), child = chat('finished-child', parent.id), grandchild = chat('working-grandchild', child.id), unrelated = chat('unrelated-work');
  parent.agentExecution = { executionId: 'finished-parent-turn', status: 'completed' };
  child.agentExecution = { executionId: 'finished-child-turn', status: 'completed' };
  grandchild.agentExecution = { executionId: 'waiting-grandchild', status: 'waiting_for_host' };
  unrelated.agentExecution = { executionId: 'unrelated-turn', status: 'running' };
  const area = setup([parent, child, grandchild, unrelated]); dispose = startManagedChatRequests(); syncManagedChatRequests(parent, area); await idle();
  syncComposerFromStreamingState();
  const stop = document.getElementById('sendBtn') as HTMLButtonElement;
  assert.equal(stop.dataset.mode, 'stop'); assert.equal(stop.disabled, false);
  assert.equal(shouldAllowComposerPrimaryAction(''), true);
  const input = document.getElementById('msgInput') as HTMLTextAreaElement;
  input.value = 'A new instruction'; refreshComposerStreamingAffordance(); assert.equal(stop.getAttribute('aria-label'), 'Send message');
  // Steering keeps the same busy control (veil + working rim); only the icon swaps.
  assert.ok(stop.classList.contains('send-btn--busy')); assert.ok(!stop.classList.contains('send-btn--stop'));
  input.value = ''; refreshComposerStreamingAffordance(); assert.equal(stop.getAttribute('aria-label'), 'Stop generating');
  assert.ok(stop.classList.contains('send-btn--busy')); assert.ok(stop.classList.contains('send-btn--stop'));
  stop.addEventListener('click', handleComposerPrimaryAction); stop.click(); await until(() => posts.length === 1);
  assert.deepEqual(posts.map(item => [item.body.action, item.body.scope, item.body.executionId]), [['stop', 'tree', undefined]]);
  grandchild.agentExecution.status = 'stopped'; syncComposerFromStreamingState();
  assert.equal(stop.dataset.mode, 'send'); assert.equal(shouldAllowComposerPrimaryAction(''), false);
  assert.ok(!stop.classList.contains('send-btn--busy'));
});

test('waiting managed turns retain composer Stop without a generating stream', () => {
  const owner = chat('waiting-stop'); setup([owner]);
  const stop = document.getElementById('sendBtn') as HTMLButtonElement;
  for (const status of ['queued', 'waiting_for_model', 'waiting_for_capacity', 'waiting_for_agents', 'waiting_for_question', 'waiting_for_approval'] as const) {
    owner.agentExecution = { executionId: `turn-${status}`, status }; syncComposerFromStreamingState();
    assert.equal(stop.dataset.mode, 'stop', status); assert.equal(shouldAllowComposerPrimaryAction(''), true, status);
  }
  owner.agentExecution = { executionId: 'interrupted-turn', status: 'recovery_required' }; syncComposerFromStreamingState();
  assert.equal(stop.dataset.mode, 'send'); assert.equal(shouldAllowComposerPrimaryAction(''), false);
});

test('ancestor attention shows input and failures first, then live work, then unread replies', () => {
  const parent = chat('attention-parent'), child = chat('attention-child', parent.id), sibling = chat('attention-sibling', parent.id), grandchild = chat('attention-grandchild', child.id);
  const ctx: ChatItemDotContext = { activeChatId: parent.id, streamingChatIds: new Set([child.id]), streamPhaseByChatId: new Map(), inputPendingChatId: null };
  child.agentExecution = { executionId: 'waiting', status: 'waiting_for_host' }; sibling.agentExecution = { executionId: 'working', status: 'running' }; grandchild.agentRequestSummary = [{ requestId: 'nested-question', kind: 'question' }];
  assert.equal(resolveChatItemDotState(child, ctx), 'waiting');
  let states = resolveAgentAncestorDotStates([parent, child, sibling, grandchild], ctx); assert.equal(states.get(parent.id), 'needs-input'); assert.equal(states.get(child.id), 'needs-input');
  grandchild.agentRequestSummary = []; grandchild.turnError = true; states = resolveAgentAncestorDotStates([parent, child, sibling, grandchild], ctx); assert.equal(states.get(parent.id), 'error');
  grandchild.turnError = false; grandchild.unread = true;
  states = resolveAgentAncestorDotStates([parent, child, sibling, grandchild], ctx);
  assert.equal(states.get(child.id), 'waiting');
  assert.equal(states.get(parent.id), 'working');
  sibling.agentExecution.status = 'completed';
  states = resolveAgentAncestorDotStates([parent, child, sibling, grandchild], ctx);
  assert.equal(states.get(parent.id), 'waiting');
  child.agentExecution.status = 'completed';
  states = resolveAgentAncestorDotStates([parent, child, sibling, grandchild], ctx);
  assert.equal(states.get(parent.id), 'unread');
});

test('paged old approvals remain reachable and preserve form focus on a same-chat repaint', async () => {
  const owner = chat('paged-child'), pending = Array.from({ length: 40 }, (_, index) => request(owner.id, `paged-${String(index).padStart(3, '0')}`, 'approval'));
  records.set(owner.id, pending); owner.agentRequestSummary = pending.map(item => ({ requestId: item.requestId, kind: item.kind }));
  const area = setup([owner]), normal = globalThis.fetch;
  globalThis.fetch = (async (url, options) => {
    if (options?.method === 'POST') return normal(url, options);
    const parsed = new URL(String(url), 'http://localhost'), cursor = parsed.searchParams.get('pending_cursor');
    const remaining = pending.filter(item => !cursor || item.requestId > cursor), rows = remaining.slice(0, 32);
    return Response.json({ requests: rows, pendingCount: 40, nextCursor: remaining.length > 32 ? rows.at(-1)!.requestId : null, truncated: remaining.length > 32 });
  }) as typeof fetch;
  dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  assert.equal(area.querySelectorAll('.managed-chat-request').length, 32); assert.match(area.textContent!, /40 pending/);
  const first = panel(pending[0]!.requestId), choice = first.querySelector<HTMLButtonElement>('button')!; choice.focus(); first.querySelector('details')!.open = true;
  const restore = captureAgentConversationFocus(area, owner.id); area.replaceChildren(); syncManagedChatRequests(owner, area); restore();
  assert.equal(document.activeElement, choice); assert.equal(first.querySelector('details')!.open, true);
  await focusManagedChatRequest(owner.id, pending.at(-1)!.requestId);
  assert.equal(area.querySelectorAll('.managed-chat-request').length, 8); assert.equal(document.activeElement, panel(pending.at(-1)!.requestId).querySelector('button'));
  clickText(area, 'Previous requests'); await idle(); assert.equal(panel(pending[0]!.requestId), first); assert.equal(first.querySelector('details')!.open, true);
});

test('multi-select and Other answers use the regular question popup in place of the composer', async () => {
  const owner = chat('multi-child'), pending = request(owner.id, 'multi-request');
  pending.presentation = { question: { questions: [{ id: 'multi', prompt: 'Choose all that apply', allow_multiple: true, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }] } };
  records.set(owner.id, [pending]); owner.agentRequestSummary = [{ requestId: pending.requestId, kind: 'question' }];
  const area = setup([owner]); dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  const row = questionPopup(), send = row.querySelector<HTMLButtonElement>('.question-cards-submit')!;
  send.click(); assert.equal(posts.length, 0);
  assert.equal(area.querySelector('.managed-chat-requests')!.getAttribute('hidden'), '');
  row.querySelector<HTMLInputElement>('input[value="a"]')!.click(); row.querySelector<HTMLInputElement>('input[value="b"]')!.click();
  assert.equal(row.querySelectorAll('input:checked').length, 2);
  const text = row.querySelector<HTMLInputElement>('.question-cards-other-input')!; text.value = 'A separate answer'; text.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(row.querySelectorAll('input:checked').length, 0); send.click(); await until(() => posts.length === 1); await idle();
  assert.deepEqual(posts[0]!.body.answer.answers, [{ questionId: 'multi', selectedIds: ['__other__'], otherText: 'A separate answer' }]);
  assert.equal((document.getElementById('msgInput') as HTMLTextAreaElement).value, '');
});

test('answer failures retain the selection and a retry reuses its receipt identity', async () => {
  const owner = chat('failure-child'), pending = request(owner.id, 'failure-request', 'approval'); records.set(owner.id, [pending]); owner.agentRequestSummary = [{ requestId: pending.requestId, kind: 'approval' }];
  const area = setup([owner]), normal = globalThis.fetch; let reject = true; const attempted: string[] = [];
  globalThis.fetch = (async (url, options) => { if (String(url).endsWith('/respond')) { attempted.push(JSON.parse(String(options?.body)).clientRequestId); if (reject) return Response.json({ error: { message: 'Answer could not be saved' } }, { status: 503 }); } return normal(url, options); }) as typeof fetch;
  dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle(); clickText(panel(pending.requestId), 'Allow once');
  await until(() => attempted.length === 1); await idle(); assert.match(panel(pending.requestId).textContent!, /Answer could not be saved/); assert.equal(panel(pending.requestId).querySelector('form')!.hidden, false);
  reject = false; clickText(panel(pending.requestId), 'Allow once'); await until(() => posts.length === 1); await idle();
  assert.equal(attempted[0], attempted[1]); assert.equal(panel(pending.requestId), undefined);
});

test('ordinary root question batches use the composer popup and preserve the conversation draft', async () => {
  const owner = chat('ordinary-questions'); delete owner.chatCommandVersion;
  owner.composerDraft = 'An unfinished message'; owner.history = [{ role: 'user', content: 'Review the project' }];
  const pending = request(owner.id, 'batch-request');
  const first = (pending.presentation.question as any).questions[0];
  pending.presentation = { question: { title: 'Next steps', questions: [first, { ...first, id: 'next', prompt: 'Choose another step' }] } };
  records.set(owner.id, [pending]); owner.agentRequestSummary = [{ requestId: pending.requestId, kind: 'question' }];
  const area = setup([owner]); const history = owner.history;
  (document.getElementById('msgInput') as HTMLTextAreaElement).value = owner.composerDraft;
  dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  const popup = questionPopup(); assert.equal(popup.getAttribute('role'), 'dialog');
  assert.equal(area.querySelector('form'), null); assert.equal(popup.querySelectorAll('.question-cards-tab').length, 2);
  popup.querySelector<HTMLInputElement>('input[value="a"]')!.click();
  popup.querySelector<HTMLButtonElement>('.question-cards-next')!.click();
  popup.querySelector<HTMLInputElement>('.question-cards-card--current input[value="b"]')!.click();
  clickText(popup, 'Send answers'); await until(() => posts.length === 1); await idle();
  assert.deepEqual(posts[0]!.body.answer.answers.map((answer: any) => [answer.questionId, answer.selectedIds]), [['choice', ['a']], ['next', ['b']]]);
  assert.equal(questionPopup(), null); assert.equal(document.getElementById('mainColumn')!.classList.contains('main-column--question-pending'), false);
  assert.equal((document.getElementById('msgInput') as HTMLTextAreaElement).value, 'An unfinished message');
  assert.equal(owner.composerDraft, 'An unfinished message'); assert.equal(owner.history, history);
});

test('question save failures retain the same popup and draft for an idempotent retry', async () => {
  const owner = chat('question-retry'), pending = request(owner.id, 'question-retry-request');
  records.set(owner.id, [pending]); owner.agentRequestSummary = [{ requestId: pending.requestId, kind: 'question' }];
  const area = setup([owner]), normal = globalThis.fetch; let reject = true; const attempted: string[] = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/respond')) {
      attempted.push(JSON.parse(String(options?.body)).clientRequestId);
      if (reject) return Response.json({ error: { message: 'Answer could not be saved' } }, { status: 503 });
    }
    return normal(url, options);
  };
  dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  const popup = questionPopup(), choice = popup.querySelector<HTMLInputElement>('input[value="b"]')!;
  choice.click(); assert.equal(popup.getAttribute('aria-busy'), 'true'); assert.equal(choice.disabled, true);
  await until(() => popup.getAttribute('aria-busy') === 'false');
  assert.equal(questionPopup(), popup); assert.equal(choice.checked, true); assert.equal(choice.disabled, false);
  assert.match(popup.querySelector('.question-cards-validation')!.textContent!, /Answer could not be saved/);
  reject = false; popup.querySelector<HTMLButtonElement>('.question-cards-submit')!.click(); await until(() => posts.length === 1); await idle();
  assert.equal(attempted[0], attempted[1]); assert.equal(questionPopup(), null); assert.deepEqual(posts[0]!.body.answer.answers[0].selectedIds, ['b']);
});

test('queued questions share one normal popup and cancellation advances only its owning request', async () => {
  const owner = chat('question-queue'), first = request(owner.id, 'queue-one'), second = request(owner.id, 'queue-two');
  records.set(owner.id, [first, second]); owner.agentRequestSummary = [first, second].map(item => ({ requestId: item.requestId, kind: item.kind }));
  const area = setup([owner]); dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  const popup = questionPopup(); assert.equal(document.querySelectorAll('.question-cards-panel').length, 1);
  popup.querySelector<HTMLButtonElement>('.question-cards-icon-btn')!.click(); await until(() => questionPopup() !== popup); await idle();
  assert.deepEqual(posts.map(item => [item.requestId, item.body.answer.status]), [[first.requestId, 'cancelled']]);
  assert.equal(records.get(owner.id)![1]!.state, 'pending'); assert.equal(document.querySelectorAll('.question-cards-panel').length, 1);
  questionPopup().querySelector<HTMLInputElement>('input[value="a"]')!.click(); await until(() => posts.length === 2); await idle();
  assert.deepEqual(posts.map(item => [item.requestId, item.body.answer.status]), [[first.requestId, 'cancelled'], [second.requestId, 'answered']]);
  assert.equal(questionPopup(), null);
});

test('a malformed legacy question can be dismissed from the composer and advances to the next question', async () => {
  const owner = chat('legacy-question'), invalid = request(owner.id, 'invalid'), next = request(owner.id, 'next');
  invalid.presentation = { question: { question: 'Old question format' } };
  records.set(owner.id, [invalid, next]);
  owner.agentRequestSummary = [invalid, next].map(item => ({ requestId: item.requestId, kind: 'question' }));
  const area = setup([owner]); area.innerHTML = '<div class="msg user">Start of chat</div>';
  dispose = startManagedChatRequests(); await idle();
  const popup = questionPopup();
  assert.match(popup.textContent!, /This saved question could not be opened/);
  assert.equal(popup.querySelector('input'), null);
  assert.equal(area.querySelector('.managed-chat-request'), null);
  assert.equal(area.firstElementChild?.textContent, 'Start of chat');
  clickText(popup, 'Dismiss question');
  await until(() => Boolean(questionPopup()?.querySelector('input[value="a"]')));
  assert.deepEqual(posts.map(item => [item.requestId, item.body.answer.status]), [[invalid.requestId, 'cancelled']]);
});

for (const state of ['answered', 'expired'] as const) test(`a question ${state} on another surface dismisses its popup without another response`, async () => {
  const owner = chat(`question-${state}`), pending = request(owner.id, `external-${state}`);
  records.set(owner.id, [pending]); owner.agentRequestSummary = [{ requestId: pending.requestId, kind: 'question' }];
  const area = setup([owner]); dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  assert.ok(questionPopup());
  const settled: ChatRequest = state === 'answered' ? { ...pending, state, settledAt: 2, answerCommandId: 'sidebar-answer' } : { ...pending, state, settledAt: 2 };
  records.set(owner.id, [settled]); owner.agentRequests = [settled]; owner.agentRequestSummary = [];
  notifyManagedChatMetadata(owner.id); await idle();
  assert.equal(questionPopup(), null); assert.equal(posts.length, 0);
  assert.equal((document.getElementById('msgInput') as HTMLTextAreaElement).disabled, false);
  records.set(owner.id, [pending]); window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-reconnected')); await idle();
  assert.equal(questionPopup(), null);
});

test('Lead relay reopens the original child card, dismisses stale cards and answers only the owner', async () => {
  const lead = chat('lead'), owner = chat('export');
  lead.lead = { version: 1, projectId: 'project' };
  owner.startedByLead = lead.id;
  const pending = request(owner.id, 'original');
  pending.presentation.sourceTool = 'ask_question';
  pending.relayToLead = lead.id;
  records.set(owner.id, [pending]);
  const summary = [{ requestId: pending.requestId, kind: 'question' as const, relayToLead: lead.id }];
  owner.agentRequestSummary = summary;
  const area = setup([lead, owner]); dispose = startManagedChatRequests(); syncManagedChatRequests(lead, area);
  await until(() => Boolean(questionPopup()));
  assert.match(questionPopup().textContent!, /From export/);
  owner.agentRequestSummary = []; notifyManagedChatMetadata(owner.id); await idle();
  assert.equal(questionPopup(), null); assert.equal(posts.length, 0);
  owner.agentRequestSummary = summary; notifyManagedChatMetadata(owner.id);
  await until(() => Boolean(questionPopup()));
  questionPopup().querySelector<HTMLInputElement>('input[value="b"]')!.click();
  questionPopup().querySelector<HTMLButtonElement>('.question-cards-submit')!.click();
  await until(() => posts.length === 1); await idle();
  assert.equal(posts[0]!.chatId, owner.id);
  assert.equal(posts[0]!.requestId, 'original');
  assert.deepEqual(posts[0]!.body.answer.answers[0].selectedIds, ['b']);
  assert.equal(questionPopup(), null);
});

test('request deletion and controller teardown dismiss questions without posting a cancellation', async () => {
  const owner = chat('question-cleanup'), pending = request(owner.id, 'cleanup-question');
  records.set(owner.id, [pending]); owner.agentRequestSummary = [{ requestId: pending.requestId, kind: 'question' }];
  const area = setup([owner]); dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  assert.ok(questionPopup()); dispose(); dispose = undefined; await idle();
  assert.equal(questionPopup(), null); assert.equal(posts.length, 0);
  dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle(); assert.ok(questionPopup());
  window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-deleted', { detail: { chatId: owner.id } })); await idle();
  assert.equal(questionPopup(), null); assert.equal(posts.length, 0);
  assert.equal((document.getElementById('msgInput') as HTMLTextAreaElement).disabled, false);
});

test('unmount and deletion abort detail hydration and release controller subscriptions', async () => {
  const owner = chat('cleanup-child'); const area = setup([owner]); let signal: AbortSignal | undefined, fetches = 0;
  globalThis.fetch = (async (_url, options) => { fetches++; signal = options?.signal ?? undefined; return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })); }) as typeof fetch;
  dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle(); assert.equal(fetches, 1);
  window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-deleted', { detail: { chatId: owner.id } })); assert.equal(signal?.aborted, true); assert.equal(area.querySelector('.managed-chat-requests'), null);
  dispose(); dispose = undefined; notifyManagedChatMetadata(owner.id); window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-reconnected')); await idle(); assert.equal(fetches, 1);
});

test('a new request summary cancels stale detail hydration so every newly pending request is shown', async () => {
  const owner = chat('race-child'), first = request(owner.id, 'race-one'), second = request(owner.id, 'race-two');
  owner.agentRequestSummary = [{ requestId: first.requestId, kind: 'question' }]; records.set(owner.id, [first]);
  const area = setup([owner]), normal = globalThis.fetch; let old: ((response: Response) => void) | undefined, calls = 0;
  globalThis.fetch = (async (url, options) => { if (++calls === 1) return new Promise(resolve => { old = resolve; }); return normal(url, options); }) as typeof fetch;
  dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
  records.set(owner.id, [first, second]); owner.agentRequestSummary.push({ requestId: second.requestId, kind: 'question' }); notifyManagedChatMetadata(owner.id); await idle();
  old!(Response.json({ requests: [first], pendingCount: 1, nextCursor: null, truncated: false })); await idle();
  assert.ok(questionPopup()); assert.equal(owner.agentRequestSummary.length, 2);
  await focusManagedChatRequest(owner.id, second.requestId);
  questionPopup().querySelector<HTMLInputElement>('input[value="a"]')!.click();
  await until(() => posts.length === 1);
  assert.equal(posts[0]!.requestId, second.requestId);
});

test('collapsed ancestor and manual group dots reflect a hidden child request without creating a spinner', () => {
  const parent = chat('collapsed-parent'), child = chat('hidden-child', parent.id); parent.groupId = 'manual-group'; child.agentRequestSummary = [{ requestId: 'hidden-request', kind: 'approval' }];
  setup([parent, child]); const list = document.createElement('div'); list.id = 'chatList';
  list.innerHTML = '<div class="chat-group-header" data-group-id="manual-group"></div><div class="chat-item-row" data-chat-id="collapsed-parent"><span class="chat-item-dot"></span></div>';
  document.body.append(list); syncChatItemDotsInDom();
  const row = list.querySelector<HTMLElement>('.chat-item-row')!; assert.equal(row.dataset.dotState, 'needs-input'); assert.equal(row.hasAttribute('aria-busy'), false);
  assert.equal(list.querySelector<HTMLElement>('.chat-group-header')!.dataset.dotState, 'needs-input'); assert.equal(list.querySelector('.chat-item-dot__spinner'), null);
});

test('failed canonical turns do not add status text above the transcript or change history', () => {
  const owner = chat('failed-root');
  owner.agentExecution = { executionId: 'failed-execution', status: 'failed', error: 'Tool calling is unsupported by the selected model' };
  const history = owner.history;
  const area = setup([owner]); dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area);
  const controls = area.querySelector<HTMLElement>('.managed-chat-scopes')!;
  assert.equal(controls.hidden, true);
  assert.equal(controls.textContent, '');
  assert.equal(owner.history, history);
});

test('native saved requests remain inspect-only and never create a live response control', () => {
  const owner = chat('native-request', 'parent'); owner.agentConversation!.origin = 'native'; owner.agentRequests = [request(owner.id, 'native-question')]; owner.agentRequestSummary = [{ requestId: 'native-question', kind: 'question' }];
  const area = setup([owner]); dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area);
  assert.equal(panel('native-question'), undefined); assert.equal(questionPopup(), null); assert.equal(posts.length, 0);
});

test('request hydration and saved answers remain server projections during a later forced dirty-verifier flush', async () => {
  const owner = chat('shadow-child'), pending = request(owner.id, 'shadow-approval', 'approval'); owner.agentRequestSummary = [{ requestId: pending.requestId, kind: 'approval' }]; records.set(owner.id, [pending]);
  owner.history = [{ role: 'user', content: 'Preserve canonical history' }]; owner.composerDraft = 'Preserve draft';
  const area = setup([owner]), normal = globalThis.fetch, writes: string[] = [], warnings: string[] = [], originalWarn = console.warn;
  setStorageModeForTests('server'); setDirtyTrackingVerifierForcedForTests(true); captureDirtyTrackingShadowForTests();
  globalThis.fetch = (async (url, options) => { if (String(url).startsWith('/api/config/sessions') && options?.method) { writes.push(String(url)); return Response.json({ ok: true, revision: 1 }); } return normal(url, options); }) as typeof fetch;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    dispose = startManagedChatRequests(); syncManagedChatRequests(owner, area); await idle();
    saveSessionsNow(); await waitForSessionSaveForTests(); assert.deepEqual(writes, []);
    captureDirtyTrackingShadowForTests(); clickText(panel(pending.requestId), 'Allow once'); await until(() => posts.length === 1); await idle();
    saveSessionsNow(); await waitForSessionSaveForTests();
    assert.deepEqual(writes, []); assert.equal(warnings.some(value => value.includes('without touchChat')), false);
    assert.deepEqual(getSessionDirtyTrackingForTests().dirtyChatIds, []); assert.equal(owner.history[0]!.content, 'Preserve canonical history'); assert.equal(owner.composerDraft, 'Preserve draft');
  } finally { console.warn = originalWarn; }
});
