/**
 * fluid_rewatch / fluid_events: chat scoping, time parsing, frame choice and
 * the image attachments the runner turns into a follow-up message. Also pins
 * how the tools are wired: catalog, handlers, permissions, lazy families.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-fluid-tools-'));
process.env.MINNOW_HOME = home;

const store = await import('../../server/fluid/store.js');
const { parseClipTime, spreadFrames, toolFluidEvents, toolFluidRewatch } = await import('../../server/fluid/tools.js');

const SOURCE = { kind: 'preview', label: 'Preview', width: 1280, height: 800 };
const jpeg = seed => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.createHash('sha256').update(seed).digest()]);
const CHAT = { activityChatId: 'chat-1' };
let clipId;

before(async () => {
  store.setFluidChatLookup(async chatId => chatId === 'chat-1' || chatId === 'chat-2');
  ({ clipId } = await store.createClip({ chatId: 'chat-1', source: SOURCE, detail: 'standard' }));
  const candidates = [0, 1200, 4300].map(t => ({ t, w: 1280, h: 800, reasons: t ? ['click'] : ['start'], change: 0.1 }));
  const lowres = Array.from({ length: 25 }, (_, i) => ({ t: i * 250, w: 448, h: 280, change: 0.05 }));
  for (const frame of candidates) await store.writeFrame(clipId, 'frame', frame.t, jpeg(`frame-${frame.t}`));
  for (const frame of lowres) await store.writeFrame(clipId, 'lowres', frame.t, jpeg(`low-${frame.t}`));
  await store.patchClip(clipId, {
    state: 'ready',
    durationMs: 6000,
    candidates,
    lowres,
    segments: [{ from: 900, to: 2600, text: 'it jumps when I press save' }],
    events: [
      { t: 1150, kind: 'click', x: 0.5, y: 0.5, button: 'left', target: { role: 'button', name: 'Save' } },
      { t: 1400, kind: 'console', level: 'error', text: 'TypeError: cannot read x of undefined' },
      { t: 5200, kind: 'navigate', url: 'http://localhost:5173/done?token=secret' },
    ],
  });
});

after(() => {
  store.setFluidChatLookup(null);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('fluid tools', () => {
  test('parseClipTime reads m:ss, h:mm:ss, seconds and "Ns"', () => {
    assert.equal(parseClipTime('0:04.2'), 4200);
    assert.equal(parseClipTime('1:05'), 65_000);
    assert.equal(parseClipTime('1:00:00'), 3_600_000);
    assert.equal(parseClipTime('4.25'), 4250);
    assert.equal(parseClipTime('3s'), 3000);
    assert.equal(parseClipTime(2.5), 2500);
    assert.equal(parseClipTime('0:75'), null);
    assert.equal(parseClipTime('-1'), null);
    assert.equal(parseClipTime('soon'), null);
    assert.equal(parseClipTime(undefined), null);
  });

  test('spreadFrames picks evenly across the stretch without repeats', () => {
    const frames = Array.from({ length: 20 }, (_, i) => ({ t: i * 100 }));
    assert.deepEqual(spreadFrames(frames, 0, 1900, 4).map(f => f.t), [0, 600, 1300, 1900]);
    assert.deepEqual(spreadFrames(frames, 250, 450, 8).map(f => f.t), [300, 400]);
    assert.deepEqual(spreadFrames(frames, 5000, 6000, 4), []);
  });

  test('a moment returns the settled sharp frame with nearby words and events', async () => {
    const out = await toolFluidRewatch({ clip: clipId, from: '0:01.3' }, CHAT);
    assert.equal(out.attachments.length, 1);
    const [image] = out.attachments;
    assert.equal(image.type, 'image');
    assert.equal(image.mime, 'image/jpeg');
    assert.equal(image.url, `/api/fluid/clips/${clipId}/frames/1200?kind=frame`);
    assert.equal(image.dataUrl, `data:image/jpeg;base64,${jpeg('frame-1200').toString('base64')}`);
    assert.match(out.result, /1 sharp frame at 0:01\.2/);
    assert.match(out.result, /said: "it jumps when I press save"/);
    assert.match(out.result, /click button "Save"/);
    assert.match(out.result, /TypeError/);
    assert.doesNotMatch(out.result, /navigated/);
  });

  test('a frame up to 300 ms after the moment still counts as showing it', async () => {
    const out = await toolFluidRewatch({ clip: clipId, from: '0:04.0' }, CHAT);
    assert.match(out.attachments[0].url, /frames\/4300\?kind=frame/);
    const before = await toolFluidRewatch({ clip: clipId, from: '0:03.9' }, CHAT);
    assert.match(before.attachments[0].url, /frames\/1200\?kind=frame/);
  });

  test('size low returns the nearest low-res frame', async () => {
    const out = await toolFluidRewatch({ clip: clipId, from: 2.1, size: 'low' }, CHAT);
    assert.equal(out.attachments[0].url, `/api/fluid/clips/${clipId}/frames/2000?kind=lowres`);
  });

  test('a stretch returns at most 12 low-res frames at no more than 4 per second', async () => {
    // These fixture bytes are not decodable images, so no sheet is made: the frames come back one by one.
    const long = await toolFluidRewatch({ clip: clipId, from: '0:00', to: '0:06' }, CHAT);
    assert.ok(long.attachments.length <= 12 && long.attachments.length >= 8, String(long.attachments.length));
    assert.ok(long.attachments.every(a => a.url.endsWith('?kind=lowres')));
    assert.match(long.result, /\d+ low-res frames, in order: 1\) 0:00\.0/);

    const short = await toolFluidRewatch({ clip: clipId, from: '0:01', to: '0:01.5', fps: 10 }, CHAT);
    assert.equal(short.attachments.length, 3, '0.5 s at 4 fps, both ends included');

    const slow = await toolFluidRewatch({ clip: clipId, from: '0:00', to: '0:04', fps: 0.5 }, CHAT);
    assert.equal(slow.attachments.length, 3);
  });

  test('times past the end clamp to the clip; a reversed range is an error', async () => {
    const out = await toolFluidRewatch({ clip: clipId, from: '9:00' }, CHAT);
    assert.match(out.attachments[0].url, /frames\/4300/);
    await assert.rejects(toolFluidRewatch({ clip: clipId, from: '0:03', to: '0:02' }, CHAT), /later than from/);
    await assert.rejects(toolFluidRewatch({ clip: clipId, from: 'later' }, CHAT), /from must be/);
    await assert.rejects(toolFluidRewatch({ clip: clipId }, CHAT), /from must be/);
  });

  test('a clip from another chat reads exactly like a missing one', async () => {
    const elsewhere = await toolFluidRewatch({ clip: clipId, from: 0 }, { activityChatId: 'chat-2' }).catch(error => error.message);
    const missing = await toolFluidRewatch({ clip: 'c_000000000000', from: 0 }, { activityChatId: 'chat-2' }).catch(error => error.message);
    assert.equal(elsewhere, `No recording ${clipId} in this chat.`);
    assert.equal(missing, 'No recording c_000000000000 in this chat.');
    await assert.rejects(toolFluidRewatch({ clip: clipId, from: 0 }, {}), /inside the chat/);
    await assert.rejects(toolFluidRewatch({ clip: '../../etc', from: 0 }, CHAT), /recording id/);
  });

  test('missing frame files leave a text answer and no attachments', async () => {
    const { clipId: bare } = await store.createClip({ chatId: 'chat-1', source: SOURCE, detail: 'glance' });
    await store.patchClip(bare, { state: 'ready', durationMs: 2000, candidates: [{ t: 0, w: 10, h: 10, reasons: ['start'], change: 0 }] });
    const out = await toolFluidRewatch({ clip: bare, from: 0 }, CHAT);
    assert.equal(out.attachments, undefined);
    assert.match(out.result, /No frames are stored/);
  });

  test('fluid_events lists words and events in order, for a range or the whole clip', async () => {
    const all = await toolFluidEvents({ clip: clipId }, CHAT);
    const lines = all.split('\n');
    assert.match(lines[0], new RegExp(`Recording ${clipId} \\(Preview · 0:06\\), 0:00\\.0–0:06\\.0:`));
    assert.match(lines[1], /^0:00\.9–0:02\.6 said:/);
    assert.match(lines[2], /^0:01\.2 click button "Save"/);
    assert.match(lines[3], /^0:01\.4 console error: TypeError/);
    assert.match(lines[4], /^0:05\.2 navigated to http:\/\/localhost:5173\/done$/, 'query strings are stripped');

    const later = await toolFluidEvents({ clip: clipId, from: '0:05' }, CHAT);
    assert.equal(later.split('\n').length, 2);
    const none = await toolFluidEvents({ clip: clipId, from: '0:03', to: '0:04' }, CHAT);
    assert.match(none, /No words or events in this range/);
    await assert.rejects(toolFluidEvents({ clip: clipId, from: '0:04', to: '0:03' }, CHAT), /earlier than from/);
  });
});

describe('fluid tool wiring', () => {
  test('both tools are catalogued, server-handled, no-effect and in a lazy family', async () => {
    const { BUILT_IN_TOOLS } = await import('../../server/tools/builtin-catalog.js');
    const { isServerToolAvailable } = await import('../../server/runtime/tools-middleware.js');
    const { ALL_TOOL_IDS } = await import('../../server/config/tool-ids.js');
    const { classifyToolCall, decidePermission } = await import('../../src/lib/permissions.mjs');
    const lazy = await import('../../server/runner/lazy-tools.js');
    for (const id of ['fluid_rewatch', 'fluid_events']) {
      const entry = BUILT_IN_TOOLS.find(tool => tool.id === id);
      assert.ok(entry, `${id} is in the catalog`);
      assert.equal(entry.serverRequired, true);
      assert.match(entry.definition.function.description, /this chat/);
      assert.ok(entry.definition.function.parameters.required.includes('clip'));
      assert.equal(isServerToolAvailable(id), true);
      assert.ok(ALL_TOOL_IDS.includes(id));
      assert.equal(lazy.CORE_TOOL_NAMES.includes(id), false, 'not in the cached core list');
      const action = classifyToolCall(id, { clip: 'c_000000000000', from: '0:01' });
      assert.equal(action.kind, 'none');
      for (const level of ['manual', 'auto', 'full']) {
        assert.equal(decidePermission(level, action).decision, 'allow', `${id} allowed at ${level}`);
      }
      for (const clamp of ['read-only', 'plans']) {
        assert.equal(decidePermission('manual', action, { clamp }).decision, 'allow', `${id} allowed under the ${clamp} clamp`);
      }
    }
    const index = lazy.buildCapabilityIndex(['fluid_rewatch', 'fluid_events']);
    assert.match(index, /fluid \(recordings the user showed you\)/);
  });
});
