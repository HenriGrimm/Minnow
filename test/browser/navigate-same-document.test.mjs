import assert from 'node:assert/strict';
import test from 'node:test';

import { BrowserPage } from '../../server/browser-driver/session.js';

/**
 * A page wired to a fake CDP client. `navigateResult` is what Page.navigate
 * acknowledges with; `fireLoad` says whether a load event follows it.
 * @param {{ navigateResult: Record<string, unknown>, fireLoad: boolean }} opts
 */
function fakePage({ navigateResult, fireLoad }) {
  const handlers = new Map();
  const client = {
    on(event, fn) { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
    off(event, fn) { handlers.set(event, (handlers.get(event) ?? []).filter(row => row !== fn)); },
    async send(method) {
      if (method === 'Page.navigate') {
        if (fireLoad) setTimeout(() => (handlers.get('Page.loadEventFired') ?? []).forEach(fn => fn({})), 20);
        return navigateResult;
      }
      if (method === 'Runtime.evaluate') return { result: { value: 'Recipes · Sugar Lab' } };
      return {};
    },
  };
  const page = new BrowserPage();
  Object.assign(page, {
    alive: true,
    client,
    allowedOriginPatterns: ['http://127.0.0.1:*'],
    options: { navigationTimeoutMs: 5_000, commandTimeoutMs: 1_000 },
    isResponsive: async () => true,
  });
  return page;
}

test('a same-document navigation (no loaderId) resolves at once instead of waiting for a load event', async () => {
  const page = fakePage({ navigateResult: { frameId: 'F1' }, fireLoad: false });
  const started = Date.now();
  const out = await page.navigate('http://127.0.0.1:5173/#/recipes', { timeoutMs: 3_000 });
  assert.equal(out.outcome, 'loaded');
  assert.equal(out.title, 'Recipes · Sugar Lab');
  assert.ok(Date.now() - started < 1_000, `took ${Date.now() - started}ms`);
});

test('a cross-document navigation still waits for the load event', async () => {
  const page = fakePage({ navigateResult: { frameId: 'F1', loaderId: 'L2' }, fireLoad: true });
  const out = await page.navigate('http://127.0.0.1:5173/other', { timeoutMs: 3_000 });
  assert.equal(out.outcome, 'loaded');
});

test('a cross-document navigation that never loads still times out', async () => {
  const page = fakePage({ navigateResult: { frameId: 'F1', loaderId: 'L2' }, fireLoad: false });
  const out = await page.navigate('http://127.0.0.1:5173/slow', { timeoutMs: 200 });
  assert.equal(out.outcome, 'timeout');
});
