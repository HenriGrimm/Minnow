import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { acknowledgeLeadReady, canBecomeLead, findWorkspaceLead, leadChildState, leadSummaryText, setLeadChatsElsewhere, summarizeLeadChats, syncChatItemLeadMark, takeLeadRow } from '../../src/ui/sidebar-lead.ts';
import { isLeadUpdateMessage, parseLeadUpdate } from '../../src/ui/lead-transcript.ts';
import type { Chat, UserMessage } from '../../src/types.ts';

const chat = (id: string, extra: Partial<Chat> = {}) => ({ id, name: id, workspacePath: '/work/app', history: [], ...extra }) as unknown as Chat;

beforeEach(() => {
  const win = new Window();
  Object.assign(globalThis, { window: win, document: win.document, HTMLElement: win.HTMLElement, MouseEvent: win.MouseEvent, localStorage: win.localStorage, queueMicrotask });
});

test('the workspace Lead is found by its server role, per workspace', () => {
  const chats = [chat('a'), chat('lead', { lead: { version: 1, projectId: 'p' } }), chat('other', { workspacePath: '/work/other', lead: { version: 1, projectId: 'q' } })];
  assert.equal(findWorkspaceLead(chats, '/work/app')?.id, 'lead');
  assert.equal(findWorkspaceLead(chats, '/work/none'), undefined);
});

test('child states roll up into the Lead row', () => {
  const chats = [
    chat('lead', { lead: { version: 1, projectId: 'p' } }),
    chat('c1', { startedByLead: 'lead', agentRequestSummary: [{ requestId: 'r1', kind: 'approval' }] }),
    chat('c2', { startedByLead: 'lead', agentExecution: { status: 'completed' } as Chat['agentExecution'], unread: true }),
    chat('c3', { startedByLead: 'someone-else', agentRequestSummary: [{ requestId: 'r2', kind: 'question' }] }),
  ];
  assert.equal(leadChildState(chats[1]!), 'needs_you');
  assert.equal(leadChildState(chats[2]!), 'ready');
  const summary = summarizeLeadChats(chats, 'lead');
  assert.deepEqual(summary, { working: 0, needsYou: 1, ready: 1 });
  assert.equal(leadSummaryText(summary), '1 needs you · 1 ready');
});

test('reading the Lead clears only its observed ready reports, not child replies', () => {
  const child = chat('child', { startedByLead: 'lead', unread: true,
    agentExecution: { status: 'completed', executionId: 'first' } as Chat['agentExecution'] });
  const chats = [child, chat('other', { ...child, id: 'other', startedByLead: 'second' })];
  assert.equal(acknowledgeLeadReady(chats, 'lead'), true);
  assert.equal(summarizeLeadChats(chats, 'lead').ready, 0);
  assert.equal(summarizeLeadChats(chats, 'second').ready, 1);
  assert.equal(child.unread, true);
  child.agentExecution!.executionId = 'next';
  assert.equal(summarizeLeadChats(chats, 'lead').ready, 1);
});

test('the row offers to start a Lead, then opens it with a needs-you badge', () => {
  const list = document.createElement('div');
  const calls: string[] = [];
  const hooks = { open: (id: string) => calls.push(`open:${id}`), start: () => calls.push('start') };
  let row = takeLeadRow(list, [chat('a')], '/work/app', null, hooks);
  const button = row.querySelector<HTMLButtonElement>('.sidebar-lead__row')!;
  assert.equal(button.dataset.leadState, 'none');
  assert.equal(row.querySelector('.sidebar-lead__name')!.textContent, 'app');
  button.click();
  assert.deepEqual(calls, ['start']);

  const chats = [chat('lead', { lead: { version: 1, projectId: 'p' } }), chat('c1', { startedByLead: 'lead', agentRequestSummary: [{ requestId: 'r1', kind: 'approval' }] })];
  row = takeLeadRow(list, chats, '/work/app', 'lead', hooks);
  const opened = row.querySelector<HTMLButtonElement>('.sidebar-lead__row')!;
  assert.equal(opened.getAttribute('aria-current'), 'page');
  assert.equal(row.querySelector('.sidebar-lead__badge')!.textContent, '1');
  opened.click();
  assert.deepEqual(calls, ['start', 'open:lead']);
  assert.equal(takeLeadRow(list, chats, '', null, hooks).hidden, true, 'no workspace, no row');

  // Right-click on an existing Lead opens the chat actions; the Start row has none.
  const menus: string[] = [];
  const withMenu = { ...hooks, menu: (id: string, x: number, y: number) => menus.push(`${id}@${x},${y}`) };
  const leadButton = takeLeadRow(list, chats, '/work/app', null, withMenu).querySelector<HTMLButtonElement>('.sidebar-lead__row')!;
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 34 });
  leadButton.dispatchEvent(event);
  assert.deepEqual(menus, ['lead@12,34']);
  assert.equal(event.defaultPrevented, true);
  takeLeadRow(list, [chat('a')], '/work/app', null, withMenu).querySelector<HTMLButtonElement>('.sidebar-lead__row')!
    .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  assert.deepEqual(menus, ['lead@12,34'], 'no menu before a Lead exists');
});

test('a chat the Lead started carries a mark, removed when it no longer applies', () => {
  const row = document.createElement('div');
  const titleRow = document.createElement('div'); titleRow.className = 'chat-item-title-row';
  const name = document.createElement('span'); name.className = 'chat-item-name';
  titleRow.append(name); row.append(titleRow);
  syncChatItemLeadMark(row, chat('c1', { startedByLead: 'lead' }));
  assert.ok(row.querySelector('.chat-item-lead-mark'));
  syncChatItemLeadMark(row, chat('c1'));
  assert.equal(row.querySelector('.chat-item-lead-mark'), null);
});

test('Lead updates parse into one entry per chat and skip anything malformed', () => {
  const text = '[Updates from chats you started] Read each chat.\n\n'
    + JSON.stringify({ chat_id: 'c1', title: 'Fix login', state: 'needs_you', requests: [{ request_id: 'r1', kind: 'approval' }] }) + '\n'
    + 'not json\n{"title":"no id"}\n'
    + JSON.stringify({ chat_id: 'c2', title: '', state: 'ready', summary: 'Done.' });
  assert.deepEqual(parseLeadUpdate(text), [
    { chatId: 'c1', title: 'Fix login', state: 'needs_you', requests: [{ requestId: 'r1', kind: 'approval' }] },
    { chatId: 'c2', title: 'Untitled chat', state: 'ready', summary: 'Done.', requests: [] },
  ]);
  const message = { role: 'user', content: text, provenance: { version: 1, actor: 'system', source: 'lead_watch', kind: 'chat_update' } } as unknown as UserMessage;
  assert.equal(isLeadUpdateMessage(message), true);
  assert.equal(isLeadUpdateMessage({ role: 'user', content: text } as UserMessage), false);
});

test('loaded chats keep the server-owned Lead fields', async () => {
  const { normalizeChatRow } = await import('../../src/state/session-schema.mjs');
  const row = normalizeChatRow({ id: 'c1', name: 'Fix', lead: { version: 1, projectId: 'p1' }, startedByLead: 'lead-1' });
  assert.deepEqual(row.lead, { version: 1, projectId: 'p1' });
  assert.equal(row.startedByLead, 'lead-1');
  const bad = normalizeChatRow({ id: 'c2', name: 'x', lead: { version: 2 }, startedByLead: 42 });
  assert.equal(bad.lead, undefined);
  assert.equal(bad.startedByLead, undefined);
});

test('a Lead on another computer takes the same row, and a Lead here counts its chats there', () => {
  const list = document.createElement('div');
  let opened = 0;
  const hooks = { open: () => {}, start: () => assert.fail('there already is a Lead'), elsewhere: { computerName: 'Studio', online: true, open: () => { opened++; } } };
  let row = takeLeadRow(list, [chat('a')], '/work/app', null, hooks);
  assert.equal(row.querySelector('.sidebar-lead__status')!.textContent, 'on Studio');
  row.querySelector<HTMLButtonElement>('button')!.click();
  assert.equal(opened, 1);
  list.append(row);
  row = takeLeadRow(list, [chat('a')], '/work/app', null, { ...hooks, elsewhere: { ...hooks.elsewhere, online: false } });
  assert.equal(row.querySelector('.sidebar-lead__status')!.textContent, 'on Studio, offline');

  setLeadChatsElsewhere(leadId => leadId === 'lead' ? [{ state: 'needs_you' }, { state: 'waiting' }, { state: 'ready' }] : []);
  assert.deepEqual(summarizeLeadChats([], 'lead'), { working: 1, needsYou: 1, ready: 0 });
  setLeadChatsElsewhere(() => []);
});

test('any chat of the person can become the main Lead, agents and archived chats cannot', () => {
  assert.equal(canBecomeLead(chat('a')), true);
  assert.equal(canBecomeLead(chat('a', { startedByLead: 'lead' })), true);
  for (const extra of [{ lead: { version: 1, projectId: 'p' } }, { archivedAt: 1 }, { agentConversation: { version: 1 } }, { movedTo: { computerId: 'x' } }] as unknown as Partial<Chat>[]) {
    assert.equal(canBecomeLead(chat('a', extra)), false, JSON.stringify(extra));
  }
});

test('a chat started from another computer says so, and its updates name the computer', () => {
  const row = document.createElement('div');
  row.innerHTML = '<div class="chat-item-title-row"><span class="chat-item-name"></span></div>';
  syncChatItemLeadMark(row, chat('c', { leadElsewhere: { computerId: 'pc', name: 'Laptop', chatId: 'lead' } }));
  assert.equal(row.querySelector('.chat-item-lead-mark')?.getAttribute('aria-label'), 'Started by the Lead on Laptop');
  const [entry] = parseLeadUpdate('{"chat_id":"c","title":"Export","state":"ready","computer":"Studio"}');
  assert.equal(entry!.computer, 'Studio');
});
