/**
 * browser_batch end to end on a real Chromium page, through the same
 * executeAgentBrowserTool path chats use: one call fills a form, submits it,
 * waits for the result, moves to another page and screenshots both.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-agent-browser-batch-'));
const previousHome = process.env.MINNOW_HOME;
process.env.MINNOW_HOME = homeDir;

const { discoverBrowser } = await import('../../server/browser-driver/index.js');
const { createAgentBrowserService } = await import('../../server/agent-browser/index.js');
const { executeAgentBrowserTool, setAgentBrowserServiceForTests } = await import('../../server/browser-agent-api.js');

test.after(async () => {
  if (previousHome === undefined) delete process.env.MINNOW_HOME;
  else process.env.MINNOW_HOME = previousHome;
  await fs.rm(homeDir, { recursive: true, force: true });
});

const PAGES = {
  '/new': `<!doctype html><title>New recipe</title><h1>New recipe</h1>
    <label for="name">Recipe name</label><input id="name">
    <button id="save">Save recipe</button><p id="out"></p>
    <script>
      document.getElementById('save').addEventListener('click', () => {
        setTimeout(() => { document.getElementById('out').textContent = 'Saved ' + document.getElementById('name').value; }, 150);
      });
    </script>`,
  '/list': '<!doctype html><title>Recipes</title><h1>Recipe shelf</h1><ul><li>Sour cherry</li></ul>',
};

test('one browser_batch call walks a form flow and screenshots two pages', { timeout: 90_000 }, async (t) => {
  const capability = await discoverBrowser();
  if (!capability.available) return t.skip(capability.detail);

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGES[req.url] ?? PAGES['/list']);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const service = createAgentBrowserService({
    viewport: { width: 1000, height: 700 },
    launchOptions: { executablePath: capability.executablePath, allowedOriginPatterns: ['http://127.0.0.1:*'], hardTimeoutMs: 60_000 },
  });
  setAgentBrowserServiceForTests(service);
  t.after(async () => {
    setAgentBrowserServiceForTests(null);
    await service.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const opts = { runtimeOwner: { chatId: 'chat-b', runId: 'run-b', agentId: 'agent-b' } };
  const reserved = await executeAgentBrowserTool('browser_reserve_tab', {}, opts);
  const tabId = /Reserved agent browser tab (\S+)/.exec(reserved.result)?.[1];
  assert.ok(tabId, reserved.result);

  const out = await executeAgentBrowserTool('browser_batch', { tab_id: tabId, steps: [
    { action: 'navigate', url: `${base}/new`, wait_for: 'New recipe' },
    { action: 'fill', selector: 'Recipe name', value: 'Sour cherry' },
    { action: 'click', selector: 'Save recipe', wait_for: 'saved sour cherry' },
    { action: 'screenshot' },
    { action: 'navigate', url: `${base}/list` },
    { action: 'wait_for', wait_for: 'h1' },
    { action: 'eval', expression: 'document.querySelectorAll("li").length' },
    { action: 'screenshot', full_page: true },
  ] }, opts);

  assert.match(out.result, /^Ran all 8 steps\./, out.result);
  assert.match(out.result, /Filled input "Recipe name" \(matched "Recipe name"\) with 11 characters/);
  assert.match(out.result, /Clicked button "Save recipe" \(matched "Save recipe"\)\nWaited for: "saved sour cherry" \(found after \d+ ms\)/);
  assert.match(out.result, /7\. eval\n1/);
  assert.equal(out.attachments.length, 2);
  for (const image of out.attachments) {
    assert.equal(image.mime, 'image/png');
    assert.ok(Buffer.from(image.dataUrl.split(',')[1], 'base64').subarray(1, 4).equals(Buffer.from('PNG')));
  }
  assert.notEqual(out.attachments[0].url, out.attachments[1].url);

  // A step that cannot find its target stops the rest; nothing after it runs.
  const stopped = await executeAgentBrowserTool('browser_batch', { tab_id: tabId, steps: [
    { action: 'click', selector: 'Delete everything' },
    { action: 'navigate', url: `${base}/new` },
  ] }, opts);
  assert.match(stopped.result, /^Error: Stopped: step 1 failed\. Ran 1 of 2 steps; step 2 did not run\./);
  const title = await executeAgentBrowserTool('browser_eval', { tab_id: tabId, expression: 'document.title' }, opts);
  assert.equal(title.result, 'Recipes', 'the skipped navigate never ran');
});
