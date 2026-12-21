/**
 * OpenCode Go Responses routing (MIN-855).
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  isOpenCodeGoBaseUrl,
  modelLooksOpenAiResponses,
  shouldUseOpenAiResponses,
} from '../../src/lib/openai-responses-route.mjs';
import { resolveGenerationApi, resolveModelApi } from '../../src/lib/resolve-model-api.mjs';
import { resolveCompatibleCompletionUrl } from '../../server/generations/openai-responses/url.js';
import { prepareResponsesRequest } from '../../server/generations/openai-responses/pump.js';
import { sanitizeCompletionBodyForProvider } from '../../server/providers/sanitize-completion-body.js';
import { pruneSupersededToolImages, TOOL_IMAGE_SUPERSEDED_TEXT, toolImageFollowUpFromAttachments } from '../../server/runner/tool-image-follow-up.js';

describe('isOpenCodeGoBaseUrl', () => {
  test('matches Go origins and rejects Zen', () => {
    assert.equal(isOpenCodeGoBaseUrl('https://opencode.ai/zen/go'), true);
    assert.equal(isOpenCodeGoBaseUrl('https://opencode.ai/zen/go/v1'), true);
    assert.equal(isOpenCodeGoBaseUrl('https://opencode.ai/zen/go/'), true);
    assert.equal(isOpenCodeGoBaseUrl('https://opencode.ai/zen'), false);
    assert.equal(isOpenCodeGoBaseUrl('https://opencode.ai/zen/v1'), false);
    assert.equal(isOpenCodeGoBaseUrl('https://api.openai.com'), false);
  });
});

describe('modelLooksOpenAiResponses', () => {
  test('matches Muse Spark 1.2/1.3 contributor variants', () => {
    assert.equal(modelLooksOpenAiResponses('muse-spark-1.3-contributor'), true);
    assert.equal(modelLooksOpenAiResponses('muse-spark-1.2-contributor'), true);
    assert.equal(modelLooksOpenAiResponses('muse-spark-1.3-contributor-free'), true);
    assert.equal(modelLooksOpenAiResponses('opencode-go/muse-spark-1.3-contributor'), true);
    assert.equal(modelLooksOpenAiResponses('muse-spark-1-3-contributor'), true);
  });

  test('matches GPT 5.6 Luna and Grok 4.6', () => {
    assert.equal(modelLooksOpenAiResponses('gpt-5.6-luna'), true);
    assert.equal(modelLooksOpenAiResponses('gpt-6-luna'), true);
    assert.equal(modelLooksOpenAiResponses('grok-4.6'), true);
  });

  test('rejects chat/completions Go models', () => {
    assert.equal(modelLooksOpenAiResponses('kimi-k3'), false);
    assert.equal(modelLooksOpenAiResponses('glm-5.3'), false);
    assert.equal(modelLooksOpenAiResponses('gpt-4o'), false);
  });
});

describe('shouldUseOpenAiResponses', () => {
  test('requires both Go URL and a Responses model id', () => {
    assert.equal(
      shouldUseOpenAiResponses('https://opencode.ai/zen/go', 'muse-spark-1.3-contributor'),
      true,
    );
    assert.equal(
      shouldUseOpenAiResponses('https://opencode.ai/zen', 'muse-spark-1.3-contributor'),
      false,
    );
    assert.equal(shouldUseOpenAiResponses('https://opencode.ai/zen/go', 'kimi-k3'), false);
  });
});

describe('resolveGenerationApi', () => {
  const go = {
    apiKind: 'openai-v1',
    autoApi: true,
    baseUrl: 'https://opencode.ai/zen/go',
  };
  const zen = {
    apiKind: 'openai-v1',
    autoApi: true,
    baseUrl: 'https://opencode.ai/zen',
  };

  test('catalog resolveModelApi stays openai-v1 for Muse Spark', () => {
    assert.equal(resolveModelApi(go, 'muse-spark-1.3-contributor', null), 'openai-v1');
  });

  test('pump resolveGenerationApi routes Go Muse Spark to openai-responses', () => {
    assert.equal(
      resolveGenerationApi(go, 'muse-spark-1.3-contributor', null),
      'openai-responses',
    );
    assert.equal(resolveGenerationApi(go, 'gpt-5.6-luna', null), 'openai-responses');
    assert.equal(resolveGenerationApi(go, 'gpt-6-luna', null), 'openai-responses');
    assert.equal(resolveGenerationApi(go, 'grok-4.6', null), 'openai-responses');
  });

  test('does not reroute Zen Muse-like ids', () => {
    assert.equal(
      resolveGenerationApi(zen, 'muse-spark-1.3-contributor', null),
      'openai-v1',
    );
  });

  test('leaves chat/completions Go models on openai-v1', () => {
    assert.equal(resolveGenerationApi(go, 'kimi-k3', null), 'openai-v1');
  });
});

describe('resolveCompatibleCompletionUrl', () => {
  test('uses /v1/responses for Go Muse Spark', () => {
    assert.equal(
      resolveCompatibleCompletionUrl(
        'https://opencode.ai/zen/go',
        '/v1/chat/completions',
        'muse-spark-1.2-contributor',
      ),
      'https://opencode.ai/zen/go/v1/responses',
    );
  });

  test('keeps chat/completions for Go Kimi', () => {
    assert.equal(
      resolveCompatibleCompletionUrl(
        'https://opencode.ai/zen/go',
        '/v1/chat/completions',
        'kimi-k3',
      ),
      'https://opencode.ai/zen/go/v1/chat/completions',
    );
  });
});

test('OpenCode Go keeps the screenshot window and omits native continuation metadata on both API routes', () => {
  const provider = { id: 'opencode-go', apiKind: 'openai-v1', autoApi: true, baseUrl: 'https://opencode.ai/zen/go' };
  const images = ['desktop', 'mobile', 'check'].map(view => `data:image/png;base64,${Buffer.from(view).toString('base64')}`);
  const history = [{ role: 'user', content: 'Inspect three views.' }, ...images.flatMap((dataUrl, i) => {
    const id = `shot-${i}`;
    return [
      { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'browser_screenshot', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: id, content: `Captured view ${i}.` },
      toolImageFollowUpFromAttachments([{ type: 'image', dataUrl }], id),
    ];
  })];
  const { messages, droppedImages } = pruneSupersededToolImages(history);
  assert.equal(droppedImages, 1);
  assert.ok(messages[3].toolImageSourceHash);

  for (const [model, expectedApi] of [['kimi-k3', 'openai-v1'], ['gpt-5.6-luna', 'openai-responses']]) {
    const api = resolveGenerationApi(provider, model, null);
    assert.equal(api, expectedApi);
    const body = { model, messages };
    const wire = api === 'openai-responses'
      ? prepareResponsesRequest(Buffer.from(JSON.stringify(body)), provider, model).responsesBody
      : sanitizeCompletionBodyForProvider(body, provider);
    const json = JSON.stringify(wire);
    assert.ok(json.includes(TOOL_IMAGE_SUPERSEDED_TEXT));
    assert.doesNotMatch(json, /toolImageFollowUp|toolImageCallId|toolImageSourceHash/);
    assert.ok(!json.includes(images[0]));
    assert.ok(images.slice(1).every(url => json.includes(url)));
    assert.ok(history.filter(row => row.role === 'tool').every(row => json.includes(row.content) && json.includes(row.tool_call_id)));
  }
});
