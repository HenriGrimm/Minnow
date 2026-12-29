import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { linkedChatNotice, syncLinkedChatMark } from '../../src/ui/linked-chats.ts';
import type { Chat } from '../../src/types.ts';

let win: Window;
beforeEach(() => { win = new Window(); installHappyDomGlobals(win); });
afterEach(async () => { await teardownHappyDomAsync(win); });

test('the message box says something only when a reply would not simply go along', () => {
  const say = (state: 'closed' | 'open' | 'working' | 'gone', held = false, waiting = false, app = 'Claude Code') => linkedChatNotice(app, { state, held, waiting });
  assert.equal(linkedChatNotice('Codex', undefined), '');
  assert.equal(say('closed'), '');
  assert.equal(say('gone'), '');
  assert.match(say('open'), /open in Claude Code/);
  assert.match(say('open', false, true), /not in Claude Code yet/);
  assert.match(say('open', false, true, 'Codex'), /about a minute after you close/);
  assert.match(say('working'), /waits until it is done/);
  assert.match(say('working', true), /is sent when it is done/);
});

test('a row carries the mark of the other app, and loses it when the chat becomes a copy', () => {
  const row = document.createElement('div');
  row.innerHTML = '<span class="chat-item-name">Cart</span>';
  syncLinkedChatMark(row, { linked: { source: 'codex', name: 'Codex' } } as Chat);
  syncLinkedChatMark(row, { linked: { source: 'codex', name: 'Codex' } } as Chat);
  assert.deepEqual([...row.querySelectorAll('.chat-item-linked')].map(mark => mark.getAttribute('aria-label')), ['Also in Codex']);
  syncLinkedChatMark(row, {} as Chat);
  assert.equal(row.querySelector('.chat-item-linked'), null);
});
