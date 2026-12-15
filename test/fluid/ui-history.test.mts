import '../tools/install-dom-before-imports.mts';
import { SOURCES, installFluidGlobals, previewChoice } from './ui-fixtures.mts';
installFluidGlobals();

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { FluidStoryboard } from '../../src/lib/fluid-storyboard.mjs';
import { FLUID_CHOICE_LIMIT, FLUID_CHOICE_STORAGE_KEY, readFluidChoice, readLastFluidChoice, saveFluidChoice } from '../../src/fluid/ui/choice-store.ts';
import { isFluidShortcut } from '../../src/fluid/ui/hooks.ts';
import { stripFluidPlaceholders } from '../../src/fluid/ui/history-mount.ts';
import { parseFluidTimestamp } from '../../src/fluid/ui/history.ts';
import { fluidTokensPerMinute, resolveFluidSource } from '../../src/fluid/ui/sources.ts';
import { formatFluidTokens } from '../../src/fluid/ui/format.ts';
import { renderUserMessageBubble } from '../../src/ui/user-message-bubble.ts';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  localStorage.removeItem(FLUID_CHOICE_STORAGE_KEY);
  document.body.innerHTML = '';
});

// ── Pure helpers ────────────────────────────────────────────────────────────

test('a remembered source is found again after its desktop id changes', () => {
  const window = previewChoice({ source: { kind: 'window', id: 'window:9', name: 'Figma' }, label: 'Figma' });
  assert.deepEqual(resolveFluidSource(window, SOURCES)?.source, { kind: 'window', id: 'window:1', name: 'Figma' });
  const gone = previewChoice({ source: { kind: 'window', id: 'window:9', name: 'Notes' }, label: 'Notes' });
  assert.equal(resolveFluidSource(gone, SOURCES), null);

  const screen = previewChoice({ source: { kind: 'screen', id: 'screen:7', displayId: '1' }, label: 'Display 1' });
  assert.deepEqual(resolveFluidSource(screen, SOURCES)?.source, { kind: 'screen', id: 'screen:0', displayId: '1' });

  const region = previewChoice({ source: { kind: 'region', screenId: 'screen:7', displayId: '1', rect: { x: 10, y: 20, width: 300, height: 200 } } });
  assert.deepEqual(resolveFluidSource(region, SOURCES)?.source, { kind: 'region', screenId: 'screen:0', displayId: '1', rect: { x: 10, y: 20, width: 300, height: 200 } });
  const lostRegion = previewChoice({ source: { kind: 'region', screenId: 'screen:7', displayId: '9', rect: { x: 0, y: 0, width: 1, height: 1 } } });
  assert.equal(resolveFluidSource(lostRegion, SOURCES), null);

  const otherTab = previewChoice({ source: { kind: 'preview', instanceId: 'i1', tabId: 'gone' } });
  assert.deepEqual(resolveFluidSource(otherTab, SOURCES)?.source, { kind: 'preview', instanceId: 'i1', tabId: 't1' }, 'the one tab left in that preview');
  const tab = previewChoice({ source: { kind: 'tab' }, label: 'Shared screen' });
  assert.equal(resolveFluidSource(tab, SOURCES), tab);
});

test('choices are remembered per chat, newest 200 kept', () => {
  saveFluidChoice('a', previewChoice({ quality: 'glance' }), 1);
  saveFluidChoice('b', previewChoice({ quality: 'detailed' }), 2);
  assert.equal(readFluidChoice('a')?.quality, 'glance');
  assert.equal(readFluidChoice('b')?.quality, 'detailed');
  assert.equal(readLastFluidChoice()?.quality, 'detailed');
  for (let i = 0; i < FLUID_CHOICE_LIMIT; i++) saveFluidChoice(`c${i}`, previewChoice(), 10 + i);
  assert.equal(readFluidChoice('a'), null, 'the oldest chat is dropped');
  assert.equal(readFluidChoice(`c${FLUID_CHOICE_LIMIT - 1}`)?.label, 'Preview');
  localStorage.setItem(FLUID_CHOICE_STORAGE_KEY, '{"version":1,"chats":{"x":{"at":1,"choice":{"source":{"kind":"nope"}}}}}');
  assert.equal(readFluidChoice('x'), null, 'malformed rows are ignored');
  localStorage.setItem(FLUID_CHOICE_STORAGE_KEY, 'not json');
  assert.equal(readFluidChoice('x'), null);
});

test('the shortcut is Ctrl+Alt+R or Cmd+Option+R, never with Shift', () => {
  const key = (init: Partial<KeyboardEvent>) => ({ key: 'r', code: 'KeyR', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...init });
  assert.equal(isFluidShortcut(key({ ctrlKey: true, altKey: true }), false), true);
  assert.equal(isFluidShortcut(key({ metaKey: true, altKey: true, key: '®' }), true), true, 'Option changes the key on a Mac');
  assert.equal(isFluidShortcut(key({ ctrlKey: true, altKey: true, key: '®' }), false), false, 'AltGr letters elsewhere are not R');
  assert.equal(isFluidShortcut(key({ ctrlKey: true, altKey: true, shiftKey: true }), false), false);
  assert.equal(isFluidShortcut(key({ ctrlKey: true }), false), false, 'Ctrl+R stays reload');
  assert.equal(isFluidShortcut(key({ ctrlKey: true, metaKey: true, altKey: true }), false), false);
});

test('placeholders leave the prose; timestamps parse with tenths', () => {
  assert.equal(stripFluidPlaceholders('why does this jump?\n\n[recording: Preview · 0:04]'), 'why does this jump?');
  assert.equal(stripFluidPlaceholders('[recording: Figma · 1:20]\n[recording: Display 1 · 0:09]'), '');
  assert.equal(stripFluidPlaceholders('a [recording] stays'), 'a [recording] stays');
  assert.equal(parseFluidTimestamp('0:04.2'), 4200);
  assert.equal(parseFluidTimestamp('1:05'), 65_000);
  assert.ok(Number.isNaN(parseFluidTimestamp('1:75')));
});

test('estimates read as rounded tokens; a glance minute costs less than a detailed one', () => {
  assert.equal(formatFluidTokens(0), '0 tokens');
  assert.equal(formatFluidTokens(3), '≈ 10 tokens');
  assert.equal(formatFluidTokens(874), '≈ 870 tokens');
  assert.equal(formatFluidTokens(12_340), '≈ 12.3k tokens');
  assert.ok(fluidTokensPerMinute('glance') < fluidTokensPerMinute('standard'));
  assert.ok(fluidTokensPerMinute('standard') < fluidTokensPerMinute('detailed'));
});

// ── History bubble and timestamp chips ──────────────────────────────────────

const CLIP = 'c_history00001';
const HASH = 'feedfacefeedfacefeedface';
const STORYBOARD: FluidStoryboard = {
  version: 1,
  clipId: CLIP,
  source: { kind: 'preview', label: 'Preview', width: 1280, height: 800 },
  durationMs: 4200,
  detail: 'standard',
  items: [
    { type: 'keyframe', t: 0, asset: 'k0', w: 1024, h: 640, reasons: ['start'] },
    { type: 'speech', from: 200, to: 1400, text: 'this menu is wrong' },
    { type: 'keyframe', t: 1500, asset: 'k1', w: 1024, h: 640, reasons: ['click'] },
    { type: 'motion', from: 2000, to: 3000, asset: 'm0', w: 776, h: 160, tiles: [2000, 2500, 3000] },
    { type: 'event', t: 2100, text: 'click button Open' },
    { type: 'keyframe', t: 4200, asset: 'k2', w: 1024, h: 640, reasons: ['end'] },
  ],
  motionMs: 1000,
  eventsTruncated: 0,
};

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await delay(10);
  assert.ok(check(), label);
}

test('a sent clip renders in the bubble and later replies get timestamp chips', async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (url: string) => {
    requests.push(String(url));
    if (String(url).includes(`/storyboards/${HASH}`)) return Response.json({ storyboard: STORYBOARD });
    if (String(url).endsWith(`/clips/${CLIP}`)) return Response.json({ clip: { video: { mime: 'video/webm', bytes: 10 } } });
    return new Response('', { status: 404 });
  }) as typeof fetch;

  document.body.innerHTML = '<div id="chatArea"><div class="msg user"><div class="msg-label">You</div><div class="msg-bubble"></div></div></div>';
  const area = document.getElementById('chatArea')!;
  const bubble = area.querySelector<HTMLDivElement>('.msg-bubble')!;
  renderUserMessageBubble(bubble, 'why does this jump?\n\n[recording: Preview · 0:04]', { fluid: [{ clipId: CLIP, storyboard: HASH }] });
  assert.ok(bubble.querySelector('.fluid-h-clip--loading'), 'space is reserved at once');
  assert.ok(!(bubble.textContent ?? '').includes('[recording:'));
  assert.match(bubble.textContent ?? '', /why does this jump\?/);

  await waitFor(() => Boolean(bubble.querySelector('.fluid-h-clip[data-duration-ms]')), 'the clip hydrates');
  assert.equal(bubble.querySelectorAll('.fluid-h-film .fluid-th').length, 4, 'three keyframes and one motion sheet');
  assert.equal(bubble.querySelector('.fluid-h-clip__said')?.textContent, 'this menu is wrong');
  assert.match(bubble.querySelector('.fluid-h-film img')?.getAttribute('src') ?? '', new RegExp(`/api/fluid/clips/${CLIP}/assets/k0`));
  await waitFor(() => bubble.querySelector<HTMLButtonElement>('.fluid-card__play')?.hidden === false, 'play shows once the manifest has a video');

  area.insertAdjacentHTML('beforeend', '<div class="msg assistant" data-stream-phase="done"><div class="msg-bubble"><p>At 0:01.5 you open it and by 0:02.5 it jumps. Not 12:30:45, not <code>0:03</code>, not 9:59.</p></div></div>');
  await waitFor(() => area.querySelectorAll('.msg.assistant .fluid-ts').length > 0, 'chips appear on the finished reply');
  const chips = [...area.querySelectorAll<HTMLElement>('.msg.assistant .fluid-ts')];
  assert.deepEqual(chips.map((chip) => chip.textContent), ['0:01.5', '0:02.5']);
  assert.equal(chips[1]!.dataset.kind, 'motion');
  assert.equal(area.querySelector('.msg.assistant code')?.textContent, '0:03');

  chips[0]!.click();
  assert.equal(bubble.querySelector<HTMLElement>('.fluid-th.is-hl')?.dataset.t, '1500');
  assert.equal(bubble.querySelector<HTMLVideoElement>('video.fluid-card__player')?.hidden, false, 'the player opens at that moment');
  chips[1]!.click();
  assert.equal(bubble.querySelector<HTMLElement>('.fluid-th.is-hl')?.dataset.a, '2000');
});

test('a reply that is still streaming waits for its chips', async () => {
  globalThis.fetch = (async (url: string) => (String(url).includes('/storyboards/')
    ? Response.json(STORYBOARD)
    : Response.json({}))) as typeof fetch;
  document.body.innerHTML = '<div id="chatArea"><div class="msg user"><div class="msg-bubble"></div></div><div class="msg assistant" data-stream-phase="prose"><div class="msg-bubble"><p>see 0:01</p></div></div></div>';
  const area = document.getElementById('chatArea')!;
  renderUserMessageBubble(area.querySelector<HTMLDivElement>('.msg.user .msg-bubble')!, '[recording: Preview · 0:04]', { fluid: [{ clipId: CLIP, storyboard: HASH }] });
  await waitFor(() => Boolean(area.querySelector('.fluid-h-clip[data-duration-ms]')), 'hydrated');
  await delay(260);
  assert.equal(area.querySelectorAll('.fluid-ts').length, 0);
  area.querySelector<HTMLElement>('.msg.assistant')!.dataset.streamPhase = 'done';
  await waitFor(() => area.querySelectorAll('.fluid-ts').length === 1, 'chips after the reply finishes');
});

test('an unavailable clip says so instead of hanging', async () => {
  globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
  document.body.innerHTML = '<div id="chatArea"><div class="msg user"><div class="msg-bubble"></div></div></div>';
  const bubble = document.querySelector<HTMLDivElement>('.msg-bubble')!;
  renderUserMessageBubble(bubble, 'x [recording: Preview · 0:04]', { fluid: [{ clipId: 'c_missing00001', storyboard: HASH }] });
  await waitFor(() => !bubble.querySelector('.fluid-h-clip--loading'), 'settles');
  assert.equal(bubble.querySelector('.fluid-h-clip')?.textContent, 'Recording unavailable');
});
