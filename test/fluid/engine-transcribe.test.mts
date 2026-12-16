/**
 * Recording words: the mic goes to the listen socket with word times, and
 * every utterance lands in clip time, offset by when its session started.
 */

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

type Options = {
  purpose: string;
  timestamps?: string;
  stream?: unknown;
  onPartial?: (utterance: number, text: string) => void;
  onFinal?: (final: { utterance: number; text: string; t0: number; t1: number; words?: { t: number; w: string }[] }) => void;
  onError?: (error: { code: string; message: string }) => void;
};

class FakeListen {
  static all: FakeListen[] = [];
  stopped = false;
  cancelled = false;
  private finish!: () => void;
  readonly finished = new Promise<void>((resolve) => { this.finish = resolve; });
  constructor(readonly options: Options) {
    FakeListen.all.push(this);
  }
  start() { return Promise.resolve(); }
  stop() {
    this.stopped = true;
    return this.finished.then(() => '');
  }
  cancel() {
    this.cancelled = true;
    this.finish();
  }
  /** The server's `done` after its last final. */
  done() { this.finish(); }
}

let dictationEnabled = true;
mock.module('../../src/voice/input.ts', { namedExports: { ListenSession: FakeListen } });
mock.module('../../src/voice/config.ts', {
  namedExports: {
    loadVoiceSettings: async () => ({ dictation: { enabled: dictationEnabled }, audio: { inputDeviceId: '' } }),
    getVoiceSettingsSync: () => ({ dictation: { enabled: dictationEnabled }, audio: { inputDeviceId: '' } }),
  },
});

const { FluidTranscriber, finalToSegment, burstsWithin } = await import('../../src/fluid/engine/transcribe.ts');

const mic = { getAudioTracks: () => [{ readyState: 'live' }] } as unknown as MediaStream;

function transcriber(clock: { now: number }, notes: string[] = [], words: { final: string; partial: string }[] = []) {
  return new FluidTranscriber('', null, {
    now: () => clock.now,
    onWords: (w) => words.push(w),
    onNote: (note) => notes.push(note),
  });
}

test('a final lands in clip time with its word times', () => {
  const segment = finalToSegment({ utterance: 0, text: ' open the file ', t0: 100, t1: 900, words: [{ t: 100, w: 'open' }, { t: 400, w: 'the' }, { t: 600, w: 'file' }] }, 5000);
  assert.deepEqual(segment, { from: 5100, to: 5900, text: 'open the file', words: [{ t: 5100, w: 'open' }, { t: 5400, w: 'the' }, { t: 5600, w: 'file' }] });
});

test('bursts are clipped to a window', () => {
  assert.deepEqual(burstsWithin([{ from: 0, to: 5000 }, { from: 9000, to: 12_000 }, { from: 20_000, to: 21_000 }], 4000, 10_000),
    [{ from: 4000, to: 5000 }, { from: 9000, to: 10_000 }]);
});

test('the recording mic is heard with word times, and Pause and Resume offset each session', async () => {
  FakeListen.all = [];
  const clock = { now: 1000 };
  const words: { final: string; partial: string }[] = [];
  const t = transcriber(clock, [], words);
  await t.begin(mic);
  assert.equal(FakeListen.all.length, 1);
  const first = FakeListen.all[0]!;
  assert.equal(first.options.purpose, 'fluid');
  assert.equal(first.options.timestamps, 'word');
  assert.equal(first.options.stream, mic, 'it listens to the recording\'s own mic');
  assert.equal(t.source, 'stream');

  first.options.onPartial?.(0, 'so on the');
  assert.deepEqual(words.at(-1), { final: '', partial: 'so on the' });
  clock.now = 3000;
  first.options.onFinal?.({ utterance: 0, text: 'so on the settings page', t0: 200, t1: 1800, words: [{ t: 200, w: 'so' }] });
  assert.deepEqual(words.at(-1), { final: 'so on the settings page', partial: '' });

  clock.now = 4000;
  t.pause();
  assert.equal(first.stopped, true, 'Pause ends the session; its last words still arrive');
  clock.now = 9000; // paused time is not on the clip clock in the session, but any later start offsets from now()
  t.resume();
  assert.equal(FakeListen.all.length, 2);
  const second = FakeListen.all[1]!;
  second.options.onFinal?.({ utterance: 0, text: 'and then it fails here', t0: 500, t1: 2000 });

  assert.deepEqual(t.segments().map((s) => [s.from, s.to, s.text]), [
    [1200, 2800, 'so on the settings page'],
    [9500, 11_000, 'and then it fails here'],
  ]);
  assert.deepEqual(t.segments()[0]!.words, [{ t: 1200, w: 'so' }]);
  assert.deepEqual(t.arrivedSegments().map((s) => s.arrivedAt), [3000, 9000]);
  t.close();
});

test('Stop waits for the last words and hands them over', async () => {
  FakeListen.all = [];
  const clock = { now: 0 };
  const t = transcriber(clock);
  await t.begin(mic);
  const session = FakeListen.all[0]!;
  const { refined } = t.stop(5000, []);
  assert.equal(session.stopped, true);
  session.options.onFinal?.({ utterance: 0, text: 'last thing I said', t0: 4000, t1: 4900 });
  session.done();
  const result = await refined;
  assert.deepEqual(result?.segments.map((s) => s.text), ['last thing I said']);
  assert.equal(result?.source, 'stream');
  t.close();
});

test('Stop with nothing new hands over nothing', async () => {
  FakeListen.all = [];
  const t = transcriber({ now: 0 });
  await t.begin(mic);
  const session = FakeListen.all[0]!;
  session.options.onFinal?.({ utterance: 0, text: 'already in', t0: 0, t1: 500 });
  const { refined } = t.stop(1000, []);
  session.done();
  assert.equal(await refined, null);
  t.close();
});

test('dictation off leaves a note and opens nothing', async () => {
  FakeListen.all = [];
  dictationEnabled = false;
  const notes: string[] = [];
  const t = transcriber({ now: 0 }, notes);
  await t.begin(mic);
  dictationEnabled = true;
  assert.equal(FakeListen.all.length, 0);
  assert.deepEqual(notes, ['No transcript: dictation is off in Settings → Voice']);
  assert.equal(t.source, 'none');
});

test('a listen error is noted once', async () => {
  FakeListen.all = [];
  const notes: string[] = [];
  const t = transcriber({ now: 0 }, notes);
  await t.begin(mic);
  const session = FakeListen.all[0]!;
  session.options.onError?.({ code: 'engine-failed', message: 'the engine stopped' });
  session.options.onError?.({ code: 'engine-failed', message: 'again' });
  assert.deepEqual(notes, ['No transcript: the engine stopped']);
  assert.equal(t.source, 'none');
  t.close();
  assert.equal(session.cancelled, true);
});
