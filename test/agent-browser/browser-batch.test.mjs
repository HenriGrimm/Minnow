/**
 * browser_batch runs a whole flow on one owned tab in a single tool call: each
 * step reuses its single tool's code, the batch stops at the first failure or
 * missed wait_for, and screenshots come back as attachments in order.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-batch-'));
process.env.MINNOW_HOME = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const { executeAgentBrowserTool, setAgentBrowserServiceForTests, MAX_BATCH_STEPS } = await import('../../server/browser-agent-api.js');
const { AGENT_BROWSER_TOOL_DEFINITIONS } = await import('../../server/tools/agent-browser-tool-defs.js');
const { BUILT_IN_TOOLS } = await import('../../server/tools/builtin-catalog.js');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const opts = { runtimeOwner: { chatId: 'chat-1', runId: 'run-1', agentId: 'agent-1' } };
const URL_A = 'http://127.0.0.1:5173/#/recipes';

let calls;
let shots;

beforeEach(async () => {
  calls = [];
  shots = 0;
  const shotFile = path.join(home, 'shot.png');
  fs.writeFileSync(shotFile, PNG);
  setAgentBrowserServiceForTests({
    listTabs: () => [],
    listOwnedTabs: () => [],
    updateTabPolicy() {},
    async reserveTab() { return { tab: { tabId: 'T1' }, lease: 'L1' }; },
    async navigate(input) { calls.push(['navigate', input.url]); return { url: input.url, title: 'Recipes', outcome: 'loaded' }; },
    async click(input) {
      calls.push(['click', input.selector]);
      if (input.selector === 'Missing') throw new Error('no visible element matches "Missing"; try a CSS selector or browser_snapshot');
      return { selector: input.selector, role: 'button', name: input.selector };
    },
    async fill(input) { calls.push(['fill', input.selector, input.text]); return { selector: input.selector, role: 'textbox', name: input.selector, length: input.text.length }; },
    async evaluate(input) { calls.push(['eval', input.expression]); return 3; },
    async snapshot() { calls.push(['snapshot']); return { text: '[1] button "Save"' }; },
    async waitFor(input) {
      calls.push(['waitFor', input.query]);
      return input.query === 'Never'
        ? { found: false, waitedMs: 10_000, outline: '#/recipes | Recipes | "Recipes"' }
        : { found: true, waitedMs: 15 };
    },
    async screenshot(input) {
      calls.push(['screenshot', input.fullPage]);
      shots += 1;
      return { ok: true, id: `shot-${shots}`, filePath: shotFile, sizeBytes: 2048 };
    },
  });
  const reserved = await executeAgentBrowserTool('browser_reserve_tab', {}, opts);
  assert.match(reserved.result, /Reserved agent browser tab T1/);
  calls = [];
});

afterEach(() => setAgentBrowserServiceForTests(null));

const run = (steps) => executeAgentBrowserTool('browser_batch', { tab_id: 'T1', steps }, opts);

test('a whole flow runs in one call and returns every screenshot in order', async () => {
  const out = await run([
    { action: 'navigate', url: URL_A, wait_for: 'Recipes' },
    { action: 'screenshot', full_page: true },
    { action: 'fill', selector: 'Recipe name', value: 'Sour cherry' },
    { action: 'click', selector: 'Save', wait_for: 'Saved' },
    { action: 'eval', expression: 'document.querySelectorAll(".card").length' },
    { action: 'screenshot' },
  ]);
  assert.match(out.result, /^Ran all 6 steps\./);
  assert.match(out.result, /1\. navigate "http:\/\/127\.0\.0\.1:5173\/#\/recipes"\nNavigated to: .*\nTitle: Recipes\nOutcome: loaded\nWaited for: "Recipes" \(found after 15 ms\)/);
  assert.match(out.result, /3\. fill "Recipe name"\nFilled textbox "Recipe name" \(matched "Recipe name"\) with 11 characters/);
  assert.match(out.result, /4\. click "Save"\nClicked button "Save" \(matched "Save"\)\nWaited for: "Saved"/);
  assert.match(out.result, /5\. eval\n3/);
  assert.deepEqual(out.attachments.map(a => a.url), ['/api/browser/screenshot/shot-1', '/api/browser/screenshot/shot-2']);
  assert.deepEqual(calls, [
    ['navigate', URL_A], ['waitFor', 'Recipes'],
    ['screenshot', true],
    ['fill', 'Recipe name', 'Sour cherry'],
    ['click', 'Save'], ['waitFor', 'Saved'],
    ['eval', 'document.querySelectorAll(".card").length'],
    ['screenshot', false],
  ]);
});

test('a failed step stops the batch and keeps what already ran', async () => {
  const out = await run([
    { action: 'screenshot' },
    { action: 'click', selector: 'Missing' },
    { action: 'click', selector: 'Save' },
    { action: 'screenshot' },
  ]);
  assert.match(out.result, /^Error: Stopped: step 2 failed\. Ran 2 of 4 steps; steps 3-4 did not run\./);
  assert.match(out.result, /2\. click "Missing"\nError: no visible element matches "Missing"/);
  assert.equal(out.attachments.length, 1, 'the screenshot taken before the failure is kept');
  assert.deepEqual(calls, [['screenshot', false], ['click', 'Missing']]);
});

test('a missed wait_for stops the batch before acting on the wrong page', async () => {
  const out = await run([
    { action: 'navigate', url: URL_A },
    { action: 'wait_for', wait_for: 'Never' },
    { action: 'click', selector: 'Save' },
  ]);
  assert.match(out.result, /^Error: Stopped: step 2 did not find "Never"\. Ran 2 of 3 steps; step 3 did not run\./);
  assert.match(out.result, /Page shows: #\/recipes \| Recipes/);
  assert.equal(out.attachments, undefined);
  assert.deepEqual(calls.map(c => c[0]), ['navigate', 'waitFor']);
});

test('a malformed batch is refused before any step runs', async () => {
  const cases = [
    [[], /steps must be a non-empty array/],
    [[{ action: 'screenshot' }, { action: 'hover', selector: 'x' }], /step 2: action must be one of/],
    [[{ action: 'click' }], /step 1: click needs selector or uid/],
    [[{ action: 'fill', selector: 'Name' }], /step 1: fill needs value/],
    [[{ action: 'navigate' }], /step 1: navigate needs url/],
    [[{ action: 'wait_for' }], /step 1: wait_for needs/],
    [Array.from({ length: 7 }, () => ({ action: 'screenshot' })), /at most 6 screenshots/],
    [Array.from({ length: MAX_BATCH_STEPS + 1 }, () => ({ action: 'snapshot' })), /at most 20 steps/],
  ];
  for (const [steps, pattern] of cases) {
    const out = await run(steps);
    assert.match(out.result, /^Error: /);
    assert.match(out.result, pattern);
  }
  assert.deepEqual(calls, [], 'nothing ran');
});

test('both catalogs offer browser_batch on the agent surface only', () => {
  const agent = AGENT_BROWSER_TOOL_DEFINITIONS.find(def => def.function.name === 'browser_batch');
  const catalog = BUILT_IN_TOOLS.find(row => row.id === 'browser_batch');
  for (const params of [agent.function.parameters, catalog.definition.function.parameters]) {
    assert.deepEqual(params.required, ['tab_id', 'steps']);
    assert.deepEqual(params.properties.surface.enum, ['agent']);
    assert.deepEqual(params.properties.steps.items.properties.action.enum,
      ['navigate', 'click', 'fill', 'wait_for', 'screenshot', 'eval', 'snapshot']);
  }
});
