/**
 * Free-space checks before and during model downloads: space only root may use
 * does not count, bytes other downloads still need are reserved, and a disk
 * that fills mid-download pauses the job with its data kept.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { after, afterEach, before, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { listDownloads, resetDownloadsForTests, resumeDownload, startDownload, subscribeDownload } from '../../server/models/download.js';
import { useScratchHome } from '../helpers/scratch-home.mjs';

const GB = 1024 ** 3;
const previousFetch = globalThis.fetch;
const previousWriteStream = fs.createWriteStream;
const previousStatfs = fsp.statfs;
let scratch;

/** Report `bavail` blocks to the user and `bfree` (which includes root's reserve) separately. */
function fakeDisk({ availBytes, freeBytes = availBytes }) {
  fsp.statfs = async () => ({ type: 0, bsize: 4096, blocks: 1e9, bfree: Math.floor(freeBytes / 4096), bavail: Math.floor(availBytes / 4096), files: 0, ffree: 0 });
  syncBuiltinESMExports();
}

function sizedRepo(sizes) {
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const name = Object.keys(sizes).find((key) => url.includes(key));
    if (url.includes('/tree/main')) return Response.json(Object.entries(sizes).map(([path, size]) => ({ path, size })));
    // Hold the body open: the job stays running with its bytes still owed.
    return new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { headers: { 'Content-Length': String(sizes[name] ?? 20) } });
  };
}

function settled(jobId) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Download did not settle')), 5000);
    let unsubscribe = () => {};
    unsubscribe = subscribeDownload(jobId, (event) => {
      if (!['completed', 'failed', 'cancelled', 'paused'].includes(event.status)) return;
      clearTimeout(timeout);
      queueMicrotask(() => unsubscribe());
      resolve(event);
    });
  });
}

before(async () => {
  scratch = useScratchHome('download-disk-');
  resetMinnowHomeCache();
  await resetDownloadsForTests();
});

afterEach(async () => {
  fsp.statfs = previousStatfs;
  syncBuiltinESMExports();
  fs.createWriteStream = previousWriteStream;
  globalThis.fetch = previousFetch;
  await resetDownloadsForTests();
});

after(async () => {
  scratch.restore();
  resetMinnowHomeCache();
  await fsp.rm(scratch.home, { recursive: true, force: true, maxRetries: 3 });
});

test('space reserved for root does not count as free', async () => {
  sizedRepo({ 'tight.gguf': 2 * GB });
  // 100 GB free on the volume, but only 1 GB of it is available to this user.
  fakeDisk({ availBytes: 1 * GB, freeBytes: 100 * GB });
  await assert.rejects(
    startDownload({ repoId: 'org/tight', filename: 'tight.gguf' }),
    (error) => {
      assert.equal(error.code, 'insufficient_disk_space');
      assert.match(error.message, /This model needs 2\.49 GB, but only 1\.00 GB is free on the drive with your models \(.+\)\. Free up 1\.49 GB, then try again\./);
      return true;
    },
  );
  assert.equal((await listDownloads()).length, 0);
});

test('admission counts the projector even when the weights alone fit', async () => {
  sizedRepo({ 'vision.gguf': 2 * GB, 'mmproj-F16.gguf': GB });
  fakeDisk({ availBytes: 3 * GB });
  await assert.rejects(startDownload({ repoId: 'org/vision', filename: 'vision.gguf' }), { code: 'insufficient_disk_space' });
});

test('bytes another download still needs are reserved', async () => {
  sizedRepo({ 'first.gguf': 20 * GB, 'second.gguf': 15 * GB });
  fakeDisk({ availBytes: 30 * GB });
  const first = await startDownload({ repoId: 'org/first', filename: 'first.gguf' });
  assert.ok(['queued', 'running'].includes(first.status), first.status);
  // 30 GB free, 20 GB promised to the first download: 15 GB more does not fit.
  await assert.rejects(startDownload({ repoId: 'org/second', filename: 'second.gguf' }), { code: 'insufficient_disk_space' });
});

test('a disk that fills mid-download pauses the job, keeps its bytes, and resumes', async () => {
  const full = Buffer.from('ABCDEFGHIJ0123456789');
  let failNextWrite = true;
  let committed;
  const firstChunkOnDisk = new Promise((resolve) => { committed = resolve; });
  fs.createWriteStream = (destination, options) => {
    const stream = previousWriteStream(destination, options);
    if (!String(destination).includes('fills')) return stream;
    const write = stream.write.bind(stream);
    let writes = 0;
    stream.write = (chunk) => {
      writes += 1;
      if (writes === 2 && failNextWrite) {
        failNextWrite = false;
        stream.destroy(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
        return false;
      }
      return write(chunk, (error) => { if (!error) committed(); });
    };
    return stream;
  };
  globalThis.fetch = async (_input, init) => {
    if (String(_input).includes('/tree/main')) return Response.json([]);
    if (init?.method === 'HEAD') return new Response(null, { headers: { 'Content-Length': '20' } });
    const range = new Headers(init?.headers).get('Range');
    if (range) return new Response(full.subarray(8), { status: 206, headers: { 'Content-Range': 'bytes 8-19/20', 'Content-Length': '12' } });
    let sent = 0;
    return new Response(new ReadableStream({ async pull(controller) {
      if (sent === 0) { sent = 1; controller.enqueue(full.subarray(0, 8)); return; }
      await firstChunkOnDisk;
      if (sent === 1) { sent = 2; controller.enqueue(full.subarray(8)); return; }
      controller.close();
    } }), { headers: { 'Content-Length': '20' } });
  };

  const job = await startDownload({ repoId: 'org/fills', filename: 'fills.gguf' });
  const paused = await settled(job.id);
  assert.equal(paused.status, 'paused');
  assert.match(paused.error, /The drive with your models \(.+\) filled up after 8 B of 20 B\. Free up .+, then press Resume — the downloaded part is kept\./);
  assert.doesNotMatch(paused.error, /ENOSPC/);
  const row = (await listDownloads()).find((entry) => entry.id === job.id);
  assert.equal(row.errorCode, 'disk_full');
  assert.equal(row.resumeAt, 8);

  fs.createWriteStream = previousWriteStream;
  await resumeDownload(job.id);
  assert.equal((await settled(job.id)).status, 'completed');
  assert.deepEqual(await fsp.readFile(job.destPath), full);
  assert.equal((await listDownloads()).find((entry) => entry.id === job.id).errorCode, null);
});
