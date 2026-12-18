/**
 * Fluid recordings in the chat send path and in model requests: the command
 * contract, admission against the clip store, and projection of a frozen
 * storyboard into interleaved content parts.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-fluid-projection-'));
process.env.MINNOW_HOME = home;

const store = await import('../../server/fluid/store.js');
const { admitFluidRefs, messageWithFluid } = await import('../../server/fluid/send.js');
const { appendFluidParts, fluidRefsOf, fluidRefsTranscript, forgetFluidClip } = await import('../../server/fluid/projection.js');
const { projectUserContent } = await import('../../server/runner/user-content.js');
const { validateChatCommand } = await import('../../server/chats/contracts.js');

const SOURCE = { kind: 'preview', label: 'Preview', detail: 'localhost:5173/settings', width: 1280, height: 800 };
const jpeg = seed => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.createHash('sha256').update(seed).digest(), Buffer.alloc(32)]);

/** A stopped clip in `chatId` with a frozen storyboard: one keyframe, speech, one motion sheet and a click. */
async function frozenClip(chatId, seed = 'a') {
  const clip = await store.createClip({ chatId, source: SOURCE, detail: 'standard' });
  await store.patchClip(clip.clipId, { state: 'ready', durationMs: 4200 });
  const key = jpeg(`${seed}-key`), sheet = jpeg(`${seed}-sheet`);
  const keyId = store.assetIdFor(key), sheetId = store.assetIdFor(sheet);
  await store.writeAsset(clip.clipId, keyId, key);
  await store.writeAsset(clip.clipId, sheetId, sheet);
  const { hash } = await store.writeStoryboard(clip.clipId, {
    version: 1, clipId: clip.clipId, source: SOURCE, durationMs: 4200, detail: 'standard',
    items: [
      { type: 'keyframe', t: 0, asset: keyId, w: 1024, h: 640, reasons: ['start'] },
      { type: 'speech', from: 100, to: 2000, text: 'when I click save here' },
      { type: 'event', t: 1200, text: 'click button "Save" [1]' },
      { type: 'motion', from: 1500, to: 2500, asset: sheetId, w: 768, h: 160, tiles: [1500, 1750, 2000] },
    ],
    motionMs: 1000, eventsTruncated: 0,
  });
  return { clipId: clip.clipId, hash, keyId, sheetId };
}

const sendCommand = extra => ({
  version: 1, commandId: 'command-1', chatId: 'chat-a', kind: 'send', mode: 'auto', requestedAt: 1,
  provenance: { version: 1, actor: 'human', source: 'composer', kind: 'human_message', causalRootId: 'command-1', commandId: 'command-1' },
  message: 'look', ...extra,
});

before(() => store.setFluidChatLookup(async chatId => chatId === 'chat-a' || chatId === 'chat-b'));
after(() => {
  store.setFluidChatLookup(null);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('fluid command contract', () => {
  const ref = { clipId: 'c_0123456789ab', storyboard: '0123456789abcdef01234567' };

  test('send and steer accept up to three recordings', () => {
    const parsed = validateChatCommand(sendCommand({ fluid: [ref] }));
    assert.equal(parsed.ok, true, JSON.stringify(parsed.error));
    assert.deepEqual(parsed.value.fluid, [ref]);
    const four = ['0', '1', '2', '3'].map(n => ({ clipId: `c_${n.repeat(12)}`, storyboard: ref.storyboard }));
    assert.equal(validateChatCommand(sendCommand({ fluid: four })).ok, false);
    assert.equal(validateChatCommand(sendCommand({ fluid: [ref, ref] })).ok, false);
    assert.equal(validateChatCommand(sendCommand({ fluid: [{ ...ref, clipId: '../etc' }] })).ok, false);
    assert.equal(validateChatCommand(sendCommand({ fluid: [{ ...ref, storyboard: 'ABC' }] })).ok, false);
    assert.equal(validateChatCommand(sendCommand({ fluid: [{ ...ref, extra: 1 }] })).ok, false);
  });

  test('other command kinds refuse recordings', () => {
    const stop = sendCommand({ kind: 'stop', scope: 'turn', fluid: [ref] });
    delete stop.mode; delete stop.message;
    assert.equal(validateChatCommand(stop).ok, false);
  });
});

describe('fluid admission', () => {
  test('admits a frozen clip of the same chat with its cost and a placeholder', async () => {
    const { clipId, hash } = await frozenClip('chat-a');
    const admitted = admitFluidRefs([{ clipId, storyboard: hash }], 'chat-a');
    assert.equal(admitted.refs.length, 1);
    assert.equal(admitted.refs[0].clipId, clipId);
    assert.ok(admitted.refs[0].tokens > 85, 'two images and some text cost more than one minimum image');
    assert.deepEqual(admitted.placeholders, ['[recording: Preview · 0:04]']);
    assert.equal(messageWithFluid('  ', admitted.placeholders), '[recording: Preview · 0:04]');
    assert.equal(messageWithFluid('why does this fail?', admitted.placeholders), 'why does this fail?\n[recording: Preview · 0:04]');
  });

  test('refuses a clip of another chat, a missing clip and an unfrozen storyboard', async () => {
    const { clipId, hash } = await frozenClip('chat-b', 'b');
    assert.throws(() => admitFluidRefs([{ clipId, storyboard: hash }], 'chat-a'), { code: 'policy_denied' });
    assert.throws(() => admitFluidRefs([{ clipId: 'c_ffffffffffff', storyboard: hash }], 'chat-b'), { code: 'invalid_request' });
    assert.throws(() => admitFluidRefs([{ clipId, storyboard: 'f'.repeat(24) }], 'chat-b'), { code: 'invalid_request' });
  });
});

describe('fluid projection', () => {
  test('expands a recording into text and images in time order, without its placeholder', async () => {
    const { clipId, hash, keyId, sheetId } = await frozenClip('chat-a', 'p');
    const row = { role: 'user', content: 'why does save fail?\n[recording: Preview · 0:04]', fluid: [{ clipId, storyboard: hash, tokens: 400 }] };
    const projected = projectUserContent(row, { vision: true });
    assert.equal(Object.hasOwn(projected, 'fluid'), false, 'the ref never reaches the provider');
    assert.ok(Array.isArray(projected.content));
    const parts = projected.content;
    assert.equal(parts[0].type, 'text');
    assert.equal(parts[0].text, 'why does save fail?');
    const kinds = parts.map(part => part.type);
    assert.deepEqual(kinds.filter(kind => kind === 'image_url').length, 2);
    const images = parts.filter(part => part.type === 'image_url').map(part => part.image_url.url);
    assert.ok(images.every(url => url.startsWith('data:image/jpeg;base64,')));
    const text = parts.filter(part => part.type === 'text').map(part => part.text).join('\n');
    assert.match(text, new RegExp(`Screen recording ${clipId}`));
    assert.match(text, /when I click save here/);
    assert.match(text, /click button "Save" \[1\]/);
    assert.doesNotMatch(text, /\[recording:/);
    // Byte-identical on the next turn, so the provider's prompt cache holds.
    assert.deepEqual(projectUserContent(row, { vision: true }).content, parts);
    assert.ok(keyId && sheetId);
  });

  test('a text-only model gets one string with the words and events', async () => {
    const { clipId, hash } = await frozenClip('chat-a', 't');
    const projected = projectUserContent({ role: 'user', content: '[recording: Preview · 0:04]', fluid: [{ clipId, storyboard: hash }] }, { vision: false });
    assert.equal(typeof projected.content, 'string');
    assert.match(projected.content, /when I click save here/);
    assert.match(projected.content, /fluid_events/);
    assert.doesNotMatch(projected.content, /data:image/);
  });

  test('a deleted recording leaves a short note, never an error', async () => {
    const { clipId, hash } = await frozenClip('chat-a', 'd');
    await store.deleteClip(clipId, { force: true });
    forgetFluidClip(clipId);
    const content = appendFluidParts('see this\n[recording: Preview · 0:04]', [{ clipId, storyboard: hash }], { vision: true });
    assert.equal(content, `see this\n\nScreen recording ${clipId} is no longer available.`);
  });

  test('refs are filtered to three well-formed, distinct clips', () => {
    const good = n => ({ clipId: `c_${String(n).repeat(12)}`, storyboard: 'a'.repeat(24) });
    assert.deepEqual(fluidRefsOf([good(1), good(1), { clipId: 'x' }, good(2), good(3), good(4)]), [good(1), good(2), good(3)]);
    assert.deepEqual(fluidRefsOf('nope'), []);
  });

  test('the transcript keeps words and events for compaction', async () => {
    const { clipId, hash } = await frozenClip('chat-a', 'x');
    const text = fluidRefsTranscript([{ clipId, storyboard: hash }]);
    assert.match(text, /Screen recording c_[a-f0-9]{12} \(Preview; rewatch with fluid_rewatch\)/);
    assert.match(text, /when I click save here/);
  });

  test('rows without recordings are untouched', () => {
    const row = { role: 'user', content: 'hi' };
    assert.equal(projectUserContent(row), row);
  });
});

describe('fluid on CLI providers', () => {
  const image = { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } };
  const label = n => ({ type: 'text', text: `keyframe ${n}` });

  test('the Claude CLI keeps the newest 12 images and notes the rest', async () => {
    const { buildAgentCliPrompt, keepNewestImages } = await import('../../server/generations/agent-cli/prompt.js');
    const parts = Array.from({ length: 15 }, (_, n) => [label(n), image]).flat();
    const kept = keepNewestImages([{ role: 'user', content: parts }], 12);
    const texts = kept[0].content.filter(part => part.type === 'text').map(part => part.text);
    assert.equal(kept[0].content.filter(part => part.type === 'image_url').length, 12);
    assert.equal(texts.filter(text => text.startsWith('[Earlier image left out')).length, 3);
    assert.equal(texts[1], '[Earlier image left out: this provider takes at most 12 images per request.]', 'the oldest go first, labels stay');
    const built = buildAgentCliPrompt({ messages: [{ role: 'user', content: parts }] }, 'claude');
    assert.equal(built.images.length, 12);
  });

  test('Codex keeps the newest 12 images of a single turn instead of failing', async () => {
    const { prepareConversation } = await import('../../server/generations/codex-app-server/conversation.js');
    const parts = Array.from({ length: 15 }, (_, n) => [label(n), image]).flat();
    const prepared = prepareConversation({ model: 'gpt', messages: [{ role: 'user', content: parts }] }, 'identity');
    const images = prepared.messages.flatMap(row => Array.isArray(row.content) ? row.content : []).filter(part => part.type === 'image_url');
    assert.equal(images.length, 12);
  });
});
