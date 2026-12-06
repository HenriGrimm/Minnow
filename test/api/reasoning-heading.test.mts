import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { reasoningHeading, scanReasoningHeading } from '../../src/api/reasoning-heading.ts';

describe('reasoningHeading', () => {
  test('reads OpenAI-style bold step titles and keeps the latest', () => {
    const text = '**Inspecting PR workflow**\n\nLooking at the CI file.\n\n**Seed data specifics**\n\nThe fixtures';
    assert.equal(reasoningHeading(text), 'Seed data specifics');
  });

  test('reads markdown headings from raw chain of thought', () => {
    assert.equal(reasoningHeading('Okay.\n\n## Step 2: Check the config ##\nThen'), 'Step 2: Check the config');
    assert.equal(reasoningHeading('__Plan__\nfirst'), 'Plan');
    assert.equal(reasoningHeading('**Plan:**\nfirst'), 'Plan');
    assert.equal(reasoningHeading('**Plan**:\nfirst'), 'Plan');
  });

  test('falls back to nothing when the reasoning has no titles', () => {
    for (const text of [
      '',
      'The user wants a fix. Let me look at the file first.',
      'I should **really** check this.\nMore text',
      '- **Check the config**\n1. **Run tests**\n',
      '**' + 'x'.repeat(120) + '**\nbody',
      '**123**\nbody',
      '****\nbody',
      '#nospace\nbody',
    ]) {
      assert.equal(reasoningHeading(text), undefined, JSON.stringify(text));
    }
  });

  test('ignores headings inside fenced code', () => {
    const text = '**Writing the script**\n\n```python\n# install deps\nimport os\n```\nmore';
    assert.equal(reasoningHeading(text), 'Writing the script');
    assert.equal(reasoningHeading('```\n# comment\n'), undefined);
  });

  test('never shows a line that is still streaming', () => {
    assert.equal(reasoningHeading('**Seed data spec'), undefined);
    assert.equal(reasoningHeading('**Note** that'), undefined);
    assert.equal(reasoningHeading('**Note**'), undefined);
    assert.equal(reasoningHeading('## Hea'), undefined);
    assert.equal(reasoningHeading('**Note**\n'), 'Note');
    assert.equal(reasoningHeading('**Old**\n\n**Ne'), 'Old');
  });

  test('strips inline markup and normalizes CRLF', () => {
    assert.equal(reasoningHeading('## Reading `server.js` and [docs](http://x)\r\nok'), 'Reading server.js and docs');
  });

  test('carries fence state across chunks', () => {
    const first = scanReasoningHeading('**Title**\n```sh\n# not a title', false);
    assert.equal(first.heading, 'Title');
    assert.equal(first.inFence, true);
    const second = scanReasoningHeading('# still code\n```\n## Real heading', first.inFence);
    assert.equal(second.heading, 'Real heading');
    assert.equal(second.inFence, false);
  });
});
