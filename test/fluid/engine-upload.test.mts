import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { UploadError, UploadQueue, VideoUploader, withRetry } from '../../src/fluid/engine/upload-queue.ts';

const noSleep = { sleep: () => Promise.resolve(), backoffMs: [0] };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('withRetry', () => {
  it('retries server errors and gives up on client errors', async () => {
    let calls = 0;
    const value = await withRetry(async () => {
      calls += 1;
      if (calls < 3) throw new UploadError('busy', 503);
      return 'ok';
    }, noSleep);
    assert.equal(value, 'ok');
    assert.equal(calls, 3);

    let rejected = 0;
    await assert.rejects(withRetry(async () => {
      rejected += 1;
      throw new UploadError('bad', 400);
    }, noSleep), /bad/);
    assert.equal(rejected, 1);
  });

  it('stops after the last attempt', async () => {
    let calls = 0;
    await assert.rejects(withRetry(async () => {
      calls += 1;
      throw new UploadError('down', 0);
    }, { ...noSleep, attempts: 3 }));
    assert.equal(calls, 3);
  });
});

describe('UploadQueue', () => {
  it('runs two at a time, in order, and skips keys it already has', async () => {
    const queue = new UploadQueue({ concurrency: 2, retry: noSleep });
    const gates = [deferred(), deferred(), deferred()];
    const started: number[] = [];
    let running = 0;
    let peak = 0;
    gates.forEach((gate, i) => {
      queue.add({ key: `k${i}`, run: async () => {
        started.push(i);
        running += 1;
        peak = Math.max(peak, running);
        await gate.promise;
        running -= 1;
      } });
    });
    assert.equal(queue.add({ key: 'k1', run: async () => assert.fail('duplicate key ran') }), false);
    await Promise.resolve();
    assert.deepEqual(started, [0, 1]);
    gates[0]!.resolve();
    gates[1]!.resolve();
    gates[2]!.resolve();
    await queue.idle();
    assert.deepEqual(started, [0, 1, 2]);
    assert.equal(peak, 2);
    assert.equal(queue.isDone('k2'), true);
  });

  it('records a failure and lets the same key be queued again', async () => {
    const queue = new UploadQueue({ retry: { ...noSleep, attempts: 1 } });
    queue.add({ key: 'a', run: async () => {
      throw new UploadError('nope', 500);
    } });
    await queue.idle();
    assert.equal(queue.failures.length, 1);
    assert.equal(queue.isDone('a'), false);
    assert.equal(queue.add({ key: 'a', run: async () => undefined }), true);
    await queue.idle();
    assert.equal(queue.isDone('a'), true);
  });
});

describe('VideoUploader', () => {
  type Call = { url: string; size: number };

  function fakeServer(script: (call: Call, held: number) => Response | Error) {
    let held = 0;
    const calls: Call[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      const size = (init?.body as Blob).size;
      const call = { url, size };
      calls.push(call);
      const result = script(call, held);
      if (result instanceof Error) throw result;
      if (result.ok) held += size;
      return result;
    };
    return { fetch, calls, held: () => held, setHeld: (value: number) => { held = value; } };
  }

  it('appends chunks in order at the running offset', async () => {
    const server = fakeServer(() => new Response(null, { status: 204 }));
    const uploader = new VideoUploader({ fetch: server.fetch, url: '/api/fluid/clips/c_1/video', retry: noSleep });
    uploader.append(new Blob(['aaaa']));
    uploader.append(new Blob(['']));
    uploader.append(new Blob(['bb']));
    await uploader.drain();
    assert.deepEqual(server.calls.map(c => c.url), ['/api/fluid/clips/c_1/video?offset=0', '/api/fluid/clips/c_1/video?offset=4']);
    assert.equal(uploader.bytes, 6);
    assert.equal(uploader.failed, null);
  });

  it('treats a 409 that already holds this chunk as success (a lost answer)', async () => {
    let first = true;
    const server = fakeServer((call) => {
      if (first) {
        first = false;
        return new Error('socket hang up');
      }
      return new Response(JSON.stringify({ size: call.size }), { status: 409 });
    });
    const uploader = new VideoUploader({ fetch: server.fetch, url: '/v', retry: noSleep });
    uploader.append(new Blob(['abc']));
    await uploader.drain();
    assert.equal(uploader.failed, null);
    assert.equal(uploader.bytes, 3);
  });

  it('retries when the server holds less than the offset says, and stops when it diverged', async () => {
    let attempts = 0;
    const retrying = fakeServer(() => {
      attempts += 1;
      return attempts === 1 ? new Response(JSON.stringify({ size: 0 }), { status: 409 }) : new Response(null, { status: 204 });
    });
    const ok = new VideoUploader({ fetch: retrying.fetch, url: '/v', retry: noSleep });
    ok.append(new Blob(['abc']));
    await ok.drain();
    assert.equal(ok.failed, null);
    assert.equal(attempts, 2);

    const diverged = fakeServer(() => new Response(JSON.stringify({ size: 99 }), { status: 409 }));
    const broken = new VideoUploader({ fetch: diverged.fetch, url: '/v', retry: noSleep });
    broken.append(new Blob(['abc']));
    broken.append(new Blob(['def']));
    await broken.drain();
    assert.match(broken.failed ?? '', /diverged/);
    assert.equal(diverged.calls.length, 1, 'nothing is sent after the upload diverged');
  });
});
