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

test('server browser schemas require explicit targets and never expose ownership arguments', () => {
  for (const id of AGENT_BROWSER_TOOL_IDS) {
    const schema = agentBrowserToolDefinition(id);
    assert.ok(schema);
    const parameters = schema.function.parameters;
    assert.deepEqual(parameters.properties.surface.enum, ['agent']);
    for (const key of ['owner', 'runtimeOwner', 'chatId', 'runId', 'agentId', 'lease']) {
      assert.equal(Object.hasOwn(parameters.properties, key), false);
    }
    if (!['browser_reserve_tab', 'browser_new_tab', 'browser_list'].includes(id)) {
      assert.ok(parameters.required.includes('tab_id'), `${id} lacks explicit target`);
    }
  }
  const first = agentBrowserToolDefinition('browser_navigate');
  first.function.parameters.required.length = 0;
  assert.deepEqual(agentBrowserToolDefinition('browser_navigate').function.parameters.required, ['tab_id', 'url']);
});
