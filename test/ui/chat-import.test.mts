import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { closeAllDialogs } from '../../src/ui/components/dialog.ts';
import { openChatImport } from '../../src/ui/chat-import.ts';
import { compactionDividerLabel } from '../../src/ui/compaction-divider.ts';
import type { ContextNoticeMessage } from '../../src/types.ts';

const chat = (id: string, fields = {}) => ({ id: `claude:${id}`, source: 'claude', title: `Chat ${id}`, cwd: '/work/shop', updatedAt: 1, inProject: true, ...fields });
let chats: unknown[] = [];
let sent: { url: string; body: unknown }[] = [];
let win: Window;

beforeEach(() => {
  sent = [];
  win = new Window();
  installHappyDomGlobals(win, { fetch: async (url: unknown, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json({ chats });
    sent.push({ url: String(url), body: init.body });
    return Response.json({ results: [{ id: 'x', title: 'Broken', error: 'This chat could not be read.' }] });
  } });
});
afterEach(async () => { closeAllDialogs(); await teardownHappyDomAsync(win); });

const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const query = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const titles = () => [...document.querySelectorAll('.chat-import__title')].map(node => node.textContent);
const importButton = () => query<HTMLButtonElement>('[data-dialog-action="import"]');
const leadBox = () => query<HTMLElement>('.chat-import__extras .mn-checkbox');

test('lists this project first and offers the Lead role for a single chat', async () => {
  chats = [chat('a'), chat('b'), chat('c', { chatId: 'imported-c' }), chat('d', { inProject: false, cwd: '/work/blog' })];
  openChatImport();
  await settle();
  assert.deepEqual(titles(), ['Chat a', 'Chat b', 'Chat c']);
  assert.equal(importButton().disabled, true);
  assert.equal(document.querySelectorAll('.chat-import__pick').length, 2, 'an imported chat is opened, not imported again');

  const [first] = document.querySelectorAll<HTMLInputElement>('.chat-import__pick input');
  first.click();
  assert.equal(importButton().disabled, false);
  assert.equal(leadBox().hidden, false);
  query<HTMLInputElement>('.chat-import__all input').click();
  assert.equal(importButton().textContent, 'Import 2 chats');
  assert.equal(leadBox().hidden, true, 'a project has one Lead');
});

test('falls back to all projects, and search narrows the list', async () => {
  chats = [chat('a', { inProject: false }), chat('b', { inProject: false, title: 'Fix the cart' })];
  openChatImport();
  await settle();
  assert.deepEqual(titles(), ['Chat a', 'Fix the cart']);
  const search = query<HTMLInputElement>('.chat-import__filters input');
  search.value = 'cart shop';
  search.dispatchEvent(new win.Event('input') as unknown as Event);
  assert.deepEqual(titles(), ['Fix the cart']);
});

test('stays open and says why when a chat cannot be read', async () => {
  chats = [chat('a')];
  openChatImport();
  await settle();
  query<HTMLInputElement>('.chat-import__pick input').click();
  importButton().click();
  await settle();
  assert.deepEqual(JSON.parse(String(sent[0].body)).ids, ['claude:a']);
  assert.equal(query('.chat-import__error').textContent, 'This chat could not be read.');
});

test('the summary line names the app it came from', () => {
  const notice = { role: 'context', policy: 'compact', droppedTurns: 2, importedFrom: 'Codex', createdAt: 1 } as ContextNoticeMessage;
  assert.equal(compactionDividerLabel(notice), 'Summary from Codex · 2 turns folded');
});
