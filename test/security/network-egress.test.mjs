/**
 * Server-side page fetches reach a non-public address only when the
 * permission gate approved that origin for the call: no approval means public
 * addresses only, redirects are checked again, and search deep-reads never
 * borrow an approval.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, before, describe, test } from 'node:test';

const previousHome = process.env.MINNOW_HOME;
const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-egress-'));
process.env.MINNOW_HOME = scratchHome;

const { fetchGuarded, runWithNetworkApproval, networkApprovalFor, networkTargetsForCall, EgressRefusedError } =
  await import('../../server/network/egress.js');
const { toolFetchWebContent } = await import('../../server/tools/fetch-web-content.js');
const { fetchResultExcerpts } = await import('../../server/tools/search-enrich.js');

/** @type {http.Server[]} */
const servers = [];
let origin = '';
let otherOrigin = '';

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

before(async () => {
  otherOrigin = await listen((_req, res) => res.end('other server'));
  origin = await listen((req, res) => {
    if (req.url === '/secret') { res.setHeader('Content-Type', 'text/plain'); res.end('the token is 42'); return; }
    if (req.url === '/hop') { res.writeHead(302, { Location: '/secret' }); res.end(); return; }
    if (req.url === '/away') { res.writeHead(302, { Location: `${otherOrigin}/` }); res.end(); return; }
    if (req.url === '/gzip') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' });
      res.end(zlib.gzipSync('compressed body'));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
});

after(() => {
  for (const server of servers) server.close();
  if (previousHome === undefined) delete process.env.MINNOW_HOME;
  else process.env.MINNOW_HOME = previousHome;
  fs.rmSync(scratchHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const loopback = () => ({ origin, category: 'loopback' });

describe('fetchGuarded', () => {
  test('without an approval it refuses this computer', async () => {
    await assert.rejects(fetchGuarded(`${origin}/secret`), EgressRefusedError);
    await assert.rejects(runWithNetworkApproval(null, () => fetchGuarded(`${origin}/secret`)), /server on this computer/);
  });

  test('an approval reaches exactly that origin and category', async () => {
    const res = await runWithNetworkApproval(loopback(), () => fetchGuarded(`${origin}/secret`));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'the token is 42');
    await assert.rejects(runWithNetworkApproval({ origin, category: 'private' }, () => fetchGuarded(`${origin}/secret`)), EgressRefusedError);
    await assert.rejects(runWithNetworkApproval(loopback(), () => fetchGuarded(`${otherOrigin}/`)), EgressRefusedError);
  });

  test('redirects are checked hop by hop', async () => {
    const same = await runWithNetworkApproval(loopback(), () => fetchGuarded(`${origin}/hop`));
    assert.equal(await same.text(), 'the token is 42');
    assert.equal(same.url, `${origin}/secret`);
    await assert.rejects(runWithNetworkApproval(loopback(), () => fetchGuarded(`${origin}/away`)), /redirected to/);
  });

  test('compressed bodies are decoded and embedded credentials are refused', async () => {
    const res = await runWithNetworkApproval(loopback(), () => fetchGuarded(`${origin}/gzip`));
    assert.equal(await res.text(), 'compressed body');
    const withUser = new URL(`${origin}/secret`);
    withUser.username = 'u';
    await assert.rejects(runWithNetworkApproval(loopback(), () => fetchGuarded(withUser.toString())), /embedded credentials/);
  });
});

describe('agent tools', () => {
  test('fetch_web_content cannot read a local server unless the gate approved it', async () => {
    const refused = await toolFetchWebContent({ url: `${origin}/secret` });
    assert.match(refused, /^Error: Refused/);
    assert.doesNotMatch(refused, /token is 42/);
    const allowed = await runWithNetworkApproval(loopback(), () => toolFetchWebContent({ url: `${origin}/secret` }));
    assert.match(allowed, /the token is 42/);
  });

  test('search deep-reads are public-only, even inside an approved call', async () => {
    const pages = await runWithNetworkApproval(loopback(), () =>
      fetchResultExcerpts('token', [{ title: 'x', url: `${origin}/secret`, snippet: '' }]));
    assert.match(pages[0].error ?? '', /Refused/);
    assert.deepEqual(pages[0].excerpts, []);
  });

  test('the gate turns an allowed action into an approval and looks names up', async () => {
    assert.deepEqual(networkApprovalFor({ network: { origin, hostname: '127.0.0.1', category: 'loopback' } }), loopback());
    assert.equal(networkApprovalFor({ network: { origin: 'https://example.com', hostname: 'example.com', category: 'public' } }), null);
    assert.deepEqual(await networkTargetsForCall('fetch_web_content', { url: 'http://localhost:1/' }), { localhost: 'loopback' });
    assert.equal(await networkTargetsForCall('read_file', { path: 'x' }), undefined);
  });
});
