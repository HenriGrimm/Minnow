/**
 * The engine's listen session, driven by a fake voice detector and decoder:
 * partials while someone talks, one final per utterance with word times, in
 * order, and `done` only after the last one.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ListenSession, SAMPLE_RATE, VAD_WINDOW, wordsFromResult } from '../../server/voice/engine/listen-session.js';

/** Speech is any window louder than 0.1; three quiet windows end it. */
class FakeVad {
  constructor() {
    this.fed = 0;
    this.speechStart = -1;
    this.speech = [];
    this.quiet = 0;
    this.segments = [];
  }
  acceptWaveform(window) {
    const loud = window.some((v) => Math.abs(v) > 0.1);
    if (loud) {
      if (this.speechStart < 0) this.speechStart = this.fed;
      this.quiet = 0;
    } else if (this.speechStart >= 0) {
      this.quiet += 1;
    }
    if (this.speechStart >= 0) this.speech.push(window.slice());
    this.fed += window.length;
    if (this.speechStart >= 0 && this.quiet >= 3) this.close();
  }
  close() {
    const length = this.speech.reduce((n, w) => n + w.length, 0);
    const samples = new Float32Array(length);
    let at = 0;
    for (const w of this.speech) { samples.set(w, at); at += w.length; }
    this.segments.push({ start: this.speechStart, samples });
    this.speechStart = -1;
    this.speech = [];
    this.quiet = 0;
  }
  isDetected() { return this.speechStart >= 0; }
  isEmpty() { return this.segments.length === 0; }
  front() { return this.segments[0]; }
  pop() { this.segments.shift(); }
  flush() { if (this.speechStart >= 0) this.close(); }
}

const loud = (ms) => new Float32Array(Math.round((ms / 1000) * SAMPLE_RATE)).fill(0.5);
const quiet = (ms) => new Float32Array(Math.round((ms / 1000) * SAMPLE_RATE));

/** Says one word per 200 ms of audio heard. */
async function decode(samples) {
  const count = Math.max(1, Math.round(samples.length / (SAMPLE_RATE * 0.2)));
  const words = Array.from({ length: count }, (_, i) => `w${i}`);
  return {
    text: words.join(' '),
    tokens: words.flatMap((w) => [` ${w.slice(0, 1)}`, w.slice(1)]),
    timestamps: words.flatMap((_, i) => [i * 0.2, i * 0.2 + 0.1]),
  };
}

function session(options = {}) {
  const events = [];
  const listen = new ListenSession({ vad: new FakeVad(), decode, emit: (e) => events.push(e), words: true, partialEveryMs: 300, ...options });
  return { listen, events };
}

test('word times come from token starts, offset into the session', () => {
  const words = wordsFromResult({ tokens: [' hel', 'lo', ' wor', 'ld', '.'], timestamps: [0, 0.2, 0.5, 0.7, 0.9] }, 1000);
  assert.deepEqual(words, [{ t: 1000, w: 'hello' }, { t: 1500, w: 'world.' }]);
});

/** Audio arrives in 20 ms frames, as it does from the page. */
async function play(listen, samples) {
  const frame = SAMPLE_RATE / 50;
  for (let at = 0; at < samples.length; at += frame) {
    listen.accept(samples.subarray(at, at + frame));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('one utterance: partials while talking, then a final with word times, then done', async () => {
  const { listen, events } = session();
  await play(listen, quiet(300));
  await play(listen, loud(1000));
  await play(listen, quiet(300));
  await listen.stop();
  const types = events.map((e) => e.type);
  assert.ok(types.includes('partial'), 'words appear before the pause');
  assert.deepEqual(types.slice(-2), ['final', 'done']);
  const final = events.find((e) => e.type === 'final');
  assert.equal(final.utterance, 0);
  assert.ok(Math.abs(final.t0 - 300) <= (VAD_WINDOW / SAMPLE_RATE) * 1000, `t0 ${final.t0}`);
  assert.ok(final.t1 > final.t0 + 900);
  assert.equal(final.words[0].t, final.t0, 'the first word starts where the utterance does');
  for (const partial of events.filter((e) => e.type === 'partial')) assert.equal(partial.utterance, 0);
});

test('two utterances come back in order with their own ids', async () => {
  const { listen, events } = session();
  listen.accept(loud(600));
  listen.accept(quiet(400));
  listen.accept(loud(600));
  await listen.stop();
  const finals = events.filter((e) => e.type === 'final');
  assert.deepEqual(finals.map((e) => e.utterance), [0, 1]);
  assert.ok(finals[1].t0 >= finals[0].t1);
  assert.equal(events.at(-1).type, 'done');
});

test('silence alone gives only done', async () => {
  const { listen, events } = session();
  listen.accept(quiet(2000));
  await listen.stop();
  assert.deepEqual(events.map((e) => e.type), ['done']);
});

test('with no decoder the session hands back speech segments (provider dictation)', async () => {
  const { listen, events } = session({ decode: null });
  listen.accept(loud(500));
  await listen.stop();
  const segment = events.find((e) => e.type === 'segment');
  assert.ok(segment);
  assert.ok(segment.samples.length >= SAMPLE_RATE * 0.5);
  assert.equal(events.at(-1).type, 'done');
});

test('cancel drops everything still to come', async () => {
  const { listen, events } = session();
  listen.accept(loud(800));
  listen.cancel();
  listen.accept(quiet(400));
  await listen.stop();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(events.some((e) => e.type === 'final' || e.type === 'done'), false);
});
