import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import DOMPurify from 'dompurify';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';
import { createEmptyChatObject, setSessionStateForTests } from '../../src/state/sessions.ts';
import { renderChatFromHistory, cancelChatHistoryBackfill, appendStreamingAssistantRow } from '../../src/ui/messages.ts';
import { setStreaming } from '../../src/app-state.ts';
import { attachToolStartIndicator } from '../../src/ui/stream-status.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { installChatWorkView, disposeChatWorkView } from '../../src/ui/chat-work.ts';
import { setChatView } from '../../src/appearance/chat-view.ts';
import { ChatRunLine } from '../../src/ui/chat-run-line.ts';
import { workCallsLabel } from '../../src/ui/tool-call-batch.ts';
import { runningToolAction } from '../../src/ui/tool-call-presentation.ts';

let win, mount, chat;
const originalFetch = globalThis.fetch;

const round = (id, name, args, { content = '', thinking, result = 'ok' } = {}) => [
  { role: 'assistant', content, ...(thinking ? { thinking: [thinking] } : {}),
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
  { role: 'tool', tool_call_id: id, content: result },
];
const read = (id, path, options) => round(id, 'read_file', { path }, options);
const folds = () => [...mount.querySelectorAll(':scope > .chat-fold')];
const label = (fold) => fold.querySelector('.chat-fold__label')?.textContent;
const runLine = () => mount.querySelector('.chat-fold--live .chat-run-line__layer:not(.chat-run-line__layer--out)');
const hidden = (id) => Boolean(mount.querySelector(`[data-tool-call-id="${id}"]`).closest('.chat-fold-hidden'));
const until = async (check) => { for (let i = 0; i < 60 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 25)); };

beforeEach(() => {
  win = new Window();
  installHappyDomGlobals(win);
  DOMPurify.sanitize = DOMPurify(win).sanitize;
  setStorageModeForTests('localStorage');
  globalThis.fetch = async () => new Response('[]', { headers: { 'Content-Type': 'application/json' } });
  mount = document.createElement('div');
  mount.id = 'chatArea';
  document.body.append(mount);
  chat = createEmptyChatObject('');
  chat.history = [
    { role: 'user', content: 'Review it.' },
    ...read('a', 'src/a.ts', { content: 'I will look around first.' }),
    ...read('b', 'src/b.ts', { thinking: 'Look at b too.' }),
    ...round('c', 'execute_command', { command: 'npm test' }),
    ...read('d', 'src/d.ts', { content: 'Tests pass. One more file.' }),
    { role: 'assistant', content: 'All good.' },
  ];
  setSessionStateForTests({ version: 2, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
});

afterEach(() => {
  setChatView('compact');
  disposeChatWorkView(mount);
  cancelChatHistoryBackfill();
  setSessionStateForTests(null);
  setStreaming(false, chat.id);
  setStorageModeForTests(null);
  globalThis.fetch = originalFetch;
  win.close();
});

test('compact folds each stretch of work into one line and leaves the messages between them', () => {
  renderChatFromHistory(chat);
  assert.equal(folds().length, 0, 'a closed turn shows only its answer');
  mount.querySelector('.chat-work').click();
  assert.deepEqual(folds().map(label), ['Explored 2 files, ran 1 command'], 'one settled call keeps its own row instead of a line about it');
  assert.ok(hidden('a') && hidden('b') && hidden('c'));
  assert.ok(!hidden('d'));
  assert.ok(!mount.querySelector('.msg.assistant[data-history-index="1"]').classList.contains('chat-fold-hidden'));
  const [fold] = folds();
  assert.equal(fold.getAttribute('aria-expanded'), 'false');
  assert.match(fold.getAttribute('aria-label'), /Explored 2 files, ran 1 command\. Show steps/);
  fold.click();
  assert.equal(fold.getAttribute('aria-expanded'), 'true');
  assert.ok(!hidden('a') && !hidden('b') && !hidden('c'));
  const controlled = fold.getAttribute('aria-controls').split(' ').map((id) => document.getElementById(id));
  assert.ok(controlled.every((row) => row?.classList.contains('chat-fold-item')));
  installChatWorkView(mount, chat, () => false);
  assert.equal(folds()[0], fold, 'a repaint keeps the line and its choice');
  assert.equal(fold.getAttribute('aria-expanded'), 'true');
});

test('the full view and a closed turn give every row back', () => {
  renderChatFromHistory(chat);
  mount.querySelector('.chat-work').click();
  assert.equal(folds().length, 1);
  mount.querySelector('.chat-work').click();
  assert.equal(folds().length, 0);
  assert.equal(mount.querySelectorAll('.chat-fold-item, .chat-fold-hidden').length, 0);
  setChatView('full');
  mount.querySelector('.chat-work').click();
  assert.equal(folds().length, 0);
  assert.equal(mount.querySelectorAll('.chat-fold-item, .chat-fold-hidden').length, 0);
});

test('a live turn shows the current action on its last line, then settles it to a tally', async () => {
  chat.history = chat.history.slice(0, 5);
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  const row = appendStreamingAssistantRow(chat.id);
  await until(() => mount.querySelector('.chat-fold--live'));
  assert.equal(folds().length, 1);
  const [fold] = folds();
  assert.ok(row.wrap.classList.contains('chat-fold-hidden'), 'waiting is told by the line, not by a row of its own');
  assert.match(mount.querySelector('.chat-work__label').textContent, /^Working/);
  assert.ok(!mount.querySelector('.chat-work').classList.contains('chat-work--live-hidden'));

  row.streamStatus.setPhase('thinking');
  await until(() => /Thinking/.test(runLine()?.textContent));
  assert.match(runLine().textContent, /Thinking/);
  assert.equal(fold.querySelector('.chat-run-line__mark').dataset.kind, 'think');

  attachToolStartIndicator(row).show('replace_text_in_file');
  await until(() => /Editing/.test(runLine()?.textContent));
  assert.match(runLine().textContent, /Editing/);
  assert.equal(fold.querySelector('.chat-run-line__mark').dataset.kind, 'edit');
  assert.equal(fold.querySelectorAll('.chat-run-line__cell').length, 9);
  assert.match(fold.getAttribute('aria-label'), /^Editing.*Show steps$/);

  row.streamStatus.dispose();
  row.wrap.remove();
  setStreaming(false, chat.id);
  chat.history.push({ role: 'assistant', content: 'Done.' });
  renderChatFromHistory(chat);
  assert.equal(folds().length, 0);
  assert.equal(mount.querySelectorAll('.chat-fold-hidden').length, 0);
});

test('opening a live turn opens every stretch of it and keeps new work open', async () => {
  chat.history.pop();
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  assert.ok(folds().length >= 1);
  const work = mount.querySelector('.chat-work');
  assert.equal(work.getAttribute('aria-expanded'), 'false');
  work.click();
  assert.equal(work.getAttribute('aria-expanded'), 'true');
  assert.ok(folds().every((fold) => fold.getAttribute('aria-expanded') === 'true'));
  folds()[0].click();
  assert.equal(folds()[0].getAttribute('aria-expanded'), 'false', 'one stretch still closes on its own');
  work.click();
  assert.ok(folds().every((fold) => fold.getAttribute('aria-expanded') === 'false'));
});

test('agents and a model that stopped answering are never folded away', async () => {
  chat.history = chat.history.slice(0, 7);
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  const agents = document.createElement('article');
  agents.className = 'sub-agent-card sub-agent-card--persistent';
  mount.querySelector('[data-tool-call-id="b"]').after(agents);
  const row = appendStreamingAssistantRow(chat.id);
  await until(() => row.wrap.classList.contains('chat-fold-hidden'));
  assert.ok(!agents.classList.contains('chat-fold-hidden'));
  row.wrap.querySelector('.stream-status').classList.add('stream-status--stalled');
  await until(() => !row.wrap.classList.contains('chat-fold-hidden'));
  assert.ok(!row.wrap.classList.contains('chat-fold-hidden'), 'Stop and Switch model stay reachable');
  row.streamStatus.dispose();
});

test('a repeat sync of a folded live turn writes nothing', async () => {
  chat.history.pop();
  setStreaming(true, chat.id);
  renderChatFromHistory(chat);
  await new Promise((resolve) => setTimeout(resolve, 40));
  const records = [];
  const observer = new win.MutationObserver((list) => records.push(...list));
  observer.observe(mount, { subtree: true, childList: true, attributes: true, attributeOldValue: true });
  installChatWorkView(mount, chat, () => true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  observer.disconnect();
  const changed = records.filter((r) => r.type === 'childList' || r.oldValue !== r.target.getAttribute(r.attributeName));
  assert.deepEqual(changed.map((r) => `${r.type} ${r.attributeName} ${r.target.className}`), []);
});

test('a long silent run folds its paged history into the same line', async () => {
  chat.history = [{ role: 'user', content: 'Read everything.' },
    ...Array.from({ length: 40 }, (_, i) => read(`r${i}`, `src/${i}.ts`)).flat(),
    { role: 'assistant', content: 'Read it all.' }];
  renderChatFromHistory(chat);
  for (let page = 0; Number(mount.dataset.historyStart) > 0 && page < 10; page++) {
    mount.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -40 }));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  mount.querySelector('.chat-work').click();
  assert.deepEqual(folds().map(label), ['Explored 40 files']);
  assert.equal(mount.querySelectorAll('.tool-call-msg').length, 0, 'a folded stretch allocates no rows');
  folds()[0].click();
  await until(() => mount.querySelector('.tool-call-msg'));
  assert.ok(mount.querySelector('.tool-call-msg'));
});

test('steps that land together change the line once and the count catches up', async () => {
  const line = new ChatRunLine(document.createElement('i'));
  document.body.append(line.el);
  const words = () => line.el.querySelector('.chat-run-line__layer').textContent;
  const count = () => line.el.querySelector('.chat-run-line__count').textContent;
  line.update({ kind: 'read', verb: 'Reading', what: 'a.ts' }, 1);
  assert.equal(count(), '1 step');
  line.update({ kind: 'read', verb: 'Reading', what: 'b.ts' }, 2);
  line.update({ kind: 'read', verb: 'Reading', what: 'c.ts' }, 3);
  assert.equal(words(), 'Reading a.ts');
  line.update({ kind: 'read', verb: 'Reading', what: 'd.ts' }, 4);
  await until(() => words() !== 'Reading a.ts');
  assert.equal(words(), 'Reading d.ts');
  assert.equal(count(), '4 steps');
  line.update({ kind: 'think', verb: 'Thinking', what: '' }, 4);
  line.update({ kind: 'read', verb: 'Reading', what: 'd.ts' }, 5);
  await new Promise((resolve) => setTimeout(resolve, 950));
  assert.equal(words(), 'Reading d.ts', 'a short pause between calls never flashes Thinking');
  line.dispose();
});

test('tallies name what they can and count the rest', () => {
  const calls = (...names) => names.map((name) => ({ name }));
  assert.equal(workCallsLabel(calls('read_file', 'list_directory', 'grep')), 'Explored 2 files, 1 search');
  assert.equal(workCallsLabel([{ name: 'apply_patch', file: 'a.ts' }, { name: 'apply_patch', file: 'a.ts' }, { name: 'execute_command' }]), 'Edited 1 file, ran 1 command');
  assert.equal(workCallsLabel(calls('read_file', 'browser_click')), 'Explored 1 file, used 1 other tool');
  assert.equal(workCallsLabel(calls('browser_click', 'browser_fill')), 'Used 2 tools');
  assert.equal(runningToolAction('Read'), 'Reading');
  assert.equal(runningToolAction('Search web'), 'Searching web');
  assert.equal(runningToolAction('Git status'), 'Git status');
  assert.equal(runningToolAction('File info'), 'File info');
});
