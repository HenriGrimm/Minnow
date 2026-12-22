import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import type { Chat } from '../../src/types.ts';
import { getTurnVisuals, visualHtml } from '../../src/chat/chat-visuals.ts';

const win = new Window();
const saved = new Map<string, PropertyDescriptor | undefined>();
let frameModule: typeof import('../../src/ui/chat-visual-frame.ts');

before(async () => {
  for (const [key, value] of Object.entries({ window: win, document: win.document, MutationObserver: win.MutationObserver,
    getComputedStyle: win.getComputedStyle.bind(win), HTMLElement: win.HTMLElement })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  frameModule = await import('../../src/ui/chat-visual-frame.ts');
});
after(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
  win.close();
});

const call = (id: string, name: string, args: string) => ({ role: 'assistant', content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: args } }] });
const ok = JSON.stringify({ kind: 'chat-visual', version: 1, title: 'Flow' });

test('collects only confirmed show_visual calls from history', () => {
  const chat = { history: [
    { role: 'user', content: 'Draw' },
    call('a', 'show_visual', '{"title":"Flow","html":"<b>hi</b>"}'), { role: 'tool', tool_call_id: 'a', content: ok },
    call('b', 'show_visual', '{"title":"Bad","html":""}'), { role: 'tool', tool_call_id: 'b', content: 'Error: html is required' },
    call('c', 'read_file', '{}'), { role: 'tool', tool_call_id: 'c', content: ok },
    call('d', 'show_visual', '{"title":"Pending"'),
  ] } as unknown as Chat;
  const visuals = getTurnVisuals(chat, 1, chat.history.length - 1);
  assert.deepEqual(visuals.map(({ id, title, index }) => ({ id, title, index })), [{ id: 'a', title: 'Flow', index: 2 }]);
  assert.equal(visualHtml(visuals[0]!), '<b>hi</b>');
  assert.equal(visualHtml({ ...visuals[0]!, args: '{' }), '');
});

test('the frame is sandboxed to scripts with an opaque origin and no network', () => {
  const figure = frameModule.createChatVisual({ id: 'a', title: '<b>Flow</b>', args: '{"html":"<svg></svg>"}', index: 2 });
  const frame = figure.querySelector('iframe')!;
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(frame.title, '<b>Flow</b>');
  assert.match(frame.srcdoc, /default-src 'none'/);
  assert.match(frame.srcdoc, /connect-src 'none'/);
  assert.ok(frame.srcdoc.indexOf('Content-Security-Policy') < frame.srcdoc.indexOf('<svg>'));
  assert.equal(figure.querySelector('.chat-visual__expand')?.getAttribute('aria-label'), 'Open full size: <b>Flow</b>');
});

test('height follows content, clamps, and stops shrinking once a layout oscillates', () => {
  const { nextFrameHeight } = frameModule;
  const state = { channel: 'c', height: 280, direction: 0, reversals: 0, width: 0 };
  assert.equal(nextFrameHeight(state, 120.2, 700), 121);
  assert.equal(nextFrameHeight(state, 121, 700), null);
  assert.equal(nextFrameHeight(state, 9999, 700), 2400);
  assert.equal(nextFrameHeight(state, Number.NaN, 700), null);
  for (let i = 0; i < 10; i++) nextFrameHeight(state, i % 2 ? 300 : 200, 700);
  assert.equal(nextFrameHeight(state, 200, 700), null);
  assert.equal(state.height, 300);
  assert.equal(nextFrameHeight(state, 200, 500), 200, 'a new width starts over');
});
