/**
 * Fluid retention: unsent clips expire, orphaned clips go, playback videos are
 * aged out and size-capped, and an unknown chat state deletes nothing.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-fluid-retention-'));
process.env.MINNOW_HOME = home;

const store = await import('../../server/fluid/store.js');
const paths = await import('../../server/fluid/paths.js');
const { sweepFluidClips, startFluidRetention, stopFluidRetention } = await import('../../server/fluid/retention.js');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SOURCE = { kind: 'screen', label: 'Display 1', width: 2560, height: 1440 };
const webm = (size = 64) => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(size, 1)]);
const chats = new Map([['live', true], ['gone', false], ['unknown', null]]);
const lookup = async chatId => (chats.has(chatId) ? chats.get(chatId) : false);

before(() => store.setFluidChatLookup(lookup));
after(() => {
  stopFluidRetention();
  store.setFluidChatLookup(null);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
beforeEach(() => {
  fs.rmSync(paths.fluidRoot(), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function clip(chatId, { createdAt, state = 'ready', video = 0, videoAge = 0, now } = {}) {
  // Create while the chat exists, then restore its scripted state.
  const saved = chats.get(chatId);
  chats.set(chatId, true);
  const made = await store.createClip({ chatId, source: SOURCE, detail: 'standard' }, { now: createdAt });
  chats.set(chatId, saved);
  if (state !== 'recording') await store.patchClip(made.clipId, { state: 'ready' });
  if (video) {
    await store.appendVideo(made.clipId, 0, webm(video));
    const when = new Date((now ?? Date.now()) - videoAge);
    fs.utimesSync(paths.videoPath(made.clipId), when, when);
  }
  if (state === 'sent') await store.markClipSent(made.clipId, { now: createdAt });
  return made.clipId;
}

const exists = async clipId => Boolean(await store.readClipManifest(clipId));

describe('fluid retention', () => {
  test('unsent clips expire after a day; sent ones stay', async () => {
    const now = 10 * DAY;
    const stale = await clip('live', { createdAt: now - DAY - 1 });
    const fresh = await clip('live', { createdAt: now - HOUR });
    const recording = await clip('live', { createdAt: now - 2 * DAY, state: 'recording' });
    const sent = await clip('live', { createdAt: now - 9 * DAY, state: 'sent' });
    const result = await sweepFluidClips({ now, chatExists: lookup });
    assert.equal(result.deletedClips, 2);
    assert.equal(await exists(stale), false);
    assert.equal(await exists(recording), false);
    assert.equal(await exists(fresh), true);
    assert.equal(await exists(sent), true);
  });

  test('clips of a deleted chat go, but an unknown chat state keeps them', async () => {
    const now = Date.now();
    const orphan = await clip('gone', { createdAt: now, state: 'sent' });
    const unsure = await clip('unknown', { createdAt: now, state: 'sent' });
    const failing = await clip('live', { createdAt: now, state: 'sent' });
    const throwing = async chatId => {
      if (chatId === 'live') throw new Error('database locked');
      return lookup(chatId);
    };
    await sweepFluidClips({ now, chatExists: throwing });
    assert.equal(await exists(orphan), false);
    assert.equal(await exists(unsure), true);
    assert.equal(await exists(failing), true);
  });

  test('a clip folder without a manifest is removed only once it is old', async () => {
    const now = Date.now();
    const young = 'c_aaaaaaaaaaaa';
    const old = 'c_bbbbbbbbbbbb';
    for (const id of [young, old]) fs.mkdirSync(path.join(paths.clipDir(id), 'frames'), { recursive: true });
    const then = new Date(now - 2 * DAY);
    fs.utimesSync(paths.clipDir(old), then, then);
    fs.mkdirSync(path.join(paths.clipsRoot(), 'not-a-clip'), { recursive: true });
    await sweepFluidClips({ now, chatExists: lookup });
    assert.equal(fs.existsSync(paths.clipDir(young)), true);
    assert.equal(fs.existsSync(paths.clipDir(old)), false);
    assert.equal(fs.existsSync(path.join(paths.clipsRoot(), 'not-a-clip')), true, 'never touches what it does not own');
  });

  test('videos: orphans and month-old files go; frames and the manifest stay', async () => {
    const now = Date.now();
    const old = await clip('live', { createdAt: now, state: 'sent', video: 100, videoAge: 31 * DAY, now });
    const recent = await clip('live', { createdAt: now, state: 'sent', video: 100, videoAge: DAY, now });
    fs.mkdirSync(paths.rawRoot(), { recursive: true });
    fs.writeFileSync(path.join(paths.rawRoot(), 'c_cccccccccccc.webm'), webm());
    fs.writeFileSync(path.join(paths.rawRoot(), 'c_dddddddddddd.webm.tmp-1'), 'partial');
    const result = await sweepFluidClips({ now, chatExists: lookup });
    assert.equal(fs.existsSync(paths.videoPath(old)), false);
    assert.equal((await store.readClipManifest(old)).video, undefined);
    assert.equal(await exists(old), true);
    assert.equal(fs.existsSync(paths.videoPath(recent)), true);
    assert.deepEqual(fs.readdirSync(paths.rawRoot()).sort(), [`${recent}.webm`]);
    assert.equal(result.deletedVideos, 2);
  });

  test('over the size cap, the oldest videos go first and a live recording is spared', async () => {
    const now = Date.now();
    const live = await clip('live', { createdAt: now, state: 'recording', video: 400, videoAge: 5 * DAY, now });
    const oldest = await clip('live', { createdAt: now, state: 'sent', video: 400, videoAge: 4 * DAY, now });
    const middle = await clip('live', { createdAt: now, state: 'sent', video: 400, videoAge: 3 * DAY, now });
    const newest = await clip('live', { createdAt: now, state: 'sent', video: 400, videoAge: DAY, now });
    // Each file is 404 bytes; four of them are 1616. A 1000-byte cap leaves two.
    await sweepFluidClips({ now, chatExists: lookup, limits: { rawMaxBytes: 1000 } });
    assert.equal(fs.existsSync(paths.videoPath(live)), true);
    assert.equal(fs.existsSync(paths.videoPath(oldest)), false);
    assert.equal(fs.existsSync(paths.videoPath(middle)), false);
    assert.equal(fs.existsSync(paths.videoPath(newest)), true);
  });

  test('an empty home sweeps cleanly and the timer starts once', async () => {
    assert.deepEqual(await sweepFluidClips({ chatExists: lookup }), { deletedClips: 0, deletedVideos: 0 });
    const stop = startFluidRetention({ firstDelayMs: 60_000, intervalMs: 60_000 });
    assert.equal(startFluidRetention(), stop);
    stop();
  });
});
