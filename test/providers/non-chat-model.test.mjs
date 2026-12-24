import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeModelsResponse } from '../../server/providers/paths.js';
import { testProviderConnection } from '../../server/providers/proxy.js';

const typeOf = (row) => normalizeModelsResponse('openai-v1', { data: [row] }).data[0].type;

test('untyped embedding, image and speech models are not chat models', () => {
  for (const [id, type] of [
    ['text-embedding-3-small', 'embedding'], ['mistral-embed', 'embedding'], ['nomic-embed-text:latest', 'embedding'],
    ['baai/bge-m3', 'embedding'], ['orbit-embed-3', 'embedding'], ['gpt-image-1', 'image'], ['dall-e-3', 'image'],
    ['orbit-image-1', 'image'], ['sora-2', 'video'], ['tts-1-hd', 'audio'], ['gpt-4o-mini-tts', 'audio'],
    ['whisper-large-v3', 'audio'], ['gpt-4o-transcribe', 'audio'], ['omni-moderation-latest', 'moderation'],
  ]) assert.equal(typeOf({ id }), type, id);
});

test('chat models keep their type, whatever their name resembles', () => {
  for (const id of ['gpt-4o', 'claude-opus-4-1', 'qwen3-vl-8b', 'deepseek-r1', 'imagine-7b', 'embedded-coder', 'image-lab/chatty-7b', 'gpt-4o-audio-preview']) {
    assert.equal(typeOf({ id }), 'llm', id);
  }
  assert.equal(typeOf({ id: 'gpt-image-chat', type: 'chat' }), 'llm');
  assert.equal(typeOf({ id: 'gemini-flash-image', architecture: { output_modalities: ['image', 'text'] } }), 'llm');
  assert.equal(typeOf({ id: 'painter', architecture: { output_modalities: ['image'] } }), 'image');
});

test('an OpenRouter key is checked, because its model list answers without one', async () => {
  const original = globalThis.fetch;
  let keyStatus = 401;
  globalThis.fetch = async (url) => String(url).endsWith('/api/v1/key')
    ? new Response('{}', { status: keyStatus })
    : Response.json({ data: [{ id: 'openai/gpt-4o' }] });
  const draft = { baseUrl: 'https://openrouter.ai/api', apiKind: 'openai-v1', apiKey: 'sk-or-wrong' };
  try {
    await assert.rejects(testProviderConnection(draft), /rejected the credentials/);
    keyStatus = 200;
    assert.deepEqual(await testProviderConnection(draft), { modelCount: 1 });
    keyStatus = 503;
    assert.deepEqual(await testProviderConnection(draft), { modelCount: 1 }, 'an outage says nothing about the key');
  } finally { globalThis.fetch = original; }
});
