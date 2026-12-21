/** Phone Lead: the Chats-list card, the order of its chats, and phone routing for Lead links. */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Window } from 'happy-dom';
import type { Chat } from '../../src/types.ts';

const chat = (id: string, extra: Partial<Chat> = {}) => ({ id, name: id, workspacePath: '/work/app', history: [], ...extra }) as unknown as Chat;
const LEAD = { version: 1, projectId: 'p' } as const;
let win: Window;

before(() => {
  win = new Window();
  Object.assign(globalThis, { window: win, document: win.document, HTMLElement: win.HTMLElement, localStorage: win.localStorage });
});

after(async () => {
  win.dispatchEvent(new win.Event('pagehide'));
  await win.happyDOM.close();
});

test('the card offers to start a Lead when the workspace has none', async () => {
  const { leadCard } = await import('../../src/mobile/lead.ts');
  const calls: string[] = [];
  const hooks = { open: (id: string) => calls.push(`open:${id}`), start: () => calls.push('start'), starting: false };
  assert.equal(leadCard([chat('a')], '', hooks), null, 'no workspace, no card');
  const card = leadCard([chat('a')], '/work/app', hooks)!;
  assert.ok(card.classList.contains('m-lead-card--start'));
  assert.equal(card.querySelector('.m-lead-card__title')!.textContent, 'Start a Lead');
  card.click();
  assert.deepEqual(calls, ['start']);
  const busy = leadCard([chat('a')], '/work/app', { ...hooks, starting: true }) as HTMLButtonElement;
  assert.equal(busy.disabled, true);
  assert.equal(busy.querySelector('.m-lead-card__title')!.textContent, 'Starting the Lead…');
});

test('an existing Lead rolls up its chats and opens on tap', async () => {
  const { leadCard } = await import('../../src/mobile/lead.ts');
  const calls: string[] = [];
  const chats = [
    chat('lead', { lead: LEAD }),
    chat('c1', { startedByLead: 'lead', agentRequestSummary: [{ requestId: 'r1', kind: 'approval' }] }),
    chat('c2', { startedByLead: 'lead', agentExecution: { status: 'completed' } as Chat['agentExecution'], unread: true }),
  ];
  const card = leadCard(chats, '/work/app', { open: id => calls.push(id), start: () => calls.push('start'), starting: false })!;
  assert.equal(card.dataset.chatId, 'lead');
  assert.equal(card.dataset.state, 'needs-you');
  assert.equal(card.querySelector('.m-lead-card__badge')!.textContent, '1');
  assert.deepEqual([...card.querySelectorAll('.m-lead-card__stat')].map(node => node.textContent), ['1 needs you', '1 ready']);
  assert.match(card.getAttribute('aria-label')!, /^Lead, 1 needs you · 1 ready/);
  card.click();
  assert.deepEqual(calls, ['lead']);
});

test('the Lead\'s chats list the ones that need the person first', async () => {
  const { leadChildren } = await import('../../src/mobile/lead.ts');
  const chats = [
    chat('lead', { lead: LEAD }),
    chat('idle', { startedByLead: 'lead', updatedAt: 30 }),
    chat('ready', { startedByLead: 'lead', agentExecution: { status: 'completed' } as Chat['agentExecution'], unread: true }),
    chat('asks', { startedByLead: 'lead', agentRequestSummary: [{ requestId: 'r', kind: 'question' }] }),
    chat('mine', { updatedAt: 99 }),
  ];
  assert.deepEqual(leadChildren(chats, 'lead').map(row => row.id), ['asks', 'ready', 'idle']);
});

test('Lead links open a phone thread only while the phone app is mounted', async () => {
  const { openChatOnPhone, setPhoneChatOpener } = await import('../../src/mobile/chat-route.ts');
  assert.equal(openChatOnPhone('c1'), false);
  const opened: string[] = [];
  setPhoneChatOpener(id => opened.push(id));
  try {
    assert.equal(openChatOnPhone('c1'), true);
    assert.equal(openChatOnPhone(''), false);
    assert.deepEqual(opened, ['c1']);
  } finally {
    setPhoneChatOpener(null);
  }
});
