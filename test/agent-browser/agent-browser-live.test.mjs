/**
 * The agent browser end to end on a real Chromium: each agent's private
 * browser starts on first use, has no tab limit, keeps popups as tabs, is
 * isolated from every other agent, closes with its run, and comes back with
 * its cookies, storage and tabs on the next run of the same chat.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-agent-browser-live-'));
const previousHome = process.env.MINNOW_HOME;
process.env.MINNOW_HOME = homeDir;

const { discoverBrowser } = await import('../../server/browser-driver/index.js');
const api = await import('../../server/browser-agent-api.js');
const { AgentBrowserPool } = await import('../../server/agent-browser/pool.js');
const { ChromiumEngine } = await import('../../server/agent-browser/engine.js');
const { loadBrowserState } = await import('../../server/agent-browser/session-store.js');

test.after(async () => {
  await api.shutdownAgentBrowserService().catch(() => {});
  if (previousHome === undefined) delete process.env.MINNOW_HOME;
  else process.env.MINNOW_HOME = previousHome;
  await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// A delayed entry animation, a controlled input that only listens to input
// events, a select, twin buttons named only by text, an uppercase heading and
// a popup opener.
const PAGE = `<!doctype html><html><head><title>Bench</title><style>
  @keyframes rise { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: none; } }
  .card { animation: rise 500ms ease-out 200ms both; }
  .eyebrow { text-transform: uppercase; }
  .hidden { display: none; }
</style></head><body>
  <h1>Strawberry Cloud</h1>
  <p class="eyebrow">Process log</p>
  <section class="card">
    <label for="name">Recipe name</label><input id="name">
    <label>Candy type <select id="kind"><option value="gummy">Gummy</option><option value="hard">Hard candy</option></select></label>
    <button class="hidden">Save verdict</button>
    <button id="save">Save verdict</button>
    <button id="pop" onclick="window.open('/second', '_blank')">Open details</button>
    <button id="ask" onclick="document.body.dataset.answer = String(confirm('Really?'))">Ask</button>
  </section>
  <output id="state"></output>
  <script>
    const state = { name: '' };
    document.getElementById('name').addEventListener('input', (e) => { state.name = e.target.value; });
    document.getElementById('kind').addEventListener('change', (e) => { document.body.dataset.kind = e.target.value; });
    document.getElementById('save').addEventListener('click', () => { document.getElementById('state').textContent = 'saved:' + state.name; });
  </script>
</body></html>`;

/** @param {import('node:test').TestContext} t */
async function setup(t, { lingerMs = 300 } = {}) {
  const capability = await discoverBrowser();
  if (!capability.available) {
    t.skip(capability.detail);
    return null;
  }
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url === '/second') res.end('<!doctype html><title>Details</title><h1>Details page</h1>');
    else res.end(PAGE);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const engine = new ChromiumEngine();
  const pool = new AgentBrowserPool({ engine, lingerMs, reapIntervalMs: 60_000 });
  api.setAgentBrowserPoolForTests(pool);
  t.after(async () => {
    await pool.closeAll();
    api.setAgentBrowserPoolForTests(null);
    await new Promise((resolve) => server.close(resolve));
  });
  return { base, pool, engine };
}

/** Call a tool as one agent; returns the result text. */
async function call(owner, name, args = {}) {
  const out = await api.executeAgentBrowserTool(name, args, { runtimeOwner: owner });
  assert.ok(out, `${name} is an agent browser tool`);
  return out;
}

const run = (chatId, runId, browserAgent) => ({ chatId, runId, agentId: `${runId}-agent`, ...(browserAgent ? { browserAgent } : {}) });

test('a browser starts on first use and drives a real page by selector, with no tab limit and popups as tabs', { timeout: 120_000 }, async (t) => {
  const ctx = await setup(t);
  if (!ctx) return;
  const { base, pool, engine } = ctx;
  const owner = run('chat-a', 'run-1');

  assert.equal(engine.running, false, 'nothing runs before the first browser call');
  const opened = await call(owner, 'browser_navigate', { url: base, wait_for: 'process log' });
  assert.match(opened.result, /Navigated to: http:\/\/127\.0\.0\.1:\d+\/\nTitle: Bench/);
  assert.match(opened.result, /found after/);
  assert.match(opened.result, /\[tab t1 of 1 · http:\/\/127\.0\.0\.1:\d+\/ · "Bench"\]$/);
  assert.equal(engine.running, true);
  if (engine.options.headless) {
    const { targetInfos } = await engine.sendBrowser('Target.getTargets');
    assert.equal(targetInfos.filter(target => target.type === 'page').length, 1, 'only the requested agent tab is open');
  }

  // A label, an option label and visible text name the elements; a hidden twin is skipped.
  assert.match((await call(owner, 'browser_fill', { selector: 'Recipe name', value: 'Salted Grapefruit' })).result, /Filled input "Recipe name"/);
  assert.match((await call(owner, 'browser_fill', { selector: '#kind', value: 'hard candy' })).result, /chose option "Hard candy"/);
  assert.match((await call(owner, 'browser_click', { selector: 'save verdict', wait_for: 'saved:' })).result, /Clicked button "Save verdict"/);
  assert.equal((await call(owner, 'browser_eval', { expression: `document.getElementById('state').textContent` })).result.split('\n')[0], 'saved:Salted Grapefruit');
  assert.match((await call(owner, 'browser_click', { selector: 'Delete everything' })).result, /^Error: no visible element matches "Delete everything"/);

  // Dialogs are accepted and reported.
  const asked = await call(owner, 'browser_click', { selector: '#ask' });
  assert.match(asked.result, /^Tab t1 showed a confirm "Really\?"; it was accepted\./);
  assert.match((await call(owner, 'browser_eval', { expression: 'document.body.dataset.answer' })).result, /^true\n/);

  // A popup becomes the agent's next tab.
  // The notice comes with whichever call follows the popup opening.
  let seen = (await call(owner, 'browser_click', { selector: 'Open details' })).result;
  for (let i = 0; i < 50 && !/^t2/m.test(seen); i++) {
    seen += (await call(owner, 'browser_tabs', {})).result;
    if (!/^t2/m.test(seen)) await new Promise((r) => setTimeout(r, 100));
  }
  assert.match(seen, /Tab t2 opened from t1/);
  const details = await call(owner, 'browser_snapshot', { tab: 't2' });
  assert.match(details.result, /Details page/);

  // No limit: thirty more tabs open without reserving anything.
  for (let i = 0; i < 30; i++) {
    const out = await call(owner, 'browser_tabs', { action: 'new' });
    assert.doesNotMatch(out.result, /^Error/, out.result);
  }
  assert.equal(pool.list()[0].tabs.length, 32);
  assert.match((await call(owner, 'browser_tabs', { action: 'close', tab: 't5' })).result, /Closed tab t5/);
  assert.equal(pool.list()[0].tabs.length, 31);

  // One batch walks a flow and attaches its screenshots in order.
  const batch = await call(owner, 'browser_batch', {
    tab: 't1',
    steps: [
      { action: 'navigate', url: base, wait_for: 'Strawberry Cloud' },
      { action: 'fill', selector: 'Recipe name', value: 'Mint' },
      { action: 'press', key: 'Tab' },
      { action: 'click', selector: 'Save verdict', wait_for: 'saved:Mint' },
      { action: 'screenshot' },
      { action: 'navigate', url: `${base}/second` },
      { action: 'screenshot', full_page: true },
    ],
  });
  assert.match(batch.result, /^Ran all 7 steps\./);
  assert.equal(batch.attachments.length, 2);
  assert.match(batch.attachments[0].dataUrl, /^data:image\/png;base64,/);
  assert.equal(await [...pool.entries.values()][0].tail, undefined, 'the queue releases the screenshot payload');

  // A refused connection lands on Chrome's error page without bricking the tab.
  const refused = http.createServer();
  await new Promise((resolve) => refused.listen(0, '127.0.0.1', resolve));
  const refusedUrl = `http://127.0.0.1:${refused.address().port}/`;
  await new Promise((resolve) => refused.close(resolve));
  await call(owner, 'browser_navigate', { url: refusedUrl });
  assert.match((await call(owner, 'browser_eval', { expression: '6 * 7' })).result, /^42\n/);
  assert.match((await call(owner, 'browser_navigate', { url: base })).result, /Title: Bench/);
});

test('agents are isolated, close with their run, and a later run of the chat gets its session back', { timeout: 120_000 }, async (t) => {
  const ctx = await setup(t, { lingerMs: 200 });
  if (!ctx) return;
  const { base, pool, engine } = ctx;
  const first = run('chat-b', 'run-1');
  const other = run('chat-c', 'run-9');
  const sub = run('chat-b', 'sub-run', 'sub:sub-run');

  await call(first, 'browser_navigate', { url: base });
  await call(first, 'browser_eval', { expression: `document.cookie = 'who=first; max-age=3600'; localStorage.setItem('draft', 'kept'); 1` });
  await call(first, 'browser_navigate', { url: `${base}/second`, new_tab: true });

  // Another chat and this chat's sub-agent each have their own browser.
  await call(other, 'browser_navigate', { url: base });
  assert.match((await call(other, 'browser_eval', { expression: 'document.cookie' })).result, /^\n|^\(empty|^$|^\s*\n/);
  await call(sub, 'browser_navigate', { url: base });
  assert.doesNotMatch((await call(sub, 'browser_eval', { expression: 'document.cookie' })).result, /who=first/);
  assert.equal(pool.list().length, 3);

  // A run that no longer owns a browser cannot close it.
  assert.equal(await api.releaseAgentBrowser({ ...first, agentId: 'someone-else' }), false);

  // The run ends: its browser saves and closes; the others stay.
  assert.equal(await api.releaseAgentBrowser(first), true);
  assert.equal(pool.list().length, 2);
  const saved = await loadBrowserState('chat-b', 'main');
  assert.ok(saved);
  assert.deepEqual(saved.tabs.map((tab) => tab.id), ['t1', 't2']);
  assert.ok(saved.cookies.some((cookie) => cookie.name === 'who'));
  const raw = await fs.readdir(path.join(homeDir, 'agent-browser', 'sessions'), { recursive: true });
  for (const file of raw.filter((name) => String(name).endsWith('.json'))) {
    const text = await fs.readFile(path.join(homeDir, 'agent-browser', 'sessions', String(file)), 'utf8');
    assert.equal(JSON.parse(text).encrypted, true, 'the saved session is encrypted');
    assert.doesNotMatch(text, /"name"|"draft"|127\.0\.0\.1/, 'no cookie, storage or URL in plain text');
  }

  // When the last browser closes, the shared process stops after a short linger.
  await api.releaseAgentBrowser(other);
  await api.releaseAgentBrowser(sub);
  for (let i = 0; i < 50 && engine.running; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(engine.running, false);

  // The next run of the chat: tabs come back dormant, sign-ins and storage come back.
  const second = run('chat-b', 'run-2');
  const tabs = await call(second, 'browser_tabs', {});
  assert.match(tabs.result, /Restored your browser from earlier in this chat \(cookies and 2 tabs/);
  assert.match(tabs.result, /t1 \(not loaded yet\)/);
  assert.match(tabs.result, /t2 \(current\) \(not loaded yet\)/);
  assert.match((await call(second, 'browser_eval', { tab: 't1', expression: `document.cookie + '|' + localStorage.getItem('draft')` })).result, /^who=first\|kept\n/);
  assert.match((await call(second, 'browser_tabs', { action: 'new' })).result, /Opened tab t3/);

  // The old run's late release does not close the new run's browser.
  assert.equal(await api.releaseAgentBrowser(first), false);
  assert.equal(pool.list().length, 1);

  // browser_close forgets the session; deleting the chat forgets it too.
  assert.match((await call(second, 'browser_close')).result, /Closed your browser and cleared its saved session/);
  assert.equal(await loadBrowserState('chat-b', 'main'), null);
  await call(second, 'browser_navigate', { url: base });
  await api.releaseAgentBrowser(second);
  assert.ok(await loadBrowserState('chat-b', 'main'));
  await api.forgetChatAgentBrowsers('chat-b');
  assert.equal(await loadBrowserState('chat-b', 'main'), null);
});

test('idle cleanup skips busy commands and stops an empty engine even after a failed open', async t => {
  const engine = new ChromiumEngine();
  let running = false, fail = true, now = 0;
  Object.defineProperty(engine, 'running', { get: () => running });
  engine.createContext = async () => {
    running = true;
    if (fail) throw new Error('context failed');
    return 'context';
  };
  engine.close = async () => { running = false; };
  const pool = new AgentBrowserPool({ engine, now: () => now });
  t.after(() => pool.closeAll());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const owner = run('idle', 'one');
  await assert.rejects(pool.withAgent(owner, async () => {}), /context failed/);
  t.mock.timers.tick(15_000);
  assert.equal(running, false);
  fail = false;
  await pool.withAgent(owner, async () => {
    now += 600_000;
    assert.equal(await pool.reap(), 0);
  });
  assert.equal(await pool.reap(), 0);
  now += 300_000;
  assert.equal(await pool.reap(), 1);
  assert.equal(running, true);
  t.mock.timers.tick(15_000);
  assert.equal(running, false);
});

test('without a chat or agent run to belong to, the tools refuse instead of sharing a browser', async () => {
  const out = await api.executeAgentBrowserTool('browser_navigate', { url: 'http://127.0.0.1:1/' }, {});
  assert.match(out.result, /^Error: the agent browser needs a chat or agent run to belong to/);
  assert.equal(await api.executeAgentBrowserTool('read_file', {}, {}), null);
});
