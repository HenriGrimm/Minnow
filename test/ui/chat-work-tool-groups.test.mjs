import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import DOMPurify from 'dompurify';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';
import { createEmptyChatObject, setSessionStateForTests } from '../../src/state/sessions.ts';
import { renderChatFromHistory, renderEmbeddedChatTranscript, cancelChatHistoryBackfill } from '../../src/ui/messages.ts';
import { installChatWorkView, disposeChatWorkView } from '../../src/ui/chat-work.ts';
import { setStreaming } from '../../src/app-state.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { createToolCallBatch } from '../../src/ui/tool-call-batch.ts';
import { renderToolCall, renderToolResult } from '../../src/ui/tool-messages.ts';

let win, mount, chat;
const originalFetch = globalThis.fetch;
const calls = (ids, content = '') => [
  { role: 'assistant', content, tool_calls: ids.map(id => ({ id, type: 'function',
    function: { name: 'read_file', arguments: JSON.stringify({ path: `src/${id}.ts` }) } })) },
  ...ids.map(id => ({ role: 'tool', tool_call_id: id, content: `Contents of ${id}` })),
];
const toolIds = root => [...root.querySelectorAll('.tool-call-msg')].map(row => row.dataset.toolCallId);
const groups = () => [...mount.querySelectorAll(':scope > .tool-call-batch')];

beforeEach(() => {
  win = new Window();
  installHappyDomGlobals(win);
  DOMPurify.sanitize = DOMPurify(win).sanitize;
  setStorageModeForTests('localStorage');
  globalThis.fetch = async () => Response.json([]);
  mount = document.createElement('div');
  mount.id = 'chatArea';
  document.body.append(mount);
  chat = createEmptyChatObject('');
  chat.history = [{ role: 'user', content: 'Inspect the implementation.' }, ...calls(['a']), ...calls(['b']),
    { role: 'assistant', content: 'Finished.' }];
  setSessionStateForTests({ version: 2, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
});

afterEach(() => {
  disposeChatWorkView(mount);
  cancelChatHistoryBackfill();
  setSessionStateForTests(null);
  setStreaming(false, chat.id);
  setStorageModeForTests(null);
  globalThis.fetch = originalFetch;
  win.close();
});

test('reopened work groups successful rounds across failed calls and retains disclosure choices', () => {
  const missing = calls(['missing']);
  missing[1].content = 'Error: file not found';
  chat.history.splice(3, 0, ...missing);
  const saved = JSON.stringify(chat.history);
  renderChatFromHistory(chat);
  const batch = groups()[0];
  const work = mount.querySelector('.chat-work');
  assert.equal(groups().length, 1);
  assert.equal(batch.open, false);
  assert.equal(batch.classList.contains('chat-work-hidden'), true);
  work.click();
  assert.equal(batch.classList.contains('chat-work-hidden'), false);
  assert.equal(batch.querySelector('.tool-call-batch__label').textContent, 'Explored 2 files');
  assert.deepEqual(toolIds(batch), ['a', 'b']);
  assert.ok(mount.querySelector('[data-tool-call-id="missing"]').hidden);
  assert.equal(batch.querySelectorAll('.tool-call-msg.chat-work-hidden').length, 0);
  assert.equal(batch.querySelectorAll('.tool-call-details').length, 2);
  batch.open = true;
  const row = batch.querySelector('.tool-call-msg');
  const details = row.querySelector('.tool-call-details');
  details.open = true;
  assert.match(row.textContent, /Contents of a/);
  work.click();
  work.click();
  assert.equal(groups()[0], batch);
  assert.equal(batch.querySelector('.tool-call-msg'), row);
  assert.equal(batch.open, true);
  assert.equal(details.open, true);
  assert.equal(JSON.stringify(chat.history), saved);
  renderChatFromHistory(chat);
  assert.equal(groups().length, 1);
  assert.deepEqual(toolIds(groups()[0]), ['a', 'b']);
});

const readChat = (id, chat_id = 'child') => [
  { role: 'assistant', content: '', tool_calls: [{ id, type: 'function',
    function: { name: 'chat_read', arguments: JSON.stringify({ chat_id, after_sequence: id }) } }] },
  { role: 'tool', tool_call_id: id, content: JSON.stringify({ chat_id, title: 'Same title', message: 'Result ' + id }) },
];

test('six live child reads fold in place, retain disclosure state on settlement and restore with all results', () => {
  chat.history = [chat.history[0], ...['a', 'b', 'c', 'd', 'e', 'f'].flatMap(id => readChat(id))];
  const saved = JSON.stringify(chat.history);
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  const toggle = mount.querySelector('.chat-read-toggle');
  assert.match(toggle.textContent, /6 chat reads.*Same title/);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(mount.querySelectorAll(':scope > .chat-read-folded').length, 5);
  toggle.click();
  assert.equal(mount.querySelectorAll('.chat-read-folded').length, 0);
  const last = mount.querySelector('[data-tool-call-id="f"] .tool-call-details');
  last.open = true;
  setStreaming(false, chat.id);
  installChatWorkView(mount, chat, () => false);
  assert.equal(groups()[0].querySelector('.chat-read-toggle'), toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(last.open, true);
  assert.equal(JSON.stringify(chat.history), saved);
  renderChatFromHistory(chat);
  const batch = groups()[0];
  assert.equal(batch.querySelectorAll('.chat-read-toggle').length, 1);
  assert.equal(batch.querySelectorAll('.chat-read-folded').length, 5);
  batch.querySelector('.chat-read-toggle').click();
  assert.deepEqual(toolIds(batch), ['a', 'b', 'c', 'd', 'e', 'f']);
  for (const row of batch.querySelectorAll('.tool-call-msg')) assert.ok(row.textContent.includes('Result ' + row.dataset.toolCallId));
});

test('jumping to an individual read reveals its work, batch and read group', async () => {
  const { visitHistoryRow } = await import('../../src/ui/history-position.ts');
  chat.history = [chat.history[0], ...readChat('first'), ...readChat('second'), { role: 'assistant', content: 'Done.' }];
  renderChatFromHistory(chat);
  let visited;
  visitHistoryRow(mount, mount, 3, row => { visited = row; }, 'second');
  assert.equal(visited.dataset.toolCallId, 'second');
  assert.ok(!visited.closest('.chat-work-hidden, .chat-read-folded'));
  assert.ok(visited.closest('.tool-call-batch').open);
  assert.equal(mount.querySelector('.chat-read-toggle').getAttribute('aria-expanded'), 'true');
});

test('a streaming batch keeps failures, screenshots and unfinished reads separate, even for identical titles', () => {
  const rows = ['a', 'a', 'b', 'a', 'a', 'a', 'a', 'a'].map(chat_id => renderToolCall('chat_read', { chat_id }));
  const batch = createToolCallBatch(rows.map(wrap => ({ name: 'chat_read', wrap })));
  mount.append(batch);
  const settle = i => renderToolResult(rows[i], JSON.stringify({ chat_id: i === 2 ? 'b' : 'a', title: 'Same title' }));
  for (const i of [0, 1, 2, 3, 5]) settle(i);
  renderToolResult(rows[4], 'Error: denied');
  renderToolResult(rows[6], 'Screenshot', [{ type: 'image', url: '/api/browser/screenshot/test', mime: 'image/png' }]);
  assert.equal(batch.querySelectorAll('.chat-read-folded').length, 1);
  assert.ok(rows[1].classList.contains('chat-read-folded'));
  assert.ok(!rows[4].hidden && rows[4].classList.contains('tool-call-msg--fail'));
  assert.match(rows[4].textContent, /denied/);
  assert.ok(rows[6].querySelector('.chat-shot'));
  assert.ok(batch.querySelector('summary .chat-shot'));
  assert.equal(batch.getAttribute('aria-busy'), 'true');
  settle(7);
  assert.equal(batch.getAttribute('aria-busy'), 'false');
  assert.equal(batch.querySelectorAll('.chat-read-folded').length, 1);
});

test('narration, reasoning, and user turns remain boundaries between tool groups', () => {
  const thinkingRound = calls(['e']);
  thinkingRound[0].thinking = ['Check another area.'];
  chat.history = [{ role: 'user', content: 'Inspect.' }, ...calls(['a']), ...calls(['b']),
    ...calls(['c'], 'Now inspect the other area.'), ...calls(['d']), ...thinkingRound,
    ...calls(['f']), { role: 'assistant', content: 'First task done.' },
    { role: 'user', content: 'Inspect again.' }, ...calls(['g']), ...calls(['h']),
    { role: 'assistant', content: 'All done.' }];
  renderChatFromHistory(chat);
  assert.deepEqual(groups().map(toolIds), [['a', 'b'], ['c', 'd'], ['e', 'f'], ['g', 'h']]);
  assert.equal(mount.querySelectorAll('.thoughts-panel-wrap').length, 1);
  assert.match(mount.textContent, /Now inspect the other area/);
  assert.equal(mount.querySelectorAll('.chat-work').length, 2);
  assert.equal(mount.querySelectorAll('.tool-call-batch .tool-call-batch').length, 0);
});

test('existing round batches combine with adjacent calls after completion without changing active rows', () => {
  chat.history = [{ role: 'user', content: 'Inspect.' }, ...calls(['a', 'b']), ...calls(['c']),
    { role: 'assistant', content: 'Done.' }];
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  const originalBatch = groups()[0];
  const single = mount.querySelector(':scope > .tool-call-msg');
  assert.deepEqual(toolIds(originalBatch), ['a', 'b']);
  assert.equal(single.dataset.toolCallId, 'c');
  mount.querySelector('.chat-fold').click();
  assert.equal(originalBatch.open, true, 'an open fold lists the calls of its groups');
  setStreaming(false, chat.id);
  installChatWorkView(mount, chat, () => false);
  assert.equal(groups()[0], originalBatch);
  assert.equal(originalBatch.querySelector('[data-tool-call-id="c"]'), single);
  assert.equal(originalBatch.open, true);
  assert.deepEqual(toolIds(originalBatch), ['a', 'b', 'c']);
});

test('older history pages merge into the existing group in order and preserve its open state', async () => {
  chat.history = [{ role: 'user', content: 'Inspect many files.' },
    // Span the 30-entry pager while staying below the long-work window threshold.
    ...Array.from({ length: 22 }, (_, i) => calls([`file-${i}`])).flat(),
    { role: 'assistant', content: 'Done.' }];
  renderChatFromHistory(chat);
  mount.querySelector('.chat-work').click();
  const batch = groups()[0];
  batch.open = true;
  const lastRow = batch.querySelector('.tool-call-msg:last-child');
  for (let page = 0; Number(mount.dataset.historyStart) > 0 && page < 10; page++) {
    mount.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -40 }));
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  assert.equal(mount.dataset.historyStart, '0');
  assert.equal(groups().length, 1);
  assert.equal(groups()[0], batch);
  assert.equal(batch.open, true);
  assert.equal(batch.querySelector('.tool-call-msg:last-child'), lastRow);
  assert.deepEqual(toolIds(batch), Array.from({ length: 22 }, (_, i) => `file-${i}`));
  assert.equal(mount.querySelectorAll('.chat-work').length, 1);
});

test('secondary chat surfaces use the same completed tool groups', () => {
  const rendered = renderEmbeddedChatTranscript(chat, mount, new Set());
  try {
    assert.equal(groups().length, 1);
    mount.querySelector('.chat-work').click();
    assert.equal(groups()[0].classList.contains('chat-work-hidden'), false);
    assert.deepEqual(toolIds(groups()[0]), ['a', 'b']);
  } finally { rendered.dispose(); }
});

test('all 45 grouped calls remain reachable in order through paged search and reopen', async () => {
  const { visitHistoryRow } = await import('../../src/ui/history-position.ts');
  chat.history = [{ role: 'user', content: 'Inspect many files.' },
    ...Array.from({ length: 45 }, (_, i) => calls([`file-${i}`])).flat(),
    { role: 'assistant', content: 'Done.' }];
  renderChatFromHistory(chat);
  assert.equal(mount.querySelectorAll('.tool-call-msg').length, 0);
  const seen = [];
  for (let i = 0; i < 45; i++) {
    await new Promise((resolve, reject) => {
      // Generous: the first visit pages history in and took over 2 s on a macOS runner.
      const timeout = setTimeout(() => reject(new Error('Missing call ' + i)), 10_000);
      visitHistoryRow(mount, mount, 1 + 2 * i, row => {
        clearTimeout(timeout);
        assert.ok(row.closest('.tool-call-batch').open);
        seen.push(row.dataset.toolCallId);
        resolve();
      }, 'file-' + i);
    });
  }
  assert.deepEqual(seen, Array.from({ length: 45 }, (_, i) => 'file-' + i));
  assert.equal(mount.querySelectorAll('.chat-work').length, 1);
  mount.querySelector('.chat-work').click();
  assert.equal(mount.querySelectorAll('.tool-call-msg').length, 0);
});
