import assert from 'node:assert/strict';
import test from 'node:test';
import { AGENT_BROWSER_TOOL_IDS, DEFAULT_HEADLESS_TOOL_IDS, isRendererOnlyTool } from '../../server/runner/tool-set.js';
import { agentBrowserToolDefinition } from '../../server/tools/agent-browser-tool-defs.js';

test('headless agent browser tools use server handlers', () => {
  for (const id of AGENT_BROWSER_TOOL_IDS) {
    assert.ok(DEFAULT_HEADLESS_TOOL_IDS.includes(id));
    assert.equal(isRendererOnlyTool(id), false);
  }
});

test('agent browser schemas default to the current tab and never expose ownership arguments', () => {
  assert.deepEqual([...AGENT_BROWSER_TOOL_IDS], [
    'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_fill', 'browser_press',
    'browser_eval', 'browser_screenshot', 'browser_batch', 'browser_tabs', 'browser_close',
  ]);
  for (const id of AGENT_BROWSER_TOOL_IDS) {
    const schema = agentBrowserToolDefinition(id);
    assert.ok(schema);
    const parameters = schema.function.parameters;
    for (const key of ['surface', 'tab_id', 'owner', 'runtimeOwner', 'chatId', 'runId', 'agentId', 'lease']) {
      assert.equal(Object.hasOwn(parameters.properties, key), false, `${id} exposes ${key}`);
    }
    assert.ok(!parameters.required.includes('tab'), `${id} must not require a tab`);
    if (!['browser_tabs', 'browser_close', 'browser_batch'].includes(id)) {
      assert.equal(parameters.properties.tab.type, 'string', `${id} takes an optional tab`);
    }
  }
  const first = agentBrowserToolDefinition('browser_navigate');
  first.function.parameters.required.length = 0;
  assert.deepEqual(agentBrowserToolDefinition('browser_navigate').function.parameters.required, ['url']);
});
