import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, test } from 'node:test';

import { composeSystemPrompt } from '../../src/chat/prompts/prompt-composer.ts';
import {
  registerPromptFilesFromRaw,
  resetPromptRegistry,
} from '../../src/chat/prompts/prompt-loader.ts';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

async function loadPromptMap() {
  const promptsRoot = path.join(REPO_ROOT, 'src', 'chat', 'prompts');
  const files = [
    'base/default.full.md',
    'info/interface-icons.full.md',
  ];
  const out = {};
  for (const relativePath of files) {
    out[`./${relativePath}`] = await fs.readFile(
      path.join(promptsRoot, relativePath),
      'utf8',
    );
  }
  return out;
}

function compose(overrides = {}) {
  return composeSystemPrompt({
    cwd: '/test',
    modeId: null,
    expertId: null,
    workAgentId: null,
    skillBody: null,
    memoryBlock: null,
    codeMapBlock: null,
    contextDocumentsBlock: null,
    enabledToolIds: [],
    infoPresetId: null,
    ...overrides,
  });
}

describe('interface icon prompt guidance', () => {
  beforeEach(async () => {
    resetPromptRegistry();
    registerPromptFilesFromRaw(await loadPromptMap());
  });

  test('bans emoji icons by default without forcing Flaticon on projects that do not use it', () => {
    const prompt = compose();
    assert.match(prompt, /Never use emojis as icons/);
    assert.match(prompt, /`@flaticon\/flaticon-uicons` only when the project already depends on it; never add it/);
    assert.doesNotMatch(prompt, /Source interface icons from the `@flaticon\/flaticon-uicons` npm package/);
  });

  test('can be disabled through compose context', () => {
    const prompt = compose({ flaticonIconGuidanceEnabled: false });
    assert.doesNotMatch(prompt, /Never use emojis as icons/);
    assert.doesNotMatch(prompt, /@flaticon\/flaticon-uicons/);
  });

});
