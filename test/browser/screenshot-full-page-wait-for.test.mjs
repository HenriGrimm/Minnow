import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-shot-'));
process.env.MINNOW_HOME = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const { BrowserPage, FULL_PAGE_MAX_HEIGHT } = await import('../../server/browser-driver/session.js');
const { AGENT_BROWSER_TOOL_DEFINITIONS } = await import('../../server/tools/agent-browser-tool-defs.js');
const { BUILT_IN_TOOLS } = await import('../../server/tools/builtin-catalog.js');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64').toString('base64');

/**
 * A page wired to a fake CDP client that records what it was sent.
 * @param {{ contentHeight?: number, appearsAfter?: number }} [opts]
 */
function fakePage({ contentHeight = 2_400, appearsAfter = 0 } = {}) {
  const sent = [];
  const started = Date.now();
  const client = {
    on() {}, off() {},
    async send(method, params) {
      sent.push({ method, params });
      if (method === 'Page.getLayoutMetrics') {
        return { cssContentSize: { width: 1280, height: contentHeight }, cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 } };
      }
      if (method === 'Page.captureScreenshot') return { data: PNG };
      if (method === 'Runtime.evaluate') return { result: { value: Date.now() - started >= appearsAfter } };
      return {};
    },
  };
  const page = new BrowserPage();
  Object.assign(page, { alive: true, client, options: { commandTimeoutMs: 1_000 } });
  return { page, sent };
}

test('a viewport screenshot sends no clip', async () => {
  const { page, sent } = fakePage();
  const shot = await page.screenshot();
  assert.equal(shot.ok, true);
  assert.equal(shot.fullPage, undefined);
  const capture = sent.find(row => row.method === 'Page.captureScreenshot');
  assert.deepEqual(capture.params, { format: 'png' });
});

test('full_page captures the whole content height in one image', async () => {
  const { page, sent } = fakePage({ contentHeight: 2_400 });
  const shot = await page.screenshot({ fullPage: true });
  assert.equal(shot.ok, true);
  assert.deepEqual(shot.fullPage, { width: 1280, height: 2_400, contentHeight: 2_400 });
  const capture = sent.find(row => row.method === 'Page.captureScreenshot');
  assert.equal(capture.params.captureBeyondViewport, true);
  assert.deepEqual(capture.params.clip, { x: 0, y: 0, width: 1280, height: 2_400, scale: 1 });
});

test('a very tall page is capped and reports its real height', async () => {
  const { page } = fakePage({ contentHeight: 20_000 });
  const shot = await page.screenshot({ fullPage: true });
  assert.deepEqual(shot.fullPage, { width: 1280, height: FULL_PAGE_MAX_HEIGHT, contentHeight: 20_000 });
});

test('waitFor polls until the text or selector appears', async () => {
  const { page, sent } = fakePage({ appearsAfter: 250 });
  const out = await page.waitFor('Batches', { timeoutMs: 2_000, intervalMs: 50 });
  assert.equal(out.found, true);
  assert.ok(out.waitedMs >= 200 && out.waitedMs < 1_500, `waited ${out.waitedMs}ms`);
  const probe = sent.find(row => row.method === 'Runtime.evaluate').params.expression;
  assert.match(probe, /querySelector\(q\)/);
  assert.match(probe, /innerText\.toLowerCase\(\)\.includes\(q\.toLowerCase\(\)\)/);
  assert.match(probe, /"Batches"/);
});

test('waitFor gives up at its budget instead of hanging', async () => {
  const { page } = fakePage({ appearsAfter: 60_000 });
  const out = await page.waitFor('#never', { timeoutMs: 200, intervalMs: 50 });
  assert.equal(out.found, false);
  assert.ok(out.waitedMs >= 200 && out.waitedMs < 1_000, `waited ${out.waitedMs}ms`);
});

test('both browser schemas offer full_page and wait_for', () => {
  const agent = new Map(AGENT_BROWSER_TOOL_DEFINITIONS.map(def => [def.function.name, def.function.parameters.properties]));
  const catalog = new Map(BUILT_IN_TOOLS.map(row => [row.id, row.definition.function.parameters.properties]));
  for (const props of [agent, catalog]) {
    assert.equal(props.get('browser_screenshot').full_page.type, 'boolean');
    for (const name of ['browser_screenshot', 'browser_navigate', 'browser_click']) assert.equal(props.get(name).wait_for.type, 'string', name);
  }
});

test('the agent tools pass full_page through and report wait_for outcomes', async () => {
  const { executeAgentBrowserTool, setAgentBrowserServiceForTests } = await import('../../server/browser-agent-api.js');
  const shotFile = path.join(home, 'shot.png');
  fs.writeFileSync(shotFile, Buffer.from(PNG, 'base64'));
  const calls = [];
  setAgentBrowserServiceForTests({
    listTabs: () => [],
    listOwnedTabs: () => [],
    updateTabPolicy() {},
    async reserveTab() { return { tab: { tabId: 'T1' }, lease: 'L1' }; },
    async navigate(input) { calls.push(['navigate', input.url]); return { url: input.url, title: 'Batches', outcome: 'loaded' }; },
    async click(input) { calls.push(['click', input.uid]); return { uid: input.uid, role: 'link', name: 'Batches' }; },
    async waitFor(input) { calls.push(['waitFor', input.query]); return { found: input.query !== '#missing', waitedMs: 12 }; },
    async screenshot(input) {
      calls.push(['screenshot', input.fullPage]);
      return { ok: true, id: 'shot', filePath: shotFile, sizeBytes: 1024, fullPage: input.fullPage ? { width: 1280, height: 6_000, contentHeight: 9_000 } : undefined };
    },
  });
  try {
    const owner = { chatId: 'chat-1', runId: 'run-1', agentId: 'agent-1' };
    const opts = { runtimeOwner: owner };
    const reserved = await executeAgentBrowserTool('browser_reserve_tab', {}, opts);
    assert.match(reserved.result, /Reserved agent browser tab T1/);

    const nav = await executeAgentBrowserTool('browser_navigate', { tab_id: 'T1', url: 'http://127.0.0.1:5173/#/batches', wait_for: 'Batches' }, opts);
    assert.match(nav.result, /Outcome: loaded\nWaited for: "Batches" \(found after 12 ms\)/);

    const click = await executeAgentBrowserTool('browser_click', { tab_id: 'T1', uid: 3, wait_for: '#missing' }, opts);
    assert.match(click.result, /Clicked \[3\] link "Batches"\nWaited for: "#missing" \(NOT found after 12 ms\)/);

    const shot = await executeAgentBrowserTool('browser_screenshot', { tab_id: 'T1', full_page: true, wait_for: 'h1' }, opts);
    assert.match(shot.result, /Full page: 1280×6000 \(page is 9000px tall; captured the top 6000px/);
    assert.equal(shot.attachments.length, 1);

    const plain = await executeAgentBrowserTool('browser_screenshot', { tab_id: 'T1' }, opts);
    assert.doesNotMatch(plain.result, /Full page|Waited for/);

    assert.deepEqual(calls, [
      ['navigate', 'http://127.0.0.1:5173/#/batches'], ['waitFor', 'Batches'],
      ['click', 3], ['waitFor', '#missing'],
      ['waitFor', 'h1'], ['screenshot', true],
      ['screenshot', false],
    ]);
  } finally {
    setAgentBrowserServiceForTests(null);
  }
});
