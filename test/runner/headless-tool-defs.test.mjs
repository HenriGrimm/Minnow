import assert from 'node:assert/strict';
import { test } from 'node:test';
import { headlessToolDefinitions } from '../../server/tools/headless-tool-defs.js';
import { getToolById } from '../../server/tools/builtin-catalog.js';
import { agentBrowserToolDefinition } from '../../server/tools/agent-browser-tool-defs.js';
import { DEFAULT_HEADLESS_TOOL_IDS } from '../../server/runner/tool-set.js';
import { CORE_TOOL_NAMES, createLazyToolSession } from '../../server/runner/lazy-tools.js';

test('the default headless catalog advertises full schemas for every permitted tool', () => {
  const tools = headlessToolDefinitions(DEFAULT_HEADLESS_TOOL_IDS);
  assert.deepEqual(tools.map(tool => tool.function.name), DEFAULT_HEADLESS_TOOL_IDS);
  for (const { function: fn } of tools) {
    assert.ok(fn.parameters.properties, `${fn.name} has no parameter definitions`);
    assert.notEqual(fn.description, fn.name);
    for (const required of fn.parameters.required ?? []) {
      assert.ok(fn.parameters.properties[required], `${fn.name}.${required} is missing`);
    }
  }
  const byName = new Map(tools.map(tool => [tool.function.name, tool]));
  for (const [name, required] of [['read_file', 'path'], ['grep', 'pattern'], ['execute_command', 'command']]) {
    assert.ok(byName.get(name).function.parameters.required.includes(required));
  }
  assert.deepEqual(byName.get('browser_navigate'), agentBrowserToolDefinition('browser_navigate'));
});

test('the retired plan checker is not exposed or discoverable', () => {
  assert.ok(!getToolById('check_plan'));
  assert.ok(!DEFAULT_HEADLESS_TOOL_IDS.includes('check_plan'));
  assert.ok(!CORE_TOOL_NAMES.includes('check_plan'));
  const session = createLazyToolSession(headlessToolDefinitions(DEFAULT_HEADLESS_TOOL_IDS));
  assert.deepEqual(JSON.parse(session.search({ query: 'select:check_plan' })).loaded, []);
});

test('lazy discovery retains required arguments and canonical descriptions', () => {
  const session = createLazyToolSession(headlessToolDefinitions(DEFAULT_HEADLESS_TOOL_IDS));
  assert.equal(session.isLoaded('search_in_file'), false);
  session.search({ query: 'select:search_in_file' });
  const tool = session.tools.find(tool => tool.function.name === 'search_in_file');
  assert.deepEqual(tool, getToolById('search_in_file').definition);
  assert.ok(tool.function.parameters.required.length > 0);
});

test('issue creation advertises status and discovers the real correction schema', () => {
  const session = createLazyToolSession(headlessToolDefinitions(['issue_add', 'issue_update']));
  const discovered = JSON.parse(session.search({ query: 'select:issue_add' }));
  assert.deepEqual(discovered.loaded, ['issue_add', 'issue_update']);
  const [add, update] = discovered.tools;
  assert.equal(add.parameters.properties.status.type, 'string');
  assert.match(add.description, /not a test or placeholder/);
  assert.match(add.parameters.properties.issue_id.description, /not an upsert/);
  assert.equal(update.parameters.properties.priority.type, 'string');
  assert.equal(update.parameters.properties.status.type, 'string');
});

test('server search schemas require query without advertising unused API key overrides', () => {
  for (const tool of headlessToolDefinitions(['web_search_ddg', 'web_search_tavily', 'web_search_searxng'])) {
    assert.deepEqual(tool.function.parameters.required, ['query']);
    assert.ok(tool.function.parameters.properties.deep_read);
    assert.equal(tool.function.parameters.properties.api_key, undefined);
  }
});

test('missing schemas fail explicitly and callers cannot mutate the shared catalog', () => {
  assert.throws(() => headlessToolDefinitions(['unknown_tool']), /Missing tool schema/);
  const [tool] = headlessToolDefinitions(['read_file']);
  tool.function.parameters.required.length = 0;
  assert.deepEqual(headlessToolDefinitions(['read_file'])[0].function.parameters.required, ['path']);
});
