/**
 * Model files download to a `.part` that resumes, and a file whose checksum
 * is wrong is never installed.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { downloadFile } from '../../server/voice/models.js';

const body = Buffer.from('a voice model, or at least its bytes '.repeat(200));
const sha256 = crypto.createHash('sha256').update(body).digest('hex');
const previousFetch = globalThis.fetch;
let dir;

before(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'voice-download-'));
});
afterEach(() => {
  globalThis.fetch = previousFetch;
});
after(async () => {
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A server that honours Range requests and records them. */
function serve(bytes, requests) {
  globalThis.fetch = async (url, init) => {
    const range = init?.headers?.Range;
    requests.push({ url: String(url), range: range ?? null });
    if (range) {
      const start = Number(/bytes=(\d+)-/.exec(range)[1]);
      return new Response(bytes.subarray(start), { status: 206 });
    }
    return new Response(bytes, { status: 200 });
  };
}

const quiet = () => undefined;

test('a part left by an earlier attempt is resumed, not started again', async () => {
  const dest = path.join(dir, 'resume.onnx');
  await fsp.writeFile(`${dest}.part`, body.subarray(0, 1000));
  const requests = [];
  serve(body, requests);
  const seen = [];
  await downloadFile({ urls: ['https://example.invalid/m'], dest, bytes: body.length, sha256, signal: new AbortController().signal, onBytes: (n) => seen.push(n) });
  assert.deepEqual(requests.map((r) => r.range), ['bytes=1000-']);
  assert.equal(seen[0], 1000);
  assert.equal(seen.at(-1), body.length);
  assert.deepEqual(await fsp.readFile(dest), body);
  await assert.rejects(fsp.stat(`${dest}.part`));
});

test('a file already in place with the right checksum is not downloaded', async () => {
  const dest = path.join(dir, 'present.onnx');
  await fsp.writeFile(dest, body);
  const requests = [];
  serve(body, requests);
  await downloadFile({ urls: ['https://example.invalid/m'], dest, bytes: body.length, sha256, signal: new AbortController().signal, onBytes: quiet });
  assert.deepEqual(requests, []);
});

test('a wrong checksum is refused and the next address is tried', async () => {
  const dest = path.join(dir, 'mirror.onnx');
  const corrupt = Buffer.from(body);
  corrupt[10] ^= 0xff;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new Response(String(url).includes('bad') ? corrupt : body, { status: 200 });
  };
  await downloadFile({ urls: ['https://bad.invalid/m', 'https://good.invalid/m'], dest, bytes: body.length, sha256, signal: new AbortController().signal, onBytes: quiet });
  assert.deepEqual(requests, ['https://bad.invalid/m', 'https://bad.invalid/m', 'https://good.invalid/m']);
  assert.deepEqual(await fsp.readFile(dest), body);
});

test('every address failing reports why, and nothing is installed', async () => {
  const dest = path.join(dir, 'never.onnx');
  globalThis.fetch = async () => new Response('nope', { status: 503 });
  await assert.rejects(
    downloadFile({ urls: ['https://down.invalid/m'], dest, bytes: body.length, sha256, signal: new AbortController().signal, onBytes: quiet }),
    /Could not download voice models: The server answered 503/,
  );
  await assert.rejects(fsp.stat(dest));
});
