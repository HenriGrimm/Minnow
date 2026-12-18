/**
 * Fluid routes over real HTTP: status codes, headers, Range reads, body caps.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-fluid-routes-'));
process.env.MINNOW_HOME = home;

const store = await import('../../server/fluid/store.js');
const { createFluidMiddleware, parseRange } = await import('../../server/fluid/routes.js');

const SOURCE = { kind: 'window', label: 'Figma', width: 1600, height: 1000 };
const jpeg = (seed = 'x', size = 32) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb]), crypto.createHash('sha256').update(seed).digest(), Buffer.alloc(size)]);
const webm = (size = 64) => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from(Array.from({ length: size }, (_, i) => i % 256))]);

let server;
let base;

before(async () => {
  store.setFluidChatLookup(async chatId => chatId === 'chat-1');
  const middleware = createFluidMiddleware({ retention: false });
  server = http.createServer((req, res) => {
    void middleware(req, res, () => {
      res.statusCode = 418;
      res.end('next');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  store.setFluidChatLookup(null);
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const call = (pathname, init = {}) => fetch(`${base}${pathname}`, init);
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function newClip() {
  const res = await call('/api/fluid/clips', json('POST', { chatId: 'chat-1', source: SOURCE, detail: 'standard' }));
  assert.equal(res.status, 201);
  return (await res.json()).clip;
}

describe('fluid routes', () => {
  test('leaves other paths to the next middleware', async () => {
    const res = await call('/api/issues/attachments');
    assert.equal(res.status, 418);
  });

  test('create, read, patch and discard a clip', async () => {
    const bad = await call('/api/fluid/clips', json('POST', { chatId: 'other', source: SOURCE, detail: 'standard' }));
    assert.equal(bad.status, 404);
    assert.match((await bad.json()).error, /Conversation/);

    const clip = await newClip();
    const read = await call(`/api/fluid/clips/${clip.clipId}`);
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('cache-control'), 'no-store');
    assert.equal((await read.json()).clip.clipId, clip.clipId);

    const patched = await call(`/api/fluid/clips/${clip.clipId}`, json('PATCH', { state: 'ready', durationMs: 3000 }));
    assert.equal(patched.status, 200);
    assert.equal((await patched.json()).clip.durationMs, 3000);

    const invalid = await call(`/api/fluid/clips/${clip.clipId}`, json('PATCH', { durationMs: -1 }));
    assert.equal(invalid.status, 400);

    const garbled = await call(`/api/fluid/clips/${clip.clipId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{nope' });
    assert.equal(garbled.status, 400);

    assert.equal((await call(`/api/fluid/clips/${clip.clipId}`, { method: 'DELETE' })).status, 204);
    assert.equal((await call(`/api/fluid/clips/${clip.clipId}`)).status, 404);
    assert.equal((await call('/api/fluid/clips/c_zzzz')).status, 404);
    assert.equal((await call('/api/fluid/clips', { method: 'GET' })).status, 405);
  });

  test('frames: JPEG only, typed, size-capped, served with safe headers', async () => {
    const clip = await newClip();
    const bytes = jpeg('f1');
    const put = await call(`/api/fluid/clips/${clip.clipId}/frames/1200?kind=lowres`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: bytes });
    assert.equal(put.status, 204);
    const get = await call(`/api/fluid/clips/${clip.clipId}/frames/1200?kind=lowres`);
    assert.equal(get.status, 200);
    assert.equal(get.headers.get('content-type'), 'image/jpeg');
    assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
    assert.match(get.headers.get('content-security-policy'), /sandbox/);
    assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);
    assert.equal((await call(`/api/fluid/clips/${clip.clipId}/frames/1200`)).status, 404, 'full-size frame is a different file');
    assert.equal((await call(`/api/fluid/clips/${clip.clipId}/frames/1200?kind=raw`)).status, 400);

    const wrongType = await call(`/api/fluid/clips/${clip.clipId}/frames/0`, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: bytes });
    assert.equal(wrongType.status, 415);
    const notJpeg = await call(`/api/fluid/clips/${clip.clipId}/frames/0`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: Buffer.from('hello') });
    assert.equal(notJpeg.status, 400);
    const tooBig = await call(`/api/fluid/clips/${clip.clipId}/frames/0?kind=lowres`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: jpeg('big', store.FLUID_LIMITS.lowresBytes + 10) });
    assert.equal(tooBig.status, 413);
  });

  test('video: offset appends, 409 with the stored size on a gap, Range reads', async () => {
    const clip = await newClip();
    const chunk = webm(200);
    const first = await call(`/api/fluid/clips/${clip.clipId}/video?offset=0`, { method: 'PUT', headers: { 'Content-Type': 'video/webm;codecs=vp9' }, body: chunk });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { size: chunk.length });
    const gap = await call(`/api/fluid/clips/${clip.clipId}/video?offset=10`, { method: 'PUT', headers: { 'Content-Type': 'video/webm' }, body: Buffer.alloc(10) });
    assert.equal(gap.status, 409);
    assert.equal((await gap.json()).size, chunk.length);
    const noOffset = await call(`/api/fluid/clips/${clip.clipId}/video`, { method: 'PUT', headers: { 'Content-Type': 'video/webm' }, body: Buffer.alloc(10) });
    assert.equal(noOffset.status, 400);

    const whole = await call(`/api/fluid/clips/${clip.clipId}/video`);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('accept-ranges'), 'bytes');
    assert.equal(whole.headers.get('content-type'), 'video/webm');
    assert.deepEqual(Buffer.from(await whole.arrayBuffer()), chunk);

    const part = await call(`/api/fluid/clips/${clip.clipId}/video`, { headers: { Range: 'bytes=4-13' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 4-13/${chunk.length}`);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), chunk.subarray(4, 14));

    const tail = await call(`/api/fluid/clips/${clip.clipId}/video`, { headers: { Range: 'bytes=-5' } });
    assert.equal(tail.status, 206);
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), chunk.subarray(chunk.length - 5));

    const beyond = await call(`/api/fluid/clips/${clip.clipId}/video`, { headers: { Range: `bytes=${chunk.length}-` } });
    assert.equal(beyond.status, 416);
    assert.equal(beyond.headers.get('content-range'), `bytes */${chunk.length}`);

    const none = await newClip();
    assert.equal((await call(`/api/fluid/clips/${none.clipId}/video`)).status, 404);
  });

  test('parseRange handles the single-range forms and refuses the rest', () => {
    assert.equal(parseRange(undefined, 100), null);
    assert.deepEqual(parseRange('bytes=0-', 100), { start: 0, end: 99 });
    assert.deepEqual(parseRange('bytes=10-500', 100), { start: 10, end: 99 });
    assert.deepEqual(parseRange('bytes=-200', 100), { start: 0, end: 99 });
    assert.equal(parseRange('bytes=5-1', 100), 'invalid');
    assert.equal(parseRange('bytes=0-1,4-5', 100), 'invalid');
    assert.equal(parseRange('items=0-1', 100), 'invalid');
    assert.equal(parseRange('bytes=-', 100), 'invalid');
  });

  test('assets and storyboards: hash-checked, immutable, readable by hash', async () => {
    const clip = await newClip();
    await call(`/api/fluid/clips/${clip.clipId}`, json('PATCH', { state: 'ready', durationMs: 2000 }));
    const bytes = jpeg('asset');
    const id = store.assetIdFor(bytes);
    const wrong = await call(`/api/fluid/clips/${clip.clipId}/assets/${store.assetIdFor(jpeg('other'))}`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: bytes });
    assert.equal(wrong.status, 400);
    const put = await call(`/api/fluid/clips/${clip.clipId}/assets/${id}`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: bytes });
    assert.equal(put.status, 204);
    const get = await call(`/api/fluid/clips/${clip.clipId}/assets/${id}`);
    assert.equal(get.status, 200);
    assert.equal(get.headers.get('cache-control'), 'private, max-age=31536000, immutable');

    const storyboard = {
      version: 1, clipId: clip.clipId, source: SOURCE, durationMs: 2000, detail: 'glance',
      items: [{ type: 'keyframe', t: 0, asset: id, w: 768, h: 480, reasons: ['start'] }, { type: 'event', t: 900, text: 'click button "Save"' }],
      motionMs: 0, eventsTruncated: 0,
    };
    const frozen = await call(`/api/fluid/clips/${clip.clipId}/storyboard`, json('PUT', storyboard));
    assert.equal(frozen.status, 200);
    const { hash } = await frozen.json();
    assert.match(hash, /^[a-f0-9]{24}$/);
    const read = await call(`/api/fluid/clips/${clip.clipId}/storyboards/${hash}`);
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    assert.deepEqual(await read.json(), storyboard);
    assert.equal((await call(`/api/fluid/clips/${clip.clipId}/storyboards/${'0'.repeat(24)}`)).status, 404);

    const invalid = await call(`/api/fluid/clips/${clip.clipId}/storyboard`, json('PUT', { ...storyboard, items: [{ type: 'keyframe' }] }));
    assert.equal(invalid.status, 400);
  });

  test('a sent clip refuses DELETE with 409', async () => {
    const clip = await newClip();
    await call(`/api/fluid/clips/${clip.clipId}`, json('PATCH', { state: 'ready' }));
    await store.markClipSent(clip.clipId);
    const res = await call(`/api/fluid/clips/${clip.clipId}`, { method: 'DELETE' });
    assert.equal(res.status, 409);
    const patch = await call(`/api/fluid/clips/${clip.clipId}`, json('PATCH', { durationMs: 5 }));
    assert.equal(patch.status, 409);
  });

  test('unknown Fluid paths are 404 JSON, not the next handler', async () => {
    const res = await call('/api/fluid/elsewhere');
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'Not found' });
  });
});
