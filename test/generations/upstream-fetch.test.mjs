/**
 * upstream-fetch: undici must not enforce the default 300s body timeout on LLM streams.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { describe, test } from 'node:test';
import { getUpstreamAgentForTests, llamaServerFetch } from '../../server/generations/upstream-fetch.js';

describe('upstream-fetch undici agent', () => {
  test('disables undici body and headers timeouts (Minnow idle/max timers own the stream)', () => {
    const agent = getUpstreamAgentForTests();
    const optionsSymbol = Object.getOwnPropertySymbols(agent).find(
      (symbol) => symbol.description === 'options',
    );
    assert.ok(optionsSymbol);
    const options = agent[optionsSymbol];
    assert.equal(options.bodyTimeout, 0);
    assert.equal(options.headersTimeout, 0);
  });
});

test('managed llama.cpp requests use the server HTTP transport and retain streaming responses', async (t) => {
  const server = createServer((req, res) => {
    if (req.headers.origin || req.headers['sec-fetch-mode'] || req.headers['sec-fetch-site']) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: answer\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const response = await llamaServerFetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(await response.text(), 'data: answer\n\ndata: [DONE]\n\n');
  await assert.rejects(llamaServerFetch('http://model.example/v1/models'), /on loopback/);
});
