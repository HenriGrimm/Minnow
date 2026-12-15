import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { FluidGrantStore, FLUID_GRANT_TTL_MS } from '../../electron/fluid-grants.ts';
import {
  consoleSource,
  displayPixelSize,
  isFluidSessionId,
  isSameDocument,
  isValidRegionRect,
  mapScreenPointToSource,
  mapViewPointToSource,
  matchScreenSourceToDisplay,
  normalizeRegionRect,
  outlineBounds,
  pillPosition,
  regionCropPixels,
  screenLabel,
  stripQuery,
} from '../../electron/fluid-geometry.ts';
import { parseFluidSessionOptions, parseFluidSessionUpdate, parseFluidSourceRef } from '../../electron/fluid-refs.ts';
import {
  formatPillTime,
  parsePillCommand,
  parseRegionPickerMessage,
  pillUpdateScript,
  renderOutlineHtml,
  renderPillHtml,
  sanitizeCssValue,
  sanitizePillTheme,
} from '../../electron/fluid-pages.ts';
import {
  FluidEventBatcher,
  completedEvent,
  consoleEvent,
  elementAtPointScript,
  failedEvent,
  navigateEvent,
  normalizeClickTarget,
} from '../../electron/fluid-context-events.ts';

describe('display-media grants', () => {
  test('a grant is consumed once and only for its own WebContents', () => {
    const store = new FluidGrantStore<string>();
    store.arm(7, { documentUrl: 'http://127.0.0.1:9473/', target: 'screen', systemAudio: false }, 1_000);
    assert.equal(store.take(8, 1_001), null);
    assert.equal(store.take(7, 1_001)?.target, 'screen');
    assert.equal(store.take(7, 1_002), null, 'a second getDisplayMedia call is denied');
  });

  test('a grant expires after the TTL and is dropped when taken late', () => {
    const store = new FluidGrantStore<string>();
    store.arm(1, { documentUrl: 'x', target: 'w', systemAudio: true }, 0);
    assert.equal(store.has(1, FLUID_GRANT_TTL_MS), true);
    assert.equal(store.take(1, FLUID_GRANT_TTL_MS + 1), null);
    store.arm(1, { documentUrl: 'x', target: 'w', systemAudio: true }, 0);
    assert.equal(store.has(1, FLUID_GRANT_TTL_MS + 1), false);
    assert.equal(store.take(1, 0), null, 'an expired grant found by has() is gone');
  });

  test('arming again replaces the earlier grant; clear removes it', () => {
    const store = new FluidGrantStore<string>();
    store.arm(1, { documentUrl: 'x', target: 'first', systemAudio: false }, 0);
    store.arm(1, { documentUrl: 'x', target: 'second', systemAudio: false }, 10);
    assert.equal(store.take(1, 11)?.target, 'second');
    store.arm(1, { documentUrl: 'x', target: 'third', systemAudio: false }, 20);
    store.clear(1);
    assert.equal(store.take(1, 21), null);
  });

  test('the request must come from the document that armed it', () => {
    assert.equal(isSameDocument('http://127.0.0.1:9473/#/app/code', 'http://127.0.0.1:9473/#/app/chat'), true);
    assert.equal(isSameDocument('http://127.0.0.1:9473/other', 'http://127.0.0.1:9473/'), false);
    assert.equal(isSameDocument('http://localhost:5173/', 'http://127.0.0.1:9473/'), false);
    assert.equal(isSameDocument('not a url', 'http://127.0.0.1:9473/'), false);
  });
});

describe('pointer mapping', () => {
  const display = { x: 1920, y: 0, width: 1920, height: 1080 };

  test('screen points map into 0–1 of the display, outside points drop', () => {
    assert.deepEqual(mapScreenPointToSource({ x: 1920 + 960, y: 540 }, display), { x: 0.5, y: 0.5 });
    assert.deepEqual(mapScreenPointToSource({ x: 1920, y: 0 }, display), { x: 0, y: 0 });
    assert.equal(mapScreenPointToSource({ x: 100, y: 100 }, display), null, 'a point on another display');
  });

  test('a region maps relative to its own box', () => {
    const region = { x: 100, y: 200, width: 400, height: 200 };
    assert.deepEqual(mapScreenPointToSource({ x: 1920 + 300, y: 300 }, display, region), { x: 0.5, y: 0.5 });
    assert.equal(mapScreenPointToSource({ x: 1920 + 50, y: 300 }, display, region), null);
  });

  test('guest view points map by the view size', () => {
    assert.deepEqual(mapViewPointToSource({ x: 320, y: 200 }, { width: 640, height: 400 }), { x: 0.5, y: 0.5 });
    assert.equal(mapViewPointToSource({ x: 700, y: 10 }, { width: 640, height: 400 }), null);
    assert.equal(mapViewPointToSource({ x: 1, y: 1 }, { width: 0, height: 0 }), null);
  });
});

describe('region geometry', () => {
  test('a drag in any direction becomes a clamped rect; tiny drags are ignored', () => {
    const size = { width: 1440, height: 900 };
    assert.deepEqual(normalizeRegionRect({ x: 500, y: 400 }, { x: 100, y: 100 }, size), { x: 100, y: 100, width: 400, height: 300 });
    assert.deepEqual(normalizeRegionRect({ x: 1400, y: 800 }, { x: 2000, y: 1200 }, size), { x: 1400, y: 800, width: 40, height: 100 });
    assert.equal(normalizeRegionRect({ x: 10, y: 10 }, { x: 20, y: 400 }, size), null);
  });

  test('renderer-sent rects are checked against the display', () => {
    const size = { width: 1440, height: 900 };
    assert.equal(isValidRegionRect({ x: 0, y: 0, width: 1440, height: 900 }, size), true);
    assert.equal(isValidRegionRect({ x: 1000, y: 0, width: 600, height: 100 }, size), false);
    assert.equal(isValidRegionRect({ x: -1, y: 0, width: 100, height: 100 }, size), false);
    assert.equal(isValidRegionRect({ x: 0, y: 0, width: Number.NaN, height: 100 }, size), false);
    assert.equal(isValidRegionRect(null, size), false);
  });

  test('crop pixels scale by the display, align to even pixels and stay in the frame', () => {
    const frame = { width: 2880, height: 1800 };
    assert.deepEqual(regionCropPixels({ x: 101, y: 51, width: 401, height: 301 }, 2, frame), { x: 202, y: 102, width: 802, height: 602 });
    assert.deepEqual(regionCropPixels({ x: 100.7, y: 0, width: 300.3, height: 200 }, 1.5, frame), { x: 150, y: 0, width: 450, height: 300 });
    const edge = regionCropPixels({ x: 1400, y: 880, width: 100, height: 100 }, 2, frame);
    assert.equal(edge.x + edge.width <= frame.width, true);
    assert.equal(edge.y + edge.height <= frame.height, true);
    for (const value of Object.values(edge)) assert.equal(value % 2, 0);
  });

  test('the outline sits just outside the region', () => {
    assert.deepEqual(outlineBounds({ x: 1920, y: 0, width: 1920, height: 1080 }, { x: 10, y: 20, width: 300, height: 200 }, 2),
      { x: 1928, y: 18, width: 304, height: 204 });
  });

  test('display pixel size is DIP times scale', () => {
    assert.deepEqual(displayPixelSize({ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, size: { width: 1440, height: 900 }, scaleFactor: 2 }),
      { width: 2880, height: 1800 });
  });

  test('the pill sits at the top centre of the work area', () => {
    assert.deepEqual(pillPosition({ x: 0, y: 25, width: 1440, height: 875 }, { width: 360, height: 44 }), { x: 540, y: 35 });
  });
});

describe('source naming and matching', () => {
  test('screens are named by the OS, as built-in, or by number', () => {
    assert.equal(screenLabel({ internal: true, label: 'Color LCD' }, 0), 'Built-in display');
    assert.equal(screenLabel({ internal: false, label: 'DELL U2720Q' }, 1), 'DELL U2720Q');
    assert.equal(screenLabel({ internal: false, label: '' }, 1), 'Display 2');
    assert.equal(screenLabel({ internal: false, label: '\\\\.\\DISPLAY2' }, 1), 'Display 2');
  });

  test('screen sources match displays by display_id, then by source order', () => {
    const displays = [{ id: 11 }, { id: 22 }];
    assert.equal(matchScreenSourceToDisplay({ id: 'screen:1:0', display_id: '11' }, displays)?.display.id, 11);
    assert.equal(matchScreenSourceToDisplay({ id: 'screen:1:0', display_id: '' }, displays)?.index, 1);
    assert.equal(matchScreenSourceToDisplay({ id: 'screen:5:0', display_id: '' }, displays), null);
    assert.equal(matchScreenSourceToDisplay({ id: 'screen:x', display_id: '' }, [{ id: 1 }])?.display.id, 1);
  });

  test('URLs lose their query string and fragment', () => {
    assert.equal(stripQuery('http://localhost:5173/settings?token=abc#x'), 'http://localhost:5173/settings');
    assert.equal(stripQuery('data:text/html,<b>secret</b>'), 'data:…');
    assert.equal(consoleSource('http://localhost:5173/src/settings.ts?t=123', 42), 'http://localhost:5173/src/settings.ts:42');
    assert.equal(consoleSource('', 3), undefined);
  });

  test('session ids are short and plain', () => {
    assert.equal(isFluidSessionId('c_0123456789ab'), true);
    assert.equal(isFluidSessionId(''), false);
    assert.equal(isFluidSessionId('../x'), false);
    assert.equal(isFluidSessionId('a'.repeat(65)), false);
  });
});

describe('renderer input validation', () => {
  test('source refs are parsed strictly', () => {
    assert.deepEqual(parseFluidSourceRef({ kind: 'preview', instanceId: 'workspace-preview', tabId: 'tab-1', extra: 1 }),
      { kind: 'preview', instanceId: 'workspace-preview', tabId: 'tab-1' });
    assert.deepEqual(parseFluidSourceRef({ kind: 'window', id: 'window:123:0', name: 'Figma' }), { kind: 'window', id: 'window:123:0', name: 'Figma' });
    assert.equal(parseFluidSourceRef({ kind: 'window', id: 'screen:0:0', name: 'x' }), null);
    assert.equal(parseFluidSourceRef({ kind: 'screen', id: 'window:1:0', displayId: '1' }), null);
    assert.deepEqual(parseFluidSourceRef({ kind: 'region', screenId: 'screen:0:0', displayId: '1', rect: { x: 0, y: 0, width: 100, height: 100 } }),
      { kind: 'region', screenId: 'screen:0:0', displayId: '1', rect: { x: 0, y: 0, width: 100, height: 100 } });
    assert.equal(parseFluidSourceRef({ kind: 'region', screenId: 'screen:0:0', displayId: '1', rect: { x: 0, y: 0, width: '100', height: 100 } }), null);
    assert.equal(parseFluidSourceRef({ kind: 'preview', instanceId: '../../x', tabId: 't' }), null);
    assert.equal(parseFluidSourceRef('screen'), null);
  });

  test('session options keep only booleans, a plain accelerator and the theme', () => {
    assert.deepEqual(parseFluidSessionOptions({ events: true, pointer: 'yes', pill: true, stopAccelerator: 'CommandOrControl+Shift+R' }),
      { events: true, pointer: false, pill: true, stopAccelerator: 'CommandOrControl+Shift+R' });
    assert.equal(parseFluidSessionOptions({ stopAccelerator: 'Ctrl+<script>' })?.stopAccelerator, undefined);
    assert.equal(parseFluidSessionOptions(null), null);
  });

  test('session updates clamp the level and refuse a bad time', () => {
    assert.deepEqual(parseFluidSessionUpdate({ elapsedMs: 1200, paused: true, level: 3 }), { elapsedMs: 1200, paused: true, level: 1 });
    assert.equal(parseFluidSessionUpdate({ elapsedMs: -1 }), null);
    assert.equal(parseFluidSessionUpdate({ elapsedMs: Number.POSITIVE_INFINITY }), null);
  });
});

describe('overlay pages', () => {
  test('theme values that could break out of the style element fall back', () => {
    assert.equal(sanitizeCssValue('oklch(62% 0.18 250)', 'x'), 'oklch(62% 0.18 250)');
    assert.equal(sanitizeCssValue('"Inter", system-ui, sans-serif', 'x'), '"Inter", system-ui, sans-serif');
    assert.equal(sanitizeCssValue('red;}</style><script>', 'x'), 'x');
    assert.equal(sanitizeCssValue('url(https://evil)', 'x'), 'x');
    assert.equal(sanitizeCssValue(42, 'x'), 'x');
    const theme = sanitizePillTheme({ bg: 'red}', accent: 'oklch(70% 0.1 200)' });
    assert.notEqual(theme.bg, 'red}');
    assert.equal(theme.accent, 'oklch(70% 0.1 200)');
  });

  test('the pill page carries the theme and a strict CSP, and honours reduced motion', () => {
    const html = renderPillHtml(sanitizePillTheme({ accent: 'oklch(70% 0.1 200)' }));
    assert.match(html, /oklch\(70% 0\.1 200\)/);
    assert.match(html, /default-src 'none'/);
    assert.match(html, /prefers-reduced-motion/);
    assert.match(html, /Stop and send/);
    assert.doesNotMatch(html, /#[0-9a-f]{3,8}\b/i, 'no hard-coded hex colours');
  });

  test('pill commands are read from the hash; anything else is ignored', () => {
    assert.equal(parsePillCommand('data:text/html,...#pause.1'), 'pause');
    assert.equal(parsePillCommand('data:text/html,...#stop-send.12'), 'stop-send');
    assert.equal(parsePillCommand('data:text/html,...#discard.1'), null);
    assert.equal(parsePillCommand('data:text/html,...'), null);
  });

  test('pill updates format the timer and clamp the level', () => {
    assert.equal(formatPillTime(65_400), '1:05');
    assert.equal(formatPillTime(3_725_000), '1:02:05');
    assert.equal(formatPillTime(Number.NaN), '0:00');
    const script = pillUpdateScript({ elapsedMs: 9_000, paused: false, level: 7 });
    assert.match(script, /"time":"0:09"/);
    assert.match(script, /"level":1/);
  });

  test('region picker messages', () => {
    assert.deepEqual(parseRegionPickerMessage('data:x#cancel'), { kind: 'cancel' });
    assert.deepEqual(parseRegionPickerMessage('data:x#rect=10,20,300,400'), { kind: 'drag', start: { x: 10, y: 20 }, end: { x: 300, y: 400 } });
    assert.equal(parseRegionPickerMessage('data:x#rect=1,2,3'), null);
    assert.equal(parseRegionPickerMessage('data:x'), null);
  });

  test('the outline falls back when the accent is unsafe', () => {
    assert.doesNotMatch(renderOutlineHtml('red;}<x>'), /<x>/);
  });
});

describe('context events', () => {
  test('console errors and warnings are kept; uncaught errors become exceptions', () => {
    assert.equal(consoleEvent({ level: 'info', message: 'hi' }, 1), null);
    assert.deepEqual(consoleEvent({ level: 'warning', message: '  Slow   thing ', sourceId: 'http://a/b.js?x=1', lineNumber: 3 }, 5),
      { at: 5, kind: 'console', level: 'warning', text: 'Slow thing', source: 'http://a/b.js:3' });
    assert.deepEqual(consoleEvent({ level: 'error', message: "Uncaught TypeError: Cannot read properties of undefined (reading 'id')", sourceId: 'http://a/settings.ts', lineNumber: 42 }, 9),
      { at: 9, kind: 'exception', text: "TypeError: Cannot read properties of undefined (reading 'id')", source: 'http://a/settings.ts:42' });
  });

  test('responses ≥ 400 and real failures are kept, without query strings', () => {
    assert.deepEqual(completedEvent({ method: 'post', url: 'http://localhost:5173/api/profile?token=s', statusCode: 500 }, 1),
      { at: 1, kind: 'network', method: 'POST', url: 'http://localhost:5173/api/profile', status: 500 });
    assert.equal(completedEvent({ url: 'http://a/', statusCode: 304 }, 1), null);
    assert.equal(completedEvent({ url: 'devtools://devtools/x', statusCode: 404 }, 1), null);
    assert.equal(failedEvent({ url: 'http://a/', error: 'net::ERR_ABORTED' }, 1), null);
    assert.deepEqual(failedEvent({ url: 'http://a/x?y', error: 'net::ERR_CONNECTION_REFUSED' }, 2),
      { at: 2, kind: 'network', method: 'GET', url: 'http://a/x', status: 0, error: 'net::ERR_CONNECTION_REFUSED' });
  });

  test('navigations keep the page title, not the query', () => {
    assert.deepEqual(navigateEvent('http://a/settings?tab=2', 'Settings', 3), { at: 3, kind: 'navigate', url: 'http://a/settings', title: 'Settings' });
    assert.equal(navigateEvent('about:blank', '', 3), null);
  });

  test('click targets keep only short string fields', () => {
    assert.deepEqual(normalizeClickTarget({ role: 'button', name: '  Save   changes ', tag: 'button', value: 'secret', selector: 5 }),
      { role: 'button', name: 'Save changes', tag: 'button' });
    assert.equal(normalizeClickTarget(null), undefined);
    assert.equal(normalizeClickTarget({}), undefined);
  });

  test('the element lookup script never reads an input value except a button label', () => {
    const script = elementAtPointScript(10.4, 20.6);
    assert.match(script, /elementFromPoint\(10, 21\)/);
    assert.match(script, /submit\|button\|reset/);
    assert.doesNotMatch(script, /setAttribute|innerHTML\s*=/, 'the page DOM is never written');
    assert.match(elementAtPointScript(Number.NaN, 1), /elementFromPoint\(-1, 1\)/);
  });

  test('the batcher throttles and deduplicates the pointer and caps runaway pages', () => {
    const batcher = new FluidEventBatcher({ maxEvents: 2, pointerIntervalMs: 33 });
    batcher.push({ at: 0, kind: 'pointer', x: 0.1, y: 0.1 });
    batcher.push({ at: 10, kind: 'pointer', x: 0.2, y: 0.2 });
    batcher.push({ at: 50, kind: 'pointer', x: 0.1, y: 0.1 });
    batcher.push({ at: 100, kind: 'pointer', x: 0.3, y: 0.3 });
    batcher.push({ at: 60, kind: 'console', level: 'error', text: 'a' });
    batcher.push({ at: 70, kind: 'console', level: 'error', text: 'b' });
    batcher.push({ at: 80, kind: 'console', level: 'error', text: 'c' });
    batcher.push(null);
    const out = batcher.flush();
    assert.deepEqual(out.map(e => e.at), [0, 60, 70, 100], 'sorted by time, throttled, deduplicated, capped');
    assert.deepEqual(batcher.flush(), []);
  });
});
