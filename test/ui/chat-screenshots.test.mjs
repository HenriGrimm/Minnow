import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import DOMPurify from 'dompurify';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';
import { createEmptyChatObject, setSessionStateForTests } from '../../src/state/sessions.ts';
import { renderChatFromHistory, cancelChatHistoryBackfill } from '../../src/ui/messages.ts';
import { disposeChatWorkView } from '../../src/ui/chat-work.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import {
  formatScreenshotSource,
  getTurnScreenshots,
  screenshotPageUrl,
} from '../../src/chat/turn-screenshots.ts';
import { createShotGrid, installScreenshotClicks } from '../../src/ui/chat-screenshots.ts';
import { closeScreenshotViewer, fitScale, nextZoomStep } from '../../src/ui/screenshot-viewer.ts';
import { createToolCallBatch } from '../../src/ui/tool-call-batch.ts';
import { renderToolCall, renderToolResult } from '../../src/ui/tool-messages.ts';

let win, mount, chat;
const originalFetch = globalThis.fetch;

const shotUrl = id => `/api/browser/screenshot/${id}`;
const image = id => ({ type: 'image', url: shotUrl(id), mime: 'image/png', alt: 'Agent browser screenshot' });
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

/** One model round per call, like an agent checking pages one at a time. */
function browsingHistory() {
  return [
    { role: 'user', content: 'Check every page.' },
    { role: 'assistant', content: '', tool_calls: [call('r', 'browser_navigate', { url: 'http://localhost:5174/' })] },
    { role: 'tool', tool_call_id: 'r', content: 'Navigated to: http://localhost:5174/' },
    { role: 'assistant', content: '', tool_calls: [call('s1', 'browser_screenshot', { tab: 't1' })] },
    { role: 'tool', tool_call_id: 's1', content: 'Screenshot saved: one.png', attachments: [image('one')] },
    { role: 'assistant', content: '', tool_calls: [call('n', 'browser_navigate', { tab: 't1', url: 'http://localhost:5174/settings' })] },
    { role: 'tool', tool_call_id: 'n', content: 'Navigated' },
    { role: 'assistant', content: '', tool_calls: [call('s2', 'browser_screenshot', { tab: 't1' })] },
    { role: 'tool', tool_call_id: 's2', content: 'Screenshot saved: two.png', attachments: [image('two')] },
    { role: 'assistant', content: 'Both pages render.' },
  ];
}

async function waitFor(predicate) {
  for (let i = 0; i < 50; i++) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('timed out');
}

const key = (target, k) => target.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

beforeEach(() => {
  win = new Window();
  installHappyDomGlobals(win);
  DOMPurify.sanitize = DOMPurify(win).sanitize;
  setStorageModeForTests('localStorage');
  globalThis.fetch = async () => Response.json([]);
  installScreenshotClicks(document);
  mount = document.createElement('div');
  mount.id = 'chatArea';
  document.body.append(mount);
  chat = createEmptyChatObject('');
  chat.history = browsingHistory();
  setSessionStateForTests({ version: 2, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
});

afterEach(() => {
  closeScreenshotViewer();
  disposeChatWorkView(mount);
  cancelChatHistoryBackfill();
  setSessionStateForTests(null);
  setStorageModeForTests(null);
  globalThis.fetch = originalFetch;
  win.close();
});

test('a screenshot shows the page its tab was last sent to', () => {
  const previous = [
    { name: 'browser_navigate', args: { url: 'http://a.test/' } },
    { name: 'browser_navigate', args: { tab: 't2', url: 'http://b.test/' } },
    { name: 'browser_navigate', args: { tab: 't1', url: 'http://a.test/x' } },
    { name: 'browser_click', args: { tab: 't1', uid: 3 } },
  ];
  assert.equal(screenshotPageUrl(previous, { tab: 't1' }), 'http://a.test/x');
  assert.equal(screenshotPageUrl(previous, { tab: 't2' }), 'http://b.test/');
  assert.equal(screenshotPageUrl(previous.slice(0, 1), { tab: 't9' }), 'http://a.test/');
  assert.equal(screenshotPageUrl([], {}), '');
  assert.equal(formatScreenshotSource('http://localhost:5174/'), 'localhost:5174');
  assert.equal(formatScreenshotSource('https://example.test/a/b?c=1'), 'example.test/a/b?c=1');
});

test('each browser_batch screenshot shows the page its own steps opened', () => {
  const batch = { tab: 't1', steps: [
    { action: 'screenshot' },
    { action: 'navigate', url: 'http://a.test/new' },
    { action: 'click', selector: 'Save' },
    { action: 'screenshot' },
    { action: 'navigate', url: 'http://a.test/list' },
    { action: 'screenshot' },
  ] };
  const previous = [{ name: 'browser_navigate', args: { tab: 't1', url: 'http://a.test/' } }];
  assert.equal(screenshotPageUrl(previous, batch, 0), 'http://a.test/', 'before its first navigate, the earlier page');
  assert.equal(screenshotPageUrl(previous, batch, 1), 'http://a.test/new');
  assert.equal(screenshotPageUrl(previous, batch, 2), 'http://a.test/list');
  // A later screenshot call sees the last page an earlier batch opened.
  assert.equal(screenshotPageUrl([...previous, { name: 'browser_batch', args: batch }], { tab: 't1' }), 'http://a.test/list');
});

test('turn screenshots come from saved history, once each, with their page', () => {
  chat.history.push(
    { role: 'assistant', content: '', tool_calls: [call('i', 'issue_get', { id: 'MIN-1' })] },
    { role: 'tool', tool_call_id: 'i', content: 'Issue', attachments: [image('issue'), image('one')] },
  );
  assert.deepEqual(getTurnScreenshots(chat, 1, chat.history.length - 1), [
    { url: shotUrl('one'), alt: 'Agent browser screenshot', source: 'localhost:5174' },
    { url: shotUrl('two'), alt: 'Agent browser screenshot', source: 'localhost:5174/settings' },
    { url: shotUrl('issue'), alt: 'Agent browser screenshot', source: '' },
  ]);
});

test('a grid past its limit turns the last tile into +N', () => {
  const shots = Array.from({ length: 11 }, (_, i) => ({ url: shotUrl(i), alt: 'shot', source: '' }));
  const grid = createShotGrid(shots, 'test-grid');
  const tiles = grid.querySelectorAll('.chat-shot');
  assert.equal(tiles.length, 8);
  assert.equal(tiles[7].querySelector('.chat-shot__more').textContent, '+3');
  assert.equal(tiles[7].getAttribute('aria-label'), 'Open 4 more screenshots');
});

test('a collapsed round shows its screenshots, and a tile opens the viewer instead of the round', async () => {
  const rows = ['a', 'b'].map((id) => {
    const wrap = renderToolCall('browser_screenshot', { tab: 't1' });
    renderToolResult(wrap, `Screenshot saved: ${id}.png`, [image(id)]);
    return { name: 'browser_screenshot', wrap };
  });
  const batch = createToolCallBatch(rows);
  mount.classList.add('chat-thread');
  mount.append(batch);
  const tiles = batch.querySelectorAll(':scope > summary > .tool-call-batch__shots > .chat-shot');
  assert.deepEqual([...tiles].map(tile => tile.dataset.shotUrl), [shotUrl('a'), shotUrl('b')]);

  tiles[1].click();
  assert.equal(batch.open, false, 'clicking a tile does not toggle the round');
  const viewer = await waitFor(() => document.querySelector('.shot-viewer'));
  assert.equal(viewer.getAttribute('role'), 'dialog');
  assert.equal(viewer.querySelector('.shot-viewer__count').textContent, '2 / 2');
  assert.match(viewer.querySelector('.shot-viewer__img').getAttribute('src'), /screenshot\/b/);
  assert.equal(viewer.querySelectorAll('.shot-viewer__thumb').length, 2, 'each screenshot once, despite row and round tiles');

  key(viewer, 'ArrowRight');
  assert.equal(viewer.querySelector('.shot-viewer__count').textContent, '1 / 2', 'wraps around');
  assert.equal(viewer.querySelector('.shot-viewer__thumb--current').getAttribute('aria-current'), 'true');
  key(viewer, 'Escape');
  assert.equal(document.querySelector('.shot-viewer'), null);
  assert.equal(document.activeElement, tiles[1], 'focus returns to the tile');
});

test('a finished turn keeps its screenshots visible while its work is folded', async () => {
  renderChatFromHistory(chat);
  const gallery = mount.querySelector(':scope > .chat-turn-shots');
  assert.ok(gallery);
  assert.equal(gallery.hidden, false);
  const reply = [...mount.querySelectorAll(':scope > .msg.assistant')].at(-1);
  assert.equal(reply.nextElementSibling, gallery, 'screenshots follow the reply');
  const tiles = [...gallery.querySelectorAll('.chat-shot')];
  assert.deepEqual(tiles.map(tile => tile.dataset.shotSource), ['localhost:5174', 'localhost:5174/settings']);

  mount.querySelector('.chat-work').click();
  assert.equal(gallery.hidden, true, 'expanded rows show their own tiles');

  tiles[0].click();
  const viewer = await waitFor(() => document.querySelector('.shot-viewer'));
  assert.equal(viewer.querySelector('.shot-viewer__source').textContent, 'localhost:5174');
  assert.equal(viewer.querySelectorAll('.shot-viewer__thumb').length, 2);
});

for (const [name, checkout, root] of [
  ['worktree', { worktreeRoot: '/isolated', startedByLead: 'lead' }, '/isolated'],
  ['Local', {}, '/project'],
  ['missing worktree', { worktreeEnabled: true }, null],
]) test(name + ' assistant images stay scoped to their message checkout', async () => {
  win.happyDOM.setURL('http://localhost/');
  Object.assign(chat, { workspacePath: '/project', ...checkout });
  chat.history = [{ role: 'user', content: 'Check' }, { role: 'assistant', content:
    '![Worktree screenshot](worktree-test.png) ![external](https://example.org/a.png) ![escape](%2e%2e/x.png) ![absolute](/x.png)' }];
  renderChatFromHistory(chat);
  const tiles = mount.querySelectorAll('.chat-shot');
  assert.equal(tiles.length, root ? 1 : 0);
  assert.equal(mount.querySelector('img[alt=external]').getAttribute('src'), 'https://example.org/a.png');
  assert.equal(mount.querySelector('img[src="worktree-test.png"]'), null);
  if (!root) return;
  assert.equal(tiles[0].dataset.shotUrl, '/api/preview/file/worktree-test.png?workspaceRoot=' + encodeURIComponent(root));
  tiles[0].click();
  await waitFor(() => document.querySelector('.shot-viewer'));
});

test('Lead image Markdown uses ordinary screenshot tiles and viewer', async () => {
  win.happyDOM.setURL('http://localhost/');
  globalThis.fetch = async () => Response.json({ budget: { paused: false }, pendingUpdates: 0 });
  chat.lead = { version: 1, projectId: 'project' };
  const child = { ...createEmptyChatObject(''), id: 'child', startedByLead: chat.id, worktreeRoot: '/isolated' };
  setSessionStateForTests({ version: 2, activeId: chat.id, sidebarCollapsed: false, chats: [chat, child] });
  chat.history = [{ role: 'user', content: 'Check' }, { role: 'assistant', content: '![Check](lead-images/' + chat.id + '/child/check.png)' }];
  renderChatFromHistory(chat);
  const tile = mount.querySelector('.chat-shot');
  assert.equal(tile.dataset.shotUrl, '/api/preview/file/check.png?workspaceRoot=%2Fisolated');
  tile.click();
  const viewer = await waitFor(() => document.querySelector('.shot-viewer'));
  assert.equal(viewer.querySelector('.shot-viewer__source').textContent, 'check.png');
});

test('zoom steps and fit never upscale past actual size', () => {
  assert.equal(nextZoomStep(1, 1), 1.5);
  assert.equal(nextZoomStep(1, -1), 0.75);
  assert.equal(nextZoomStep(0.61, 1), 0.75);
  assert.equal(nextZoomStep(4, 1), 8);
  assert.equal(fitScale({ width: 400, height: 300 }, { width: 2000, height: 1200 }), 1);
  assert.equal(fitScale({ width: 2864, height: 1600 }, { width: 1560, height: 888 }), 0.5);
});
