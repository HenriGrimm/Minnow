import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { discoverBrowser, launchBrowser } from '../../server/browser-driver/index.js';

// Inactive app layers use content-visibility: hidden, which leaves Chromium holding the
// native drag regions they had when last shown. In Electron those stale title bars
// swallowed clicks on the chat header's buttons after a visit to Brain, Automations,
// Source Control… until a reload. Every inactive layer but Code must leave the layout.
test('Electron shell drops inactive app layers so their title-bar drag regions go away', { timeout: 30_000 }, async t => {
  const browser = await discoverBrowser();
  if (!browser.available) return t.skip(browser.detail);
  const styles = await Promise.all(['tokens', 'minnowos-tokens', 'minnowos-shell', 'graphite-workspace', 'settings-page',
    'source-control-center', 'models-page', 'brain-page', 'scheduler-page', 'issues', 'graphite-apps'].map(name =>
    readFile(new URL(`../../src/styles/${name}.css`, import.meta.url), 'utf8')));
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'minnow-app-layer-drag-'));
  const page = (shell) => `<!doctype html><html class="${shell} minnow-os-enabled mn-graphite-workspace mn-graphite-apps">
    <style>${styles.join('\n').replace(/^@import .*;$/gm, '')}</style>
    <div class="mn-os"><main id="osStage" class="mn-os-stage is-in-app"><div id="osAppsLayer" class="mn-os-apps-layer">
      <div class="mn-os-app-layer mn-os-code-layer is-active" id="code"><header data-app-titlebar>Chat</header></div>
      <main id="brainView" class="brain-page mn-os-app-layer is-open"><header class="brain-page-header" data-app-titlebar>Brain</header></main>
      <main id="schedulerView" class="scheduler-page mn-os-app-layer is-open"><header data-app-titlebar>Automations</header></main>
      <main id="settingsView" class="settings-page mn-os-app-layer is-open"><header data-app-titlebar>Settings</header></main>
      <main id="issuesView" class="issues-page mn-os-app-layer is-open"><header data-app-titlebar>Issues</header></main>
    </div></main></div></html>`;
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(page(request.url === '/electron' ? 'is-electron-shell' : ''));
  });
  let session;
  t.after(async () => {
    await session?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const result = await launchBrowser({
    executablePath: browser.executablePath, profileDir: path.join(scratch, 'profile'),
    allowedOriginPatterns: ['http://127.0.0.1:*'],
    viewport: { width: 1280, height: 800 }, hardTimeoutMs: 25_000,
  });
  assert.ok(result.ok, result.detail);
  session = result.session;
  const displays = `(() => Object.fromEntries(['code', 'brainView', 'schedulerView', 'settingsView', 'issuesView']
    .map(id => [id, getComputedStyle(document.getElementById(id)).display])))()`;

  await session.navigate(`http://127.0.0.1:${server.address().port}/electron`);
  const electron = await session.evaluate(displays);
  assert.notEqual(electron.code, 'none', 'the active Code layer stays laid out');
  for (const id of ['brainView', 'schedulerView', 'settingsView', 'issuesView']) {
    assert.equal(electron[id], 'none', `${id} leaves the layout while inactive`);
  }

  // Leaving Code keeps its rendering state (MIN-794) while another page is drawn over it.
  await session.evaluate(`(() => {
    document.getElementById('code').classList.remove('is-active');
    document.getElementById('brainView').classList.add('is-active');
  })()`);
  const onBrain = await session.evaluate(displays);
  assert.notEqual(onBrain.code, 'none');
  assert.notEqual(onBrain.brainView, 'none');
  assert.equal(onBrain.schedulerView, 'none');

  // A plain browser tab has no native drag regions, so its open pages stay as they were.
  await session.navigate(`http://127.0.0.1:${server.address().port}/browser`);
  const browserTab = await session.evaluate(displays);
  assert.notEqual(browserTab.brainView, 'none');
});
