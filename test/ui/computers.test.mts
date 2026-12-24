/** Other computers in this window: their chats in the sidebar, moving one, and what each state says. */

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import type { Computer, ComputerChat, MovePreview } from '../../src/api/computers.ts';
import type { Chat } from '../../src/types.ts';

beforeEach(() => {
  const win = new Window({ url: 'http://127.0.0.1:9473/' });
  Object.assign(globalThis, { window: win, document: win.document, HTMLElement: win.HTMLElement, Node: win.Node, Event: win.Event,
    MouseEvent: win.MouseEvent, KeyboardEvent: win.KeyboardEvent, localStorage: win.localStorage, CSS: { escape: (value: string) => value } });
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true });
});

const chat = (id: string, status: ComputerChat['status'] = 'idle'): ComputerChat =>
  ({ id, title: `Chat ${id}`, project: 'shop', workspacePath: '/shop', status, updatedAt: 1 }) as ComputerChat;
const computer = (patch: Partial<Computer> = {}): Computer =>
  ({ id: 'pc', name: 'Studio', version: '0.2.4', state: 'online', route: 'anywhere', chats: [], projects: [], updatedAt: 1, ...patch }) as Computer;

test('a group lists its chats, puts urgent ones in the short list and names the state', async () => {
  const { takeComputersSection, computersNeedingYou } = await import('../../src/ui/computers/sidebar-computers.ts');
  const list = document.createElement('div');
  const chats = [...Array.from({ length: 7 }, (_, index) => chat(String(index))), chat('late', 'needs_you')];
  const section = takeComputersSection(list, [computer({ chats })], () => {});
  const rows = [...section.querySelectorAll<HTMLElement>('.sidebar-computer__chat')];
  assert.equal(rows.length, 5);
  assert.ok(rows.some(row => row.dataset.chatId === 'late'));
  assert.equal(section.querySelector('.sidebar-computer__more')?.textContent, 'Show all 8');
  assert.deepEqual(computersNeedingYou([computer({ chats })]).map(row => row.place), ['shop on Studio']);
  assert.deepEqual(computersNeedingYou([computer({ chats, state: 'offline' })]), []);

  list.append(section);
  const offline = takeComputersSection(list, [computer({ chats, state: 'offline', updatedAt: Date.now() })], () => {});
  assert.match(offline.querySelector('[role=status]')?.textContent ?? '', /Offline/);
  assert.equal(offline.querySelector<HTMLElement>('[data-chat-id=late] .sidebar-computer__dot')?.dataset.status, 'idle', 'an old "needs you" is not a claim about now');
});

test('the connection line names an older Minnow only when it is one', async () => {
  const { describeConnection } = await import('../../src/ui/computers/computer-actions.ts');
  assert.equal(describeConnection(computer()), 'Connected through Anywhere');
  assert.match(describeConnection(computer({ outdated: true, version: '0.2.1' })), /0\.2\.1 there is older/);
});

test('a move says what goes, what stays and what is missing there', async () => {
  const { describeMovePreview } = await import('../../src/ui/computers/move-chat.ts');
  const preview: MovePreview = { title: 'x', busy: '', branch: 'main', changedFiles: 1, leftBehind: ['.env', 'a', 'b', 'c', 'd', 'e', 'f'], leftBehindCount: 9,
    project: { path: '/shop', name: 'shop' }, model: { id: 'opus', available: false, replacement: '' } };
  const text = describeMovePreview(preview, 'Studio');
  assert.match(text, /1 unfinished file\)?/);
  assert.match(text, /\.env, a, b, c, d, e and 3 more/);
  assert.match(text, /opus is not set up on Studio\. Choose a model there/);
  assert.match(text, /The chat here becomes read-only/);
  assert.match(text, /open work there is not touched/);
  const bring = describeMovePreview(preview, 'this computer', 'Studio');
  assert.match(bring, /The chat on Studio becomes read-only/);
  assert.match(bring, /open work here is not touched[^]*Choose a model here/);
  assert.doesNotMatch(bring, /\bthere\b/);
  assert.match(describeMovePreview({ ...preview, model: { id: 'opus', available: false, replacement: 'mini' } }, 'Studio'), /will use mini there/);
  assert.doesNotMatch(describeMovePreview({ ...preview, leftBehind: [], leftBehindCount: 0, changedFiles: 0, model: { id: 'opus', available: true, replacement: '' } }, 'Studio'), /Not copied|unfinished|not set up/);
});

test('only an ordinary started chat is offered to computers that are on', async () => {
  const { continueOnItems } = await import('../../src/ui/computers/move-chat.ts');
  const others = [computer(), computer({ id: 'laptop', name: 'Laptop', state: 'offline' })];
  const started = { id: 'c', chatCommandVersion: 1, messageCount: 2, history: [], workspacePath: '/shop' } as unknown as Chat;
  assert.deepEqual(continueOnItems(started, others).map(item => item.label), ['Continue on Studio…']);
  assert.deepEqual(continueOnItems({ ...started, messageCount: 0 }, others), []);
  assert.deepEqual(continueOnItems({ ...started, lead: { version: 1, projectId: 'p' } } as Chat, others), []);
  assert.deepEqual(continueOnItems({ ...started, movedTo: { computerId: 'gone', name: 'Old', chatId: 'm', at: 1 } }, others), []);
});

test('a chat that moved is read-only here and says where it is', async () => {
  const { chatReadOnlyReason } = await import('../../src/state/chat-relationships.ts');
  const moved = { id: 'c', chatCommandVersion: 1, history: [], movedTo: { computerId: 'pc', name: 'Studio', chatId: 'm', at: 1 } } as unknown as Chat;
  assert.equal(chatReadOnlyReason(moved), 'This chat continues on Studio.');
});
