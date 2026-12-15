import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isUpstreamCatalogUnreachable, testProviderConnection } from '../../server/providers/proxy.js';

describe('isUpstreamCatalogUnreachable', () => {
  it('treats fetch failed and connection refused as unreachable', () => {
    assert.equal(isUpstreamCatalogUnreachable(new TypeError('fetch failed')), true);
    const refused = new Error('connect');
    refused.cause = { code: 'ECONNREFUSED' };
    assert.equal(isUpstreamCatalogUnreachable(refused), true);
  });

  it('does not treat a live upstream HTTP error as unreachable', () => {
    assert.equal(
      isUpstreamCatalogUnreachable(new Error('Upstream models HTTP 500: boom')),
      false,
    );
  });
});

describe('unsaved provider connection test', () => {
  it('uses the draft protocol, catalog path and authorization without looking up a saved provider', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ id: 'fixture-model' }] }));
    const draft = { baseUrl: 'http://127.0.0.1:18784', apiKind: 'openai-v1', apiKey: 'fixture' };
    assert.deepEqual(await testProviderConnection(draft), { modelCount: 1 });
    const [url, request] = fetch.mock.calls[0].arguments;
    assert.equal(url, 'http://127.0.0.1:18784/v1/models');
    assert.equal(new Headers(request.headers).get('Authorization'), 'Bearer fixture');
  });

  it('points users to the API style and catalog path when the catalog is missing', async t => {
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
    await assert.rejects(
      testProviderConnection({ baseUrl: 'http://127.0.0.1:18784', apiKind: 'openai-v1' }),
      /Check the API style and models path/,
    );
  });

  it('drops a /v1 base suffix the catalog path adds again, as saving does', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ id: 'fixture-model' }] }));
    assert.deepEqual(await testProviderConnection({ baseUrl: 'http://127.0.0.1:18784/v1/', apiKind: 'openai-v1' }), { modelCount: 1 });
    assert.equal(fetch.mock.calls[0].arguments[0], 'http://127.0.0.1:18784/v1/models');
    // LM Studio's native API does not start with /v1, so its base is left as typed.
    await testProviderConnection({ baseUrl: 'http://127.0.0.1:18784/v1', apiKind: 'lm-studio-v0' });
    assert.equal(fetch.mock.calls[1].arguments[0], 'http://127.0.0.1:18784/v1/api/v0/models');
  });

  it('names the /v1 base URL when a 404 came from a doubled /v1 path', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
    // A custom chat path keeps the /v1 base, so the catalog URL doubles it.
    await assert.rejects(
      testProviderConnection({
        baseUrl: 'https://gateway.example/v1',
        apiKind: 'openai-v1',
        modelsPath: '/v1/models',
        chatCompletionsPath: '/chat/completions',
      }),
      /\/v1\/v1\/models\. The base URL probably ends in \/v1\. Remove it: Minnow adds \/v1 itself\./,
    );
    assert.equal(fetch.mock.calls[0].arguments[0], 'https://gateway.example/v1/v1/models');
  });
});
