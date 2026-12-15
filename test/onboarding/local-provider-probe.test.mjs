/**
 * Setup looks for LM Studio, Ollama and llama.cpp through the tool server. A
 * probe from the page logged a refused connection in devtools for each server
 * that was not running, and LM Studio only answers a page with CORS on.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { probeLocalProviders } from '../../src/onboarding/provider-probe.ts';
import { probeLocalProviderTargets } from '../../server/providers/local-probe.js';

describe('local provider probe', () => {
  test('the page asks the tool server and never fetches a model server port itself', async () => {
    const requestedUrls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      requestedUrls.push(String(url));
      return Response.json({ results: [
        { id: 'lm-studio-local', reachable: false },
        { id: 'ollama-local', reachable: true },
        { id: 'llama-cpp-local', reachable: false },
      ] });
    };
    let results;
    try {
      results = await probeLocalProviders();
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.deepEqual(requestedUrls, ['/api/providers/local-probe']);
    assert.deepEqual(results.map(r => [r.id, r.reachable]), [
      ['lm-studio-local', false], ['ollama-local', true], ['llama-cpp-local', false],
    ]);
    assert.equal(results.find(r => r.id === 'ollama-local').baseUrl, 'http://localhost:11434');
  });

  test('a tool server that cannot answer reports nothing detected', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('offline'); };
    try {
      const results = await probeLocalProviders();
      assert.equal(results.length, 3);
      assert.equal(results.some(r => r.reachable), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('the server probes each default models path without a doubled /v1', async () => {
    const requestedUrls = [];
    const results = await probeLocalProviderTargets(async (url) => {
      requestedUrls.push(String(url));
      if (String(url).includes(':1234')) throw new Error('ECONNREFUSED');
      return new Response('{}', { status: String(url).includes(':8085') ? 503 : 200 });
    });
    assert.deepEqual([...requestedUrls].sort(), [
      'http://127.0.0.1:8085/v1/models',
      'http://localhost:11434/v1/models',
      'http://localhost:1234/api/v0/models',
    ]);
    assert.deepEqual(results, [
      { id: 'lm-studio-local', reachable: false },
      { id: 'ollama-local', reachable: true },
      { id: 'llama-cpp-local', reachable: false },
    ]);
  });
});
