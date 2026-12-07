import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-agent-browser-selector-'));
const previousHome = process.env.MINNOW_HOME;
process.env.MINNOW_HOME = homeDir;

const { discoverBrowser } = await import('../../server/browser-driver/index.js');
const { createAgentBrowserService } = await import('../../server/agent-browser/index.js');

test.after(async () => {
  if (previousHome === undefined) delete process.env.MINNOW_HOME;
  else process.env.MINNOW_HOME = previousHome;
  await fs.rm(homeDir, { recursive: true, force: true });
});

// Mirrors the pages run-3 drove through browser_eval: a staggered entry
// animation, a controlled input that only listens to input events, a select,
// buttons named only by their text, and an uppercase CSS heading.
const PAGE = `<!doctype html><html><head><title>Bench</title><style>
  @keyframes rise { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: none; } }
  @keyframes spin { to { transform: rotate(360deg); } }
  .card { animation: rise 500ms ease-out 200ms both; }
  .spinner { width: 10px; height: 10px; animation: spin 1s linear infinite; }
  .eyebrow { text-transform: uppercase; }
  .hidden { display: none; }
</style></head><body>
  <h1>Strawberry Cloud</h1>
  <p class="eyebrow">Process log</p>
  <div class="spinner"></div>
  <section class="card">
    <label for="name">Recipe name</label><input id="name">
    <input placeholder="Batch size in grams" type="number">
    <label>Candy type <select id="kind"><option value="gummy">Gummy</option><option value="hard">Hard candy</option></select></label>
    <button class="hidden">Save verdict</button>
    <button id="save">Save verdict</button>
    <button id="other">Start batch</button>
  </section>
  <output id="state"></output>
  <script>
    const state = { name: '' };
    document.getElementById('name').addEventListener('input', (e) => { state.name = e.target.value; });
    document.getElementById('kind').addEventListener('change', (e) => { document.body.dataset.kind = e.target.value; });
    document.getElementById('save').addEventListener('click', () => { document.getElementById('state').textContent = 'saved:' + state.name; });
    document.getElementById('other').addEventListener('click', () => { document.body.dataset.other = 'yes'; });
  </script>
</body></html>`;

test('click and fill by selector or text, settled screenshots, and case-insensitive waits on a real page', { timeout: 90_000 }, async (t) => {
  const capability = await discoverBrowser();
  if (!capability.available) return t.skip(capability.detail);

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const service = createAgentBrowserService({
    viewport: { width: 1000, height: 700 },
    launchOptions: { executablePath: capability.executablePath, allowedOriginPatterns: ['http://127.0.0.1:*'], hardTimeoutMs: 60_000 },
  });
  t.after(async () => {
    await service.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const owner = { chatId: 'chat-s', runId: 'run-s', agentId: 'agent-s' };
  const reserved = await service.reserveTab(owner, { url: baseUrl });
  const call = { owner, tabId: reserved.tab.tabId, lease: reserved.lease };
  const session = service.tabs.get(reserved.tab.tabId).session;

  // The first settle sits out the delayed entry animation; the infinite spinner never holds it.
  const firstSettle = await session.settle();
  assert.ok(firstSettle >= 300 && firstSettle < 1_400, `settled after ${firstSettle} ms`);
  assert.equal(await service.evaluate({ ...call, expression: `getComputedStyle(document.querySelector('.card')).opacity` }), '1');
  const again = await session.settle();
  assert.ok(again < 400, `an idle page settles at once (${again} ms)`);

  // No snapshot taken: a label, a placeholder and an option label name the fields.
  const filled = await service.fill({ ...call, selector: 'Recipe name', text: 'Salted Grapefruit' });
  assert.equal(filled.role, 'input');
  assert.equal(filled.name, 'Recipe name');
  await service.fill({ ...call, selector: 'batch size', text: '800' });
  assert.equal(await service.evaluate({ ...call, expression: `document.querySelector('[type=number]').value` }), '800');
  const chosen = await service.fill({ ...call, selector: '#kind', text: 'hard candy' });
  assert.equal(chosen.option, 'Hard candy');
  assert.equal(await service.evaluate({ ...call, expression: 'document.body.dataset.kind' }), 'hard');
  await assert.rejects(service.fill({ ...call, selector: '#kind', text: 'caramel' }), /no option matches "caramel"; options: Gummy, Hard candy/);

  // Visible text picks the shown button over a hidden twin; CSS works too.
  const clicked = await service.click({ ...call, selector: 'save verdict' });
  assert.equal(clicked.name, 'Save verdict');
  assert.equal(await service.evaluate({ ...call, expression: `document.getElementById('state').textContent` }), 'saved:Salted Grapefruit');
  await service.click({ ...call, selector: '#other' });
  assert.equal(await service.evaluate({ ...call, expression: 'document.body.dataset.other' }), 'yes');
  await assert.rejects(service.click({ ...call, selector: 'Delete everything' }), /no visible element matches "Delete everything"/);
  await assert.rejects(service.click({ ...call }), /pass uid \(from browser_snapshot\) or selector/);

  // innerText applies text-transform, so waits compare without case; a miss names the headings.
  assert.equal((await service.waitFor({ ...call, query: 'PROCESS LOG', waitMs: 500 })).found, true);
  const missed = await service.waitFor({ ...call, query: 'Cure watch', waitMs: 200 });
  assert.equal(missed.found, false);
  assert.match(missed.outline, /^\/ \| Bench \| "Strawberry Cloud"$/);

  const shot = await service.screenshot({ ...call });
  assert.equal(shot.ok, true);
});
