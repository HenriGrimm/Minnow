import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import type { MinnowPreviewApi } from '../../src/electron';
import { getActivePreviewTabId } from '../../src/ui/preview-tab-store';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';

test('Browser shows a DNS failure in the page area and retries the failed address', async t => {
  const win = new Window({ url: 'http://localhost:9473/' });
  installHappyDomGlobals(win, { fetch: async () => new Response('{}') });
  t.after(() => teardownHappyDomAsync(win));

  document.body.innerHTML = `
    <input id="previewUrlInput">
    <div id="previewBody"></div>
  `;
  const body = document.getElementById('previewBody')!;
  const address = document.querySelector<HTMLInputElement>('#previewUrlInput')!;
  const external: string[] = [];
  let navigate: Parameters<MinnowPreviewApi['onNavigation']>[0] = () => {};
  let failLoad: Parameters<MinnowPreviewApi['onLoadFailed']>[0] = () => {};
  let finishRetry!: () => void;
  const retried = new Promise<void>(resolve => { finishRetry = resolve; });
  const attempted: string[] = [];
  const noop = () => () => {};
  window.minnow = {
    app: { openExternal: async (url: string) => { external.push(url); } },
    preview: {
      show: async () => {},
      hide: async () => {},
      onLoading: noop,
      onPageTitle: noop,
      onNavigation: (callback: typeof navigate) => {
        navigate = callback;
        return () => {};
      },
      onLoadFailed: (callback: typeof failLoad) => {
        failLoad = callback;
        return () => {};
      },
      navigateAndWait: async (url: string) => {
        attempted.push(url);
        finishRetry();
        return { ok: true, url, title: '' };
      },
    },
  } as unknown as typeof window.minnow;
  const { initPreviewPanel } = await import('../../src/ui/preview-panel');
  await initPreviewPanel();
  const tabId = getActivePreviewTabId()!;
  navigate('https://example.com/', tabId);

  const url = 'https://minnow-preview.invalid/docs';
  const error = { errorCode: -105, errorDescription: 'ERR_NAME_NOT_RESOLVED', url };
  failLoad(error, tabId, 'workspace-preview-secondary');
  assert.equal(body.classList.contains('has-load-error'), false);

  failLoad(error, tabId, 'workspace-preview');
  const view = body.querySelector<HTMLElement>('.preview-load-error')!;
  assert.equal(view.hidden, false);
  assert.equal(view.querySelector('h2')?.textContent, 'Couldn’t load this page');
  assert.match(view.querySelector('p')!.textContent!, /minnow-preview\.invalid/);
  assert.equal(view.querySelector('code')?.textContent, 'ERR_NAME_NOT_RESOLVED');
  assert.equal(address.value, url);
  navigate('chrome-error://chromewebdata/', tabId, 'workspace-preview');
  assert.equal(view.hidden, false);
  assert.equal(address.value, url);

  const buttons = [...view.querySelectorAll<HTMLButtonElement>('button')];
  const retryButton = buttons.find((b) => b.textContent?.includes('Try again'))!;
  const externalButton = buttons.find((b) => b.textContent?.includes('Open in browser'))!;
  assert.equal(buttons.find((b) => b.textContent?.includes('Start server'))?.hidden, true, 'a remote address offers no server');
  externalButton.click();
  assert.deepEqual(external, [url]);
  retryButton.click();
  await retried;
  assert.deepEqual(attempted, [url]);
  assert.equal(view.hidden, true);
  assert.equal(body.classList.contains('has-load-error'), false);
});

test('a stopped local dev server says which port and starts the server from the preview', async t => {
  const win = new Window({ url: 'http://localhost:9473/' });
  const requests: string[] = [];
  let running = false;
  installHappyDomGlobals(win, {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === '/api/workspace/dev-servers/web/start') { running = true; return new Response(JSON.stringify({ ok: true, status: 'starting' })); }
      if (url === '/api/workspace/dev-servers') {
        return new Response(JSON.stringify({ servers: [{ id: 'web', name: 'Web', port: 4317, status: running ? 'running' : 'stopped', portInUse: running, healthOk: running, def: { port: 4317 } }] }));
      }
      return new Response('{}');
    },
  });
  t.after(() => teardownHappyDomAsync(win));
  const { showPreviewLoadError } = await import('../../src/ui/preview-load-error');
  document.body.innerHTML = '<div id="previewBody"></div>';
  const body = document.getElementById('previewBody')!;
  let retries = 0;
  showPreviewLoadError(body, { errorCode: -102, errorDescription: 'net::ERR_CONNECTION_REFUSED', url: 'http://localhost:4317/' },
    { kind: 'url', url: 'http://localhost:4317/' }, () => { retries++; });
  assert.equal(body.querySelector('h2')?.textContent, 'Can’t reach localhost:4317');
  const start = [...body.querySelectorAll<HTMLButtonElement>('button')].find((b) => /Start server|Set up dev server/.test(b.textContent ?? ''));
  assert.ok(start);
  for (let i = 0; i < 50 && start.hidden; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(start.hidden, false);
  assert.equal(start.textContent?.trim(), 'Start server');
  start.click();
  for (let i = 0; i < 100 && retries === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(retries, 1);
  assert.ok(requests.includes('POST /api/workspace/dev-servers/web/start'));
});

test('with no dev server for that port, the preview offers to set one up', async t => {
  const win = new Window({ url: 'http://localhost:9473/' });
  installHappyDomGlobals(win, { fetch: async () => new Response(JSON.stringify({ servers: [] })) });
  t.after(() => teardownHappyDomAsync(win));
  const { showPreviewLoadError } = await import('../../src/ui/preview-load-error');
  document.body.innerHTML = '<div id="previewBody"></div>';
  const body = document.getElementById('previewBody')!;
  showPreviewLoadError(body, { errorCode: -102, errorDescription: 'net::ERR_CONNECTION_REFUSED', url: 'http://127.0.0.1:5173/' },
    { kind: 'url', url: 'http://127.0.0.1:5173/' }, () => {});
  assert.equal(body.querySelector('h2')?.textContent, 'Can’t reach 127.0.0.1:5173');
  const buttons = () => [...body.querySelectorAll<HTMLButtonElement>('button')];
  for (let i = 0; i < 50 && !buttons().some((b) => !b.hidden && /Set up dev server/.test(b.textContent ?? '')); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(buttons().some((b) => !b.hidden && /Set up dev server/.test(b.textContent ?? '')));
});

test('a remote host that refuses keeps the general message and no server button', async t => {
  const win = new Window({ url: 'http://localhost:9473/' });
  installHappyDomGlobals(win, { fetch: async () => new Response('{}') });
  t.after(() => teardownHappyDomAsync(win));
  const { showPreviewLoadError } = await import('../../src/ui/preview-load-error');
  const { loopbackAddress, localPreviewReachable } = await import('../../src/ui/preview-reachability');
  document.body.innerHTML = '<div id="previewBody"></div>';
  const body = document.getElementById('previewBody')!;
  showPreviewLoadError(body, { errorCode: -102, errorDescription: 'net::ERR_CONNECTION_REFUSED', url: 'https://example.com/' },
    { kind: 'url', url: 'https://example.com/' }, () => {});
  assert.equal(body.querySelector('h2')?.textContent, 'Couldn’t load this page');
  assert.equal(loopbackAddress('http://localhost/')?.port, 80);
  assert.equal(loopbackAddress('file:///tmp/x.html'), null);
  assert.equal(await localPreviewReachable('https://example.com/', async () => { throw new Error('not called'); }), true);
  assert.equal(await localPreviewReachable('http://localhost:1/', async () => new Response(JSON.stringify({ ok: true, reachable: false }))), false);
  assert.equal(await localPreviewReachable('http://localhost:1/', async () => { throw new Error('offline'); }), true);
});
