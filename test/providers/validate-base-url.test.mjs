/**
 * Provider baseUrl validation preserves gateway path prefixes.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { validateBaseUrl } from '../../server/providers/validate.js';
import {
  hasDoubledV1Segment,
  requestPathsStartWithV1,
  stripRedundantV1BaseUrl,
} from '../../src/lib/normalize-provider-base-url.mjs';

describe('validateBaseUrl', () => {
  test('keeps origin-only URLs unchanged', () => {
    assert.equal(validateBaseUrl('https://opencode.ai'), 'https://opencode.ai');
    assert.equal(validateBaseUrl('https://opencode.ai/'), 'https://opencode.ai');
    assert.equal(validateBaseUrl('http://localhost:1234'), 'http://localhost:1234');
  });

  test('preserves OpenCode Zen path prefix on baseUrl', () => {
    assert.equal(validateBaseUrl('https://opencode.ai/zen'), 'https://opencode.ai/zen');
    assert.equal(validateBaseUrl('https://opencode.ai/zen/go'), 'https://opencode.ai/zen/go');
    assert.equal(
      validateBaseUrl('https://opencode.ai/zen/v1'),
      'https://opencode.ai/zen/v1',
    );
  });

  test('preserves OpenRouter /api prefix on baseUrl', () => {
    assert.equal(
      validateBaseUrl('https://openrouter.ai/api'),
      'https://openrouter.ai/api',
    );
  });

  test('rejects invalid URLs', () => {
    assert.throws(() => validateBaseUrl(''), /baseUrl is required/);
    assert.throws(() => validateBaseUrl('not-a-url'), /Invalid baseUrl/);
    assert.throws(() => validateBaseUrl('ftp://example.com'), /http or https/);
  });

  test('drops a trailing /v1 when the request paths add /v1 themselves', () => {
    const openAi = ['/v1/models', '/v1/chat/completions'];
    assert.equal(validateBaseUrl('http://localhost:1234/v1', openAi), 'http://localhost:1234');
    assert.equal(validateBaseUrl('http://localhost:1234/v1/', openAi), 'http://localhost:1234');
    assert.equal(validateBaseUrl(' http://localhost:11434/v1// ', openAi), 'http://localhost:11434');
    assert.equal(validateBaseUrl('https://api.groq.com/openai/v1', openAi), 'https://api.groq.com/openai');
    assert.equal(validateBaseUrl('https://opencode.ai/zen/v1', openAi), 'https://opencode.ai/zen');
    // Anthropic paths start with /v1 too.
    assert.equal(validateBaseUrl('https://api.anthropic.com/v1', ['/v1/models', '/v1/messages']), 'https://api.anthropic.com');
    // Without /v1 there is nothing to drop.
    assert.equal(validateBaseUrl('https://openrouter.ai/api', openAi), 'https://openrouter.ai/api');
    assert.equal(validateBaseUrl('http://localhost:1234', openAi), 'http://localhost:1234');
  });
});

describe('stripRedundantV1BaseUrl', () => {
  test('keeps /v1 when the paths do not start with /v1', () => {
    // LM Studio native API.
    assert.equal(
      stripRedundantV1BaseUrl('http://localhost:1234/v1', ['/api/v0/models', '/api/v0/chat/completions']),
      'http://localhost:1234/v1',
    );
    // Custom paths written for a /v1 base (e.g. a gateway documented that way).
    assert.equal(
      stripRedundantV1BaseUrl('https://gateway.example/v1', ['/models', '/chat/completions']),
      'https://gateway.example/v1',
    );
    // Mixed paths: dropping /v1 would break the one without it.
    assert.equal(
      stripRedundantV1BaseUrl('https://gateway.example/v1', ['/v1/models', '/chat/completions']),
      'https://gateway.example/v1',
    );
    // No paths known: never strip on a guess.
    assert.equal(stripRedundantV1BaseUrl('https://gateway.example/v1', []), 'https://gateway.example/v1');
    assert.equal(stripRedundantV1BaseUrl('https://gateway.example/v1', ['', null, undefined]), 'https://gateway.example/v1');
  });

  test('leaves other bases alone, including Google-style /v1beta prefixes and a host named v1', () => {
    const openAi = ['/v1/models', '/v1/chat/completions'];
    assert.equal(
      stripRedundantV1BaseUrl('https://generativelanguage.googleapis.com/v1beta/openai', openAi),
      'https://generativelanguage.googleapis.com/v1beta/openai',
    );
    assert.equal(stripRedundantV1BaseUrl('https://host.example/apiv1', openAi), 'https://host.example/apiv1');
    assert.equal(stripRedundantV1BaseUrl('http://v1', openAi), 'http://v1');
    assert.equal(stripRedundantV1BaseUrl('', openAi), '');
    assert.equal(stripRedundantV1BaseUrl('not a url/v1', openAi), 'not a url/v1');
  });

  test('requestPathsStartWithV1 needs every set path to start with /v1/', () => {
    assert.equal(requestPathsStartWithV1(['/v1/models', '/v1/chat/completions', undefined]), true);
    assert.equal(requestPathsStartWithV1(['/v1/models', '/api/v0/chat/completions']), false);
    assert.equal(requestPathsStartWithV1(['/v1beta/models']), false);
    assert.equal(requestPathsStartWithV1([]), false);
  });

  test('hasDoubledV1Segment spots /v1/v1 request URLs only', () => {
    assert.equal(hasDoubledV1Segment('http://localhost:1234/v1/v1/models'), true);
    assert.equal(hasDoubledV1Segment('http://localhost:1234/v1/v1'), true);
    assert.equal(hasDoubledV1Segment('http://localhost:1234/v1/models'), false);
    assert.equal(hasDoubledV1Segment('http://localhost:1234/v1/v1beta/models'), false);
  });
});
