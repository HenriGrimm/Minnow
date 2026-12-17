import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { loopbackTarget, portAnswers } from '../../server/preview/middleware.js';

test('only http(s) addresses on this computer can be probed', () => {
  assert.deepEqual(loopbackTarget('http://localhost:4317/app'), { host: 'localhost', port: 4317 });
  assert.deepEqual(loopbackTarget('https://127.0.0.1/'), { host: '127.0.0.1', port: 443 });
  assert.deepEqual(loopbackTarget('http://[::1]:8080'), { host: '::1', port: 8080 });
  for (const value of ['http://example.com:80', 'http://10.0.0.5:22', 'file:///etc/passwd', 'ftp://localhost:21', 'not a url', undefined]) {
    assert.equal(loopbackTarget(value), null, String(value));
  }
});

test('a listening port answers and a closed one does not', async (t) => {
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  assert.equal(await portAnswers('127.0.0.1', port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await portAnswers('127.0.0.1', port, 500), false);
});
