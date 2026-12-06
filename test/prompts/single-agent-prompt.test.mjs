/**
 * One agent everywhere: the base prompt carries the permission level and any
 * turn clamp, modes add no prompt part (except Orchestrate), work agents are
 * never auto-selected, and the local-model appendix follows its setting.
 */

import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import {
  composeSystemPrompt,
  isLocalModelGuidanceEnabled,
} from '../../src/chat/prompts/prompt-composer.ts';
import {
  registerPromptFilesFromRaw,
  resetPromptRegistry,
} from '../../src/chat/prompts/prompt-loader.ts';
import { baseComposeContext, loadAllBuiltinPrompts } from './test-helpers.mjs';

const LOCAL_HEADING = /## Working with tools/;

describe('single-agent prompt', () => {
  beforeEach(async () => {
    resetPromptRegistry();
    registerPromptFilesFromRaw(await loadAllBuiltinPrompts());
  });

  test('base prompt names the permission level', () => {
    assert.match(composeSystemPrompt(baseComposeContext()), /Permission level: Auto\./);
    assert.match(composeSystemPrompt(baseComposeContext({ permissionLevel: 'manual' })), /Permission level: Manual\./);
    assert.match(composeSystemPrompt(baseComposeContext({ permissionLevel: 'full' })), /Permission level: Full access\./);
  });

  test('a turn clamp adds its restriction line', () => {
    assert.match(composeSystemPrompt(baseComposeContext({ turnClamp: 'read-only' })), /read-only \(\/ask\)/);
    assert.match(composeSystemPrompt(baseComposeContext({ turnClamp: 'plans' })), /documentation\/plans\//);
    assert.doesNotMatch(composeSystemPrompt(baseComposeContext()), /\/ask\)|planning only/);
  });

  test('legacy modes compose the same prompt', () => {
    const build = composeSystemPrompt(baseComposeContext({ modeId: 'build' }));
    for (const modeId of ['plan', 'debug', 'general', 'orchestrate']) {
      assert.equal(composeSystemPrompt(baseComposeContext({ modeId })), build, modeId);
    }
  });

  test('PR description guidance is shared without a skill or tool-specific prompt', () => {
    for (const context of [
      baseComposeContext({ skillBody: null }),
      baseComposeContext({ modeId: 'orchestrate', skillBody: null, enabledToolIds: [] }),
    ]) {
      const prompt = composeSystemPrompt(context, { turnContext: [] });
      assert.match(prompt, /## Pull request descriptions/);
      assert.match(prompt, /\*\*What changed\*\*.*plain-language description.*\*\*Technical notes\*\*/);
      assert.match(prompt, /\*\*How to test\*\*.*numbered steps.*expected results.*unverified/);
      assert.match(prompt, /\*\*Before and after\*\*.*embed labeled screenshots.*base and PR branches.*images reviewers can access/);
      assert.match(prompt, /Include both QA sections when both apply/);
      assert.match(prompt, /ask before opening the PR without them/);
    }
  });

  test('no mode-handoff, browser-allowlist or duplicated verification fragments', () => {
    const prompt = composeSystemPrompt(baseComposeContext({
      enabledToolIds: ['read_file', 'execute_command', 'browser_navigate', 'ask_question', 'spawn_sub_agent'],
    }));
    assert.doesNotMatch(prompt, /propose_mode_switch|set_chat_mode|request_browser_origin_access|allowlist/i);
  });

  test('base + tool usage stays lean', () => {
    const prompt = composeSystemPrompt(baseComposeContext({ flaticonIconGuidanceEnabled: false }));
    // Keep the existing 6k budget for other instructions; allow 1.4k for PR QA.
    assert.ok(prompt.length < 7400, `prompt is ${prompt.length} chars`);
  });

  test('local-model appendix: auto follows the provider, on/off override it', () => {
    assert.equal(isLocalModelGuidanceEnabled(baseComposeContext({ providerIsLocal: true })), true);
    assert.equal(isLocalModelGuidanceEnabled(baseComposeContext({ providerIsLocal: false })), false);
    assert.equal(isLocalModelGuidanceEnabled(baseComposeContext({ localModelGuidance: 'on', providerIsLocal: false })), true);
    assert.equal(isLocalModelGuidanceEnabled(baseComposeContext({ localModelGuidance: 'off', providerIsLocal: true })), false);
    assert.match(composeSystemPrompt(baseComposeContext({ providerIsLocal: true })), LOCAL_HEADING);
    assert.doesNotMatch(composeSystemPrompt(baseComposeContext({ providerIsLocal: false })), LOCAL_HEADING);
    assert.doesNotMatch(
      composeSystemPrompt(baseComposeContext({ providerIsLocal: true, localModelGuidance: 'off' })),
      LOCAL_HEADING,
    );
  });

  test('skill index is listed only when load_skill is available', () => {
    const skillIndexBlock = '- impeccable: Design and refine interfaces';
    const withTool = composeSystemPrompt(baseComposeContext({ skillIndexBlock, enabledToolIds: ['read_file', 'load_skill'] }));
    assert.match(withTool, /## Skills\n.*call `load_skill` with its id.*\n- impeccable: Design and refine interfaces/);
    assert.doesNotMatch(composeSystemPrompt(baseComposeContext({ skillIndexBlock })), /## Skills/);
    assert.doesNotMatch(composeSystemPrompt(baseComposeContext({ enabledToolIds: ['load_skill'] })), /## Skills/);
  });

  test('UI check names the browser tools only when they are enabled', () => {
    const browser = ['browser_reserve_tab', 'browser_screenshot', 'browser_snapshot'];
    assert.match(composeSystemPrompt(baseComposeContext({ enabledToolIds: ['read_file', ...browser] })), /Check UI you change:.*browser_screenshot/);
    assert.doesNotMatch(composeSystemPrompt(baseComposeContext({ enabledToolIds: ['read_file', 'browser_screenshot'] })), /Check UI you change/);
  });

  test('Claude models default to exact-string edits; others to apply_patch', () => {
    const claude = composeSystemPrompt(baseComposeContext({ preferStringEdits: true }));
    assert.match(claude, /\*\*Edit\.\*\* Use `replace_text_in_file` for each change.*`expected_count: 1`/);
    const other = composeSystemPrompt(baseComposeContext());
    assert.match(other, /\*\*Edit\.\*\* Default to one `apply_patch` call per coherent change/);
    for (const prompt of [claude, other]) assert.doesNotMatch(prompt, /\{\{edit_guidance\}\}|edit_file/);
  });
});
