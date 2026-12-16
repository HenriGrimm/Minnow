/**
 * The agent's own browser and the user's browser are separate tool families:
 * the agent's runs on the server for every chat and sub-agent, the user's runs
 * on the desktop host and is never offered where nobody watches. Using the
 * agent's own browser is routine; touching the user's own tabs needs them.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { BUILT_IN_TOOLS } from '../../server/tools/builtin-catalog.js';
import { AGENT_BROWSER_TOOL_IDS } from '../../server/tools/agent-browser-tool-defs.js';
import { CORE_TOOL_NAMES } from '../../server/runner/lazy-tools.js';
import { isServerToolAvailable } from '../../server/runtime/tools-middleware.js';
import { classifyToolCall, decidePermission } from '../../src/lib/permissions.mjs';

const byId = new Map(BUILT_IN_TOOLS.map((tool) => [tool.id, tool]));
const decide = (level, name, args = {}) => decidePermission(level, classifyToolCall(name, args, { workspaceRoots: ['/w'] })).decision;

test('the old lease, surface and viewer tools are gone', () => {
  for (const name of ['browser_reserve_tab', 'browser_release_tab', 'browser_list', 'browser_new_tab', 'browser_switch_tab', 'browser_close_tab']) {
    assert.equal(byId.has(name), false, name);
  }
  for (const tool of BUILT_IN_TOOLS) {
    assert.equal(Object.hasOwn(tool.definition.function.parameters.properties ?? {}, 'surface'), false, `${tool.id} has surface`);
  }
  assert.equal(CORE_TOOL_NAMES.includes('browser_reserve_tab'), false);
});

test('agent browser tools are server tools; user browser tools need the desktop preview', () => {
  for (const id of AGENT_BROWSER_TOOL_IDS) {
    assert.equal(byId.get(id)?.serverRequired, true, id);
    assert.equal(isServerToolAvailable(id), true, id);
  }
  for (const id of ['user_browser_open', 'user_browser_read', 'user_browser_act']) {
    const tool = byId.get(id);
    assert.ok(tool, id);
    assert.equal(tool.serverRequired, false);
    assert.equal(tool.previewRequired, true);
    assert.equal(isServerToolAvailable(id), false, `${id} must route to the desktop host`);
  }
});

test('using its own browser is routine; acting in the user\'s own tabs needs the user', () => {
  // The agent's private browser.
  assert.equal(decide('auto', 'browser_tabs', {}), 'allow');
  assert.equal(decide('manual', 'browser_tabs', { action: 'close', tab: 't2' }), 'allow');
  assert.equal(decide('auto', 'browser_navigate', { url: 'https://example.com/' }), 'allow');
  assert.equal(decide('auto', 'browser_press', { key: 'Enter' }), 'allow');
  assert.equal(decide('auto', 'browser_tabs', { action: 'new', url: 'https://example.com/' }), 'allow');
  assert.equal(decide('manual', 'browser_navigate', { url: 'https://example.com/' }), 'ask');

  // Showing the user a page, and using the tabs it opened for them.
  assert.equal(decide('auto', 'user_browser_open', { url: 'http://localhost:5173/' }), 'allow');
  assert.equal(decide('manual', 'user_browser_open', { url: 'http://localhost:5173/' }), 'ask');
  assert.equal(decide('auto', 'user_browser_read', { tab: 'agent-123', mode: 'screenshot' }), 'allow');
  assert.equal(decide('auto', 'user_browser_act', { tab: 'agent-123', action: 'click', uid: 4 }), 'allow');
  assert.equal(decide('auto', 'user_browser_read', { mode: 'tabs' }), 'allow');

  // The user's own tabs, or whatever they are looking at.
  assert.equal(decide('auto', 'user_browser_read', {}), 'ask');
  assert.equal(decide('auto', 'user_browser_read', { tab: 'b7f1c2', mode: 'text' }), 'ask');
  assert.equal(decide('auto', 'user_browser_act', { action: 'click', uid: 4 }), 'ask');
  assert.equal(decide('full', 'user_browser_act', { action: 'eval', expression: '1' }), 'allow');
});
