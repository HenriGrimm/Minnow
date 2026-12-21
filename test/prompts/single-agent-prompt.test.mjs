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

  test('PR description guidance is shared in git workspaces, without a skill', () => {
    for (const context of [
      baseComposeContext({ skillBody: null, hasGitRepo: true }),
      baseComposeContext({ modeId: 'orchestrate', skillBody: null, hasGitRepo: true }),
      // Composers that cannot tell (renderer previews) keep it.
      baseComposeContext({ skillBody: null }),
    ]) {
      const prompt = composeSystemPrompt(context, { turnContext: [] });
      assert.match(prompt, /## Pull request descriptions/);
      assert.match(prompt, /\*\*What changed\*\*.*plain-language.*description.*\*\*Technical notes\*\*/);
      assert.match(prompt, /\*\*How to test\*\*.*numbered steps.*expected results.*unverified/);
      assert.match(prompt, /\*\*Before and after\*\*.*embed labeled screenshots.*base and PR branches.*images reviewers can access/);
      assert.match(prompt, /Include both QA sections when both apply/);
      assert.match(prompt, /ask before opening the PR without them/);
    }
    assert.doesNotMatch(composeSystemPrompt(baseComposeContext({ hasGitRepo: false })), /Pull request descriptions/);
  });

  test('Windows shell rules only on Windows; the platform reads as an OS name', () => {
    const shell = ['read_file', 'execute_command'];
    const mac = composeSystemPrompt(baseComposeContext({ platform: 'darwin', enabledToolIds: shell }));
    assert.match(mac, /Platform: macOS/);
    assert.doesNotMatch(mac, /cmd\.exe/);
    const win = composeSystemPrompt(baseComposeContext({ platform: 'win32', enabledToolIds: shell }));
    assert.match(win, /Platform: Windows/);
    assert.match(win, /\*\*Windows:\*\* `execute_command` uses cmd\.exe/);
    assert.doesNotMatch(composeSystemPrompt(baseComposeContext({ platform: 'win32', enabledToolIds: ['read_file'] })), /cmd\.exe/);
    assert.match(composeSystemPrompt(baseComposeContext({ platform: 'linux' })), /Platform: Linux/);
  });

  test('issue link format only when the Issues tools are available', () => {
    assert.match(composeSystemPrompt(baseComposeContext({ enabledToolIds: ['read_file', 'issue_add'] })), /\[MIN-42\]\(#\/app\/issues\/MIN-42\)/);
    assert.doesNotMatch(composeSystemPrompt(baseComposeContext({ enabledToolIds: ['read_file'] })), /MIN-42/);
  });

  test('verification means running the work, and edits keep every line they mean to', () => {
    const prompt = composeSystemPrompt(baseComposeContext({ enabledToolIds: ['read_file', 'execute_command'] }));
    assert.match(prompt, /Verify by running, not by reading/);
    assert.match(prompt, /look at every screen you changed/);
    assert.match(prompt, /a line you leave out is deleted/);
    assert.match(prompt, /never edit files through shell scripts/);
  });

  test('no mode-handoff, browser-allowlist or duplicated verification fragments', () => {
    const prompt = composeSystemPrompt(baseComposeContext({
      enabledToolIds: ['read_file', 'execute_command', 'browser_navigate', 'ask_question', 'spawn_sub_agent'],
    }));
    assert.doesNotMatch(prompt, /propose_mode_switch|set_chat_mode|request_browser_origin_access|allowlist/i);
  });

  test('base + tool usage stays lean', () => {
    // Measure the prompt text, not the checkout's line endings: a Windows
    // checkout (core.autocrlf) reads the prompt markdown with CRLF.
    const compose = overrides => composeSystemPrompt(baseComposeContext({ flaticonIconGuidanceEnabled: false, platform: 'darwin', ...overrides })).replace(/\r\n/g, '\n');
    const greenfield = compose({ hasGitRepo: false });
    assert.ok(greenfield.length < 6600, `greenfield prompt is ${greenfield.length} chars`);
    // A git workspace adds about 1.4k for PR QA.
    const repo = compose({ hasGitRepo: true });
    assert.ok(repo.length < 7950, `repo prompt is ${repo.length} chars`);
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
    assert.match(withTool, /Choose one workflow for the main task/);
    assert.match(withTool, /Load another only for a distinct problem/);
    assert.doesNotMatch(composeSystemPrompt(baseComposeContext({ skillIndexBlock })), /## Skills/);
    assert.doesNotMatch(composeSystemPrompt(baseComposeContext({ enabledToolIds: ['load_skill'] })), /## Skills/);
  });

  test('UI check names the browser tools only when they are enabled', () => {
    const browser = ['browser_navigate', 'browser_screenshot', 'browser_snapshot'];
    assert.match(composeSystemPrompt(baseComposeContext({ enabledToolIds: ['read_file', ...browser] })), /Check UI you change\*\* in your own private browser.*browser_screenshot/);
    assert.doesNotMatch(composeSystemPrompt(baseComposeContext({ enabledToolIds: ['read_file', 'browser_screenshot'] })), /Check UI you change/);
  });

  test('exact-string edits are the default; apply_patch only when a model is patch-trained', () => {
    const defaulted = composeSystemPrompt(baseComposeContext());
    assert.match(defaulted, /\*\*Edit\.\*\* Use `replace_text_in_file` for each change.*`expected_count: 1`/);
    assert.equal(composeSystemPrompt(baseComposeContext({ preferStringEdits: true })), defaulted);
    const patch = composeSystemPrompt(baseComposeContext({ preferStringEdits: false }));
    assert.match(patch, /\*\*Edit\.\*\* Default to one `apply_patch` call per coherent change/);
    for (const prompt of [defaulted, patch]) assert.doesNotMatch(prompt, /\{\{edit_guidance\}\}|edit_file/);
  });
});
