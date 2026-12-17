import assert from 'node:assert/strict';
import { test } from 'node:test';
import { smallestCatalogModel } from '../../src/models/utility-default.ts';
import { encodeModelSelectKey } from '../../src/lib/model-select-key.ts';
import { utilityModelOverride } from '../../src/config/utility-model-meta.ts';

const catalog = (providerId: string, rows: Array<[string, Record<string, unknown>?]>) =>
  rows.map(([id, extra]) => [encodeModelSelectKey(providerId, id), { type: 'llm', ...extra }] as [string, { alias_of?: string; type?: string }]);

test('chores pick the smallest model a paid provider lists', () => {
  assert.equal(smallestCatalogModel('anthropic', catalog('anthropic', [['claude-opus-5-5'], ['claude-sonnet-5-5'], ['claude-haiku-5-5']])), 'claude-haiku-5-5');
  assert.equal(smallestCatalogModel('openai', catalog('openai', [['gpt-6'], ['gpt-6-mini'], ['gpt-6-nano']])), 'gpt-6-nano');
  assert.equal(smallestCatalogModel('claude-code-cli', catalog('claude-code-cli', [['opus'], ['haiku'], ['claude-haiku-5-5', { alias_of: 'haiku' }]])), 'haiku');
  assert.equal(smallestCatalogModel('gw', catalog('gw', [['big-model']])), null, 'no known small tier keeps the chat model');
  assert.equal(smallestCatalogModel('other', catalog('anthropic', [['claude-haiku-5-5']])), null);
});

test('an explicit Utility model always wins', () => {
  assert.deepEqual(utilityModelOverride({ providerId: 'p', modelId: 'm' }, { providerId: 'anthropic' }), { providerId: 'p', modelId: 'm' });
  assert.equal(utilityModelOverride({ providerId: '', modelId: '' }), null);
});
