/**
 * Long recordings: the mic is recorded in pieces that end at a pause, and each
 * piece is transcribed and spread over its own speech bursts.
 */

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

mock.module('../../src/voice/recorded-audio.ts', { namedExports: { recordedBlobToWav: async (blob: Blob) => blob } });
mock.module('../../src/voice/api-client.ts', { namedExports: { ensureVoiceWorker: async () => undefined } });
mock.module('../../src/config/voice-meta.ts', { namedExports: { loadVoiceMeta: async () => ({ audio: null }) } });
mock.module('../../src/voice/stt-stream-client.ts', {
  namedExports: {
    SttStreamClient: class {
      start() { return Promise.reject(new Error('no stream in this test')); }
      stop() { return Promise.resolve(''); }
      close() {}
    },
  },
});

const recorders: FakeRecorder[] = [];

class FakeRecorder extends EventTarget {
  static isTypeSupported() { return true; }
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  constructor() {
    super();
    recorders.push(this);
  }
  start() { this.state = 'recording'; }
  pause() { this.state = 'paused'; }
  resume() { this.state = 'recording'; }
  stop() {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob([new Uint8Array(2048)]) });
    this.dispatchEvent(new Event('stop'));
  }
}

class FakeStream {
  constructor(private readonly tracks: unknown[]) {}
  getAudioTracks() { return this.tracks; }
}

Object.assign(globalThis, { MediaRecorder: FakeRecorder, MediaStream: FakeStream });

const transcripts = ['so on the settings page', 'and then it fails here'];
let transcribeCalls = 0;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.endsWith('/api/stt/status')) return new Response(JSON.stringify({ enabled: true, backend: 'builtin' }));
  if (url.endsWith('/api/stt/transcribe')) return new Response(JSON.stringify({ text: transcripts[transcribeCalls++] ?? '' }));
  return new Response('{}');
}) as typeof fetch;

const { FluidTranscriber, burstsWithin, AUDIO_PIECE_MS, AUDIO_PIECE_MAX_MS } = await import('../../src/fluid/engine/transcribe.ts');

test('bursts are clipped to a piece', () => {
  assert.deepEqual(burstsWithin([{ from: 0, to: 5000 }, { from: 9000, to: 12_000 }, { from: 20_000, to: 21_000 }], 4000, 10_000),
    [{ from: 4000, to: 5000 }, { from: 9000, to: 10_000 }]);
});

test('audio pieces end at a pause after two minutes, and each is timed on its own', async () => {
  let now = 0;
  let speaking = false;
  const notes: string[] = [];
  const transcriber = new FluidTranscriber('', null, {
    now: () => now,
    speaking: () => speaking,
    onWords: () => undefined,
    onNote: note => notes.push(note),
  });
  const mic = new FakeStream([{ readyState: 'live' }]) as unknown as MediaStream;
  await transcriber.begin(mic);
  assert.equal(transcriber.source, 'batch');
  assert.equal(recorders.length, 1);
  const rotate = () => (transcriber as unknown as { rotatePiece(): void }).rotatePiece();

  now = AUDIO_PIECE_MS - 1000;
  rotate();
  assert.equal(recorders.length, 1, 'too short to end');

  now = AUDIO_PIECE_MS + 5000;
  speaking = true;
  rotate();
  assert.equal(recorders.length, 1, 'waits for a pause');

  speaking = false;
  rotate();
  assert.equal(recorders.length, 2, 'ends at the pause');
  assert.equal(recorders[0]!.state, 'inactive');
  assert.equal(recorders[1]!.state, 'recording');

  // Talking non-stop still ends a piece at the ceiling.
  const second = now;
  speaking = true;
  now = second + AUDIO_PIECE_MAX_MS;
  rotate();
  assert.equal(recorders.length, 3);

  const end = now + 20_000;
  const bursts = [{ from: 10_000, to: 20_000 }, { from: second + 10_000, to: second + 30_000 }];
  const { refined } = transcriber.stop(end, bursts);
  const result = await refined;
  transcriber.close();
  assert.ok(result);
  assert.equal(result.source, 'batch');
  assert.equal(transcribeCalls, 3, 'one transcription per piece');
  assert.deepEqual(result.segments.map(s => s.text), ['so on the settings page', 'and then it fails here']);
  assert.equal(result.segments[0]!.from, 10_000);
  assert.equal(result.segments[1]!.from, second + 10_000, 'the second piece lands on its own speech, not the first');
  assert.deepEqual(notes, []);
});
