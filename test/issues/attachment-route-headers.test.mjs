/**
 * Attachments are served from the app's own origin, which holds the session
 * token, and their bytes can come from a GitHub import, an agent or an MCP
 * client. Opened as a document, none of them may run script there.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createIssueAttachmentsMiddleware } from '../../server/issues/attachments-routes.js';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("//x/"+location.search)</script></svg>';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

test('attachment responses are sandboxed, unsniffable, and only raster images render inline', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-issue-headers-'));
  const previous = process.env.MINNOW_HOME;
  process.env.MINNOW_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.MINNOW_HOME;
    else process.env.MINNOW_HOME = previous;
    await fs.rm(home, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  });
  const server = http.createServer(createIssueAttachmentsMiddleware());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/issues/attachments';

  async function upload(name, bytes) {
    const r = await fetch(url, { method: 'POST', body: JSON.stringify({
      issueId: 'MIN-1', name, data: Buffer.from(bytes).toString('base64'),
    }) });
    assert.equal(r.status, 200);
    return (await r.json()).attachment.key;
  }

  async function get(key) {
    const r = await fetch(url + '?key=' + encodeURIComponent(key), {
      headers: { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' },
    });
    await r.arrayBuffer();
    assert.equal(r.status, 200);
    return r.headers;
  }

  const csp = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";

  const svg = await get(await upload('evil.svg', SVG));
  assert.equal(svg.get('content-type'), 'image/svg+xml');
  assert.equal(svg.get('x-content-type-options'), 'nosniff');
  assert.equal(svg.get('content-security-policy'), csp);
  assert.equal(svg.get('content-disposition'), "attachment; filename*=UTF-8''evil.svg");

  for (const name of ['notes.txt', 'data.json', 'doc.pdf', 'blob.bin']) {
    const headers = await get(await upload(name, 'x'));
    assert.equal(headers.get('x-content-type-options'), 'nosniff', name);
    assert.equal(headers.get('content-security-policy'), csp, name);
    assert.match(headers.get('content-disposition') ?? '', /^attachment;/, name);
  }

  const png = await get(await upload('shot.png', PNG));
  assert.equal(png.get('content-type'), 'image/png');
  assert.equal(png.get('x-content-type-options'), 'nosniff');
  assert.equal(png.get('content-security-policy'), csp);
  assert.equal(png.get('content-disposition'), null);

  const missing = await fetch(url + '?key=' + encodeURIComponent('MIN-1/nope.svg'));
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(missing.headers.get('content-security-policy'), csp);
});
