/**
 * Fluid clip store: manifest life cycle, validation caps, frames, video,
 * content-addressed assets and frozen storyboards.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-fluid-store-'));
process.env.MINNOW_HOME = home;

const store = await import('../../server/fluid/store.js');
const paths = await import('../../server/fluid/paths.js');

const CHATS = new Set(['chat-a', 'chat-b']);
const SOURCE = { kind: 'preview', label: 'Preview', detail: 'localhost:5173/settings', width: 1280, height: 800 };

const jpeg = (seed = 'x', size = 64) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.createHash('sha256').update(seed).digest(), Buffer.alloc(size)]);
const webm = (size = 32) => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(size, 7)]);

before(() => {
  store.setFluidChatLookup(async chatId => CHATS.has(chatId));
});

after(() => {
  store.setFluidChatLookup(null);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A storyboard that `validateStoryboard` accepts, with its images uploaded. */
async function storyboardFor(clipId, seed = 'k') {
  const key = jpeg(`${seed}-key`);
  const sheet = jpeg(`${seed}-sheet`);
  const keyId = store.assetIdFor(key);
  const sheetId = store.assetIdFor(sheet);
  await store.writeAsset(clipId, keyId, key);
  await store.writeAsset(clipId, sheetId, sheet);
  return {
    version: 1,
    clipId,
    source: SOURCE,
    durationMs: 4200,
    detail: 'standard',
    items: [
      { type: 'keyframe', t: 0, asset: keyId, w: 1024, h: 640, reasons: ['start'] },
      { type: 'speech', from: 100, to: 2000, text: 'when I click save here' },
      { type: 'motion', from: 1500, to: 2500, asset: sheetId, w: 768, h: 160, tiles: [1500, 1750, 2000] },
    ],
    motionMs: 1000,
    eventsTruncated: 0,
  };
}

describe('fluid store', () => {
  test('creates a clip for an existing chat and refuses an unknown one', async () => {
    const clip = await store.createClip({ chatId: 'chat-a', source: SOURCE, detail: 'standard' }, { now: 1000 });
    assert.match(clip.clipId, paths.CLIP_ID_PATTERN);
    assert.equal(clip.state, 'recording');
    assert.equal(clip.createdAt, 1000);
    assert.deepEqual(clip.storyboards, []);
    assert.deepEqual(await store.readClipManifest(clip.clipId), clip);
    await assert.rejects(store.createClip({ chatId: 'nope', source: SOURCE, detail: 'standard' }), { code: 'chat_not_found' });
    await assert.rejects(store.createClip({ chatId: 'chat-a', source: { ...SOURCE, kind: 'camera' }, detail: 'standard' }), { code: 'invalid' });
    await assert.rejects(store.createClip({ chatId: 'chat-a', source: SOURCE, detail: 'ultra' }), { code: 'invalid' });
  });

  test('patch validates every field, keeps only known keys and caps sizes', async () => {
    const { clipId } = await store.createClip({ chatId: 'chat-a', source: SOURCE, detail: 'standard' });
    const next = await store.patchClip(clipId, {
      state: 'ready',
      durationMs: 4200.4,
      candidates: [{ t: 0, w: 1280, h: 800, reasons: ['start', 'start'], change: 0, extra: 1 }],
      lowres: [{ t: 250, w: 448, h: 280, change: 0.05, burst: true }],
      motion: [{ from: 1500, to: 2500 }],
      segments: [{ from: 100, to: 2000, text: 'when I click save here', words: [{ t: 100, w: 'when' }] }],
      events: [
        { t: 1200, kind: 'click', x: 0.5, y: 0.25, button: 'left', target: { role: 'button', name: 'Save', junk: 'x' } },
        { t: 1300, kind: 'network', method: 'POST', url: 'http://localhost/api', status: 500 },
        { t: 1400, kind: 'pause' },
      ],
      pointer: [{ t: 10, x: 0.1, y: 0.9 }],
      transcriptSource: 'stream',
    });
    assert.equal(next.state, 'ready');
    assert.equal(next.durationMs, 4200);
    assert.deepEqual(next.candidates[0], { t: 0, w: 1280, h: 800, reasons: ['start'], change: 0 });
    assert.deepEqual(next.events[0].target, { role: 'button', name: 'Save' });
    assert.equal(next.lowres[0].burst, true);

    await assert.rejects(store.patchClip(clipId, { surprise: 1 }), /Unknown field/);
    await assert.rejects(store.patchClip(clipId, { state: 'sent' }), { code: 'invalid' });
    await assert.rejects(store.patchClip(clipId, { candidates: [{ t: 1.5, w: 10, h: 10, reasons: [], change: 0 }] }), /whole millisecond/);
    await assert.rejects(store.patchClip(clipId, { motion: [{ from: 10, to: 5 }] }), /ends before it starts/);
    await assert.rejects(store.patchClip(clipId, { events: [{ t: 1, kind: 'keylog' }] }), /not a known event/);
    await assert.rejects(store.patchClip(clipId, { pointer: [{ t: 1, x: 2, y: 0 }] }), /between 0 and 1/);
    const many = Array.from({ length: store.FLUID_LIMITS.spans + 1 }, (_, i) => ({ from: i, to: i + 1 }));
    await assert.rejects(store.patchClip(clipId, { motion: many }), /more than/);
    await assert.rejects(store.patchClip(clipId, { segments: [{ from: 0, to: 1, text: 'x'.repeat(4001) }] }), /longer than/);
  });

  test('a sent clip is frozen: no patch, frames or video, and discard needs force', async () => {
    const { clipId } = await store.createClip({ chatId: 'chat-a', source: SOURCE, detail: 'glance' });
    await store.patchClip(clipId, { state: 'ready' });
    await store.markClipSent(clipId, { now: 5000 });
    await store.markClipSent(clipId, { now: 9000 });
    const sent = await store.readClipManifest(clipId);
    assert.equal(sent.state, 'sent');
    assert.equal(sent.sentAt, 5000);
    await assert.rejects(store.patchClip(clipId, { durationMs: 1 }), { code: 'conflict' });
    await assert.rejects(store.writeFrame(clipId, 'frame', 0, jpeg()), { code: 'conflict' });
    await assert.rejects(store.appendVideo(clipId, 0, webm()), { code: 'conflict' });
    await assert.rejects(store.deleteClip(clipId), { code: 'conflict' });
    await store.deleteClip(clipId, { force: true });
    assert.equal(await store.readClipManifest(clipId), null);
    await assert.rejects(store.markClipSent(clipId), { code: 'not_found' });
  });

  test('frames are JPEG, size-capped and read back by kind and time', async () => {
    const { clipId } = await store.createClip({ chatId: 'chat-a', source: SOURCE, detail: 'standard' });
    const bytes = jpeg('frame');
    await store.writeFrame(clipId, 'frame', 4200, bytes);
    await store.writeFrame(clipId, 'lowres', 4200, jpeg('low'));
    assert.deepEqual(await store.readFrame(clipId, 'frame', 4200), bytes);
    assert.notDeepEqual(await store.readFrame(clipId, 'lowres', 4200), bytes);
    assert.equal(await store.readFrame(clipId, 'frame', 1), null);
    assert.ok(fs.existsSync(path.join(paths.clipDir(clipId), 'frames', '4200.jpg')));
    await assert.rejects(store.writeFrame(clipId, 'frame', 0, Buffer.from('PNG?')), /JPEG/);
    await assert.rejects(store.writeFrame(clipId, 'lowres', 0, jpeg('big', store.FLUID_LIMITS.lowresBytes)), { code: 'too_large' });
    await assert.rejects(store.writeFrame(clipId, 'frame', -1, jpeg()), /whole millisecond/);
    await assert.rejects(store.writeFrame('c_000000000000', 'frame', 0, jpeg()), { code: 'not_found' });
  });

  test('video appends only at the stored size and must start as WebM', async () => {
    const { clipId } = await store.createClip({ chatId: 'chat-a', source: SOURCE, detail: 'standard' });
    await assert.rejects(store.appendVideo(clipId, 0, Buffer.alloc(16, 1)), /WebM header/);
    const first = webm(100);
    assert.deepEqual(await store.appendVideo(clipId, 0, first, 'video/webm;codecs=vp9,opus'), { size: first.length });
    await assert.rejects(store.appendVideo(clipId, 0, first), error => error.code === 'conflict' && error.details.size === first.length);
    await store.appendVideo(clipId, first.length, Buffer.alloc(50, 2));
    assert.equal(await store.videoSize(clipId), first.length + 50);
    const manifest = await store.readClipManifest(clipId);
    assert.deepEqual(manifest.video, { mime: 'video/webm;codecs=vp9,opus', bytes: first.length + 50 });
    await store.removeVideo(clipId);
    assert.equal(await store.videoSize(clipId), 0);
    assert.equal((await store.readClipManifest(clipId)).video, undefined);
  });

  test('assets are addressed by their hash and written once', async () => {
    const { clipId } = await store.createClip({ chatId: 'chat-a', source: SOURCE, detail: 'standard' });
    const bytes = jpeg('asset');
    const id = store.assetIdFor(bytes);
    assert.match(id, paths.ASSET_ID_PATTERN);
    await store.writeAsset(clipId, id, bytes);
    await store.writeAsset(clipId, id, bytes);
    assert.deepEqual(await store.readAsset(clipId, id), bytes);
    await assert.rejects(store.writeAsset(clipId, store.assetIdFor(jpeg('other')), bytes), /does not match/);
    await assert.rejects(store.writeAsset(clipId, 'a_nothex', bytes), /Invalid asset id/);
  });

  test('storyboards are validated, frozen by hash, idempotent and listed on the manifest', async () => {
    const { clipId } = await store.createClip({ chatId: 'chat-a', source: SOURCE, detail: 'standard' });
    const storyboard = await storyboardFor(clipId);
    await assert.rejects(store.writeStoryboard(clipId, storyboard), /Stop the recording/);
    await store.patchClip(clipId, { state: 'ready' });
    const { hash } = await store.writeStoryboard(clipId, storyboard);
    assert.match(hash, paths.STORYBOARD_HASH_PATTERN);
    assert.equal(store.storyboardExists(clipId, hash), true);
    assert.equal(store.storyboardExists(clipId, 'f'.repeat(24)), false);
    assert.equal(store.storyboardExists('bad', hash), false);
    assert.deepEqual(await store.writeStoryboard(clipId, storyboard), { hash });
    assert.deepEqual((await store.readClipManifest(clipId)).storyboards, [hash]);
    const json = await store.readStoryboardJson(clipId, hash);
    assert.equal(store.storyboardHashFor(json), hash);

    await assert.rejects(store.writeStoryboard(clipId, { ...storyboard, clipId: 'c_111111111111' }), /another recording/);
    await assert.rejects(store.writeStoryboard(clipId, { ...storyboard, version: 2 }), { code: 'invalid' });
    const missing = { ...storyboard, items: [{ ...storyboard.items[0], asset: store.assetIdFor(jpeg('never-uploaded')) }] };
    await assert.rejects(store.writeStoryboard(clipId, missing), /was not uploaded/);

    // A sent clip can be re-sent with a new storyboard.
    await store.markClipSent(clipId);
    const second = await store.writeStoryboard(clipId, { ...storyboard, detail: 'glance' });
    assert.notEqual(second.hash, hash);
    assert.deepEqual((await store.readClipManifest(clipId)).storyboards, [hash, second.hash]);
  });

  test('deleting a chat removes every clip it owns, sent or not, and its videos', async () => {
    const owned = await store.createClip({ chatId: 'chat-b', source: SOURCE, detail: 'standard' });
    const sent = await store.createClip({ chatId: 'chat-b', source: SOURCE, detail: 'standard' });
    const other = await store.createClip({ chatId: 'chat-a', source: SOURCE, detail: 'standard' });
    await store.appendVideo(owned.clipId, 0, webm());
    await store.patchClip(sent.clipId, { state: 'ready' });
    await store.markClipSent(sent.clipId);
    assert.equal(await store.deleteClipsForChat('chat-b'), 2);
    assert.equal(await store.readClipManifest(owned.clipId), null);
    assert.equal(await store.readClipManifest(sent.clipId), null);
    assert.equal(fs.existsSync(paths.videoPath(owned.clipId)), false);
    assert.ok(await store.readClipManifest(other.clipId));
  });

  test('the post-delete hook waits until the chat row is really gone', async () => {
    const clip = await store.createClip({ chatId: 'chat-a', source: SOURCE, detail: 'standard' });
    store.scheduleClipCleanupForChat('chat-a');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(await store.readClipManifest(clip.clipId), 'chat still exists: nothing deleted');
    CHATS.delete('chat-a');
    store.scheduleClipCleanupForChat('chat-a');
    for (let i = 0; i < 50 && await store.readClipManifest(clip.clipId); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(await store.readClipManifest(clip.clipId), null);
    CHATS.add('chat-a');
  });

  test('concurrent patches to one clip never interleave a manifest write', async () => {
    const { clipId } = await store.createClip({ chatId: 'chat-a', source: SOURCE, detail: 'standard' });
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.patchClip(clipId, { durationMs: i * 10 })));
    const manifest = await store.readClipManifest(clipId);
    assert.equal(manifest.durationMs, 190);
    const leftovers = fs.readdirSync(paths.clipDir(clipId)).filter(name => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  });
});
