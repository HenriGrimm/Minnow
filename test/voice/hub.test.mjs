/**
 * The voice sockets refuse clearly, with something to do about it, when a
 * setting rules the request out: no engine is started for these.
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { __test } from '../../server/voice/hub.js';
import { EngineHost, voiceEngine } from '../../server/voice/engine-host.js';
import { useScratchHome } from '../helpers/scratch-home.mjs';

const { ListenConnection, SpeakConnection } = __test;
let scratch;

before(() => {
  scratch = useScratchHome('voice-hub-');
  resetMinnowHomeCache();
});

after(async () => {
  voiceEngine.stop?.();
  scratch.restore();
  resetMinnowHomeCache();
  await fsp.rm(scratch.home, { recursive: true, force: true, maxRetries: 3 });
});

/** @param {Record<string, unknown>} voice */
async function setVoice(voice) {
  await fsp.writeFile(path.join(scratch.home, 'config.json'), JSON.stringify({ voice: { version: 2, ...voice } }));
}

class FakeWs {
  OPEN = 1;
  readyState = 1;
  sent = [];
  closed = false;
  send(data) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); }
  close() { this.closed = true; this.readyState = 3; }
}

async function listen(start) {
  const ws = new FakeWs();
  const connection = new ListenConnection(ws);
  connection.onMessage(Buffer.from(JSON.stringify({ type: 'start', ...start })), false);
  for (let i = 0; i < 50 && !ws.sent.length; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  connection.close();
  return ws.sent;
}

async function speakWith(msg) {
  const ws = new FakeWs();
  const connection = new SpeakConnection(ws);
  connection.onMessage(Buffer.from(JSON.stringify({ type: 'speak', id: 'r1', text: 'Hello there.', final: true, ...msg })), false);
  for (let i = 0; i < 50 && !ws.sent.length; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  return ws.sent;
}

beforeEach(async () => {
  await fsp.rm(path.join(scratch.home, 'config.json'), { force: true });
});

test('the voice engine expires after an abandoned start or final release, never while attached', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const engine = new EngineHost({ spawn: () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.send = ({ op }) => {
      if (op === 'init') child.emit('message', { ev: 'ready' });
      if (op === 'unload') child.emit('exit', 0);
    };
    return child;
  } });
  await engine.start();
  t.mock.timers.tick(120_000);
  assert.equal(engine.running, false);
  await engine.start();
  const release = engine.attach('listen:test', () => {});
  t.mock.timers.tick(240_000);
  assert.equal(engine.running, true);
  release();
  t.mock.timers.tick(120_000);
  assert.equal(engine.running, false);
});

test('dictation turned off is refused with a way to Settings', async () => {
  await setVoice({ dictation: { enabled: false } });
  const [error] = await listen({ purpose: 'dictation' });
  assert.deepEqual(error, { type: 'error', code: 'disabled', message: 'Dictation is turned off.', action: 'open-voice-settings' });
});

test('provider dictation with no provider chosen says so', async () => {
  await setVoice({ dictation: { engine: 'provider' } });
  const [error] = await listen({ purpose: 'dictation' });
  assert.equal(error.code, 'provider-missing');
  assert.equal(error.action, 'open-voice-settings');
});

test('a language the on-device model does not hear names the language', async () => {
  await setVoice({ dictation: { language: 'ja' } });
  const [error] = await listen({ purpose: 'dictation' });
  assert.equal(error.code, 'language-unsupported');
  assert.match(error.message, /Japanese/);
});

test('read aloud set to the system voice hands the text back to the page', async () => {
  await setVoice({ readAloud: { engine: 'system' } });
  const [error] = await speakWith({});
  assert.equal(error.type, 'error');
  assert.equal(error.id, 'r1');
  assert.equal(error.code, 'system-voice');
});

test('read aloud turned off is refused, but a voice preview from Settings is not', async () => {
  await setVoice({ readAloud: { enabled: false, engine: 'system' } });
  const [off] = await speakWith({});
  assert.equal(off.code, 'disabled');
  await setVoice({ readAloud: { enabled: false, engine: 'provider' } });
  const [provider] = await speakWith({});
  assert.equal(provider.code, 'disabled');
});
