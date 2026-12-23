import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { discoverBrowser, launchBrowser } from '../../server/browser-driver/index.js';
import { preparePhoneComposer } from '../../src/mobile/composer.ts';
import { createEmptyChatObject, setSessionStateForTests } from '../../src/state/sessions.ts';
import { initComposerModelTriggers, syncComposerModelTriggers } from '../../src/ui/composer-model-trigger.ts';

test('phone gives the live chat model its own row and keeps one working picker across thread mounts', async t => {
  document.documentElement.classList.add('mn-mobile-app', 'mn-phone');
  document.body.innerHTML = `
    <select id="modelSelect"><option value="a">Model A</option><option value="b">Model B</option></select>
    <div class="composer-model-menu--code auxiliary-model-popover"></div>
    <div class="m-thread"><div class="input-bar">
      <div class="input-bar-composer">
        <textarea id="msgInput">Draft</textarea>
        <div id="composerControls" class="composer-controls">
          <button id="btnComposerAttach" class="input-inset-btn">+</button>
          <button class="permission-pill"></button>
          <button class="composer-run-target-btn"></button>
          <div class="composer-controls__trail"><div id="codeComposerModelAnchor" class="composer-model-trigger-anchor"></div></div>
        </div>
      </div>
      <div class="input-bar-send-stack">
        <div id="composerInsetActions" class="input-inset-actions">
          <button class="input-inset-btn"></button><button class="input-inset-btn"></button>
          <button class="input-inset-btn"></button>
        </div>
        <button id="sendBtn" class="send-btn"></button>
      </div>
    </div></div>`;
  const chat = createEmptyChatObject('a');
  setSessionStateForTests({ chats: [chat], activeId: chat.id });
  initComposerModelTriggers();
  const host = document.querySelector<HTMLElement>('.m-thread')!;
  const trigger = host.querySelector<HTMLButtonElement>('.composer-model-trigger')!;
  const send = host.querySelector('#sendBtn');
  preparePhoneComposer(host);
  preparePhoneComposer(host);
  assert.equal(host.querySelector('.input-bar-composer > #codeComposerModelAnchor button'), trigger);
  assert.equal(host.querySelector('#composerControls #sendBtn'), send);
  assert.equal(trigger.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(document.querySelectorAll('.m-model-picker__done').length, 1);
  assert.equal(document.querySelector('.auxiliary-model-popover')!.childElementCount, 0);
  assert.match(trigger.textContent!, /Model A/);

  trigger.click();
  const panel = document.querySelector<HTMLElement>('.m-model-picker:not(.hidden)')!;
  assert.ok(panel.nextElementSibling?.classList.contains('m-model-picker-scrim'));
  assert.equal(panel.querySelector('h2')?.textContent, 'Choose a model');
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  chat.modelId = 'b';
  syncComposerModelTriggers();
  panel.querySelector<HTMLButtonElement>('.m-model-picker__done')!.click();
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.ok(panel.classList.contains('hidden'));
  assert.equal(document.activeElement, trigger);
  assert.match(trigger.textContent!, /Model B/);
  assert.equal(host.querySelector<HTMLTextAreaElement>('#msgInput')!.value, 'Draft');

  await t.test('long model names, Send and picker results fit narrow and keyboard-sized viewports', async t => {
    const browser = await discoverBrowser();
    if (!browser.available) return t.skip(browser.detail);
    const markup = `<div class="m-app">${host.outerHTML}</div>${panel.outerHTML}`;
    const styles = await Promise.all(['tokens', 'global', 'model-select', 'input', 'mode-selector', 'composer-overflow',
      'composer-model-trigger', 'mobile', 'mobile-app'].map(name =>
      readFile(new URL(`../../src/styles/${name}.css`, import.meta.url), 'utf8')));
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'minnow-phone-composer-'));
    let session: import('../../server/browser-driver/index.js').BrowserSession | undefined;
    const server = http.createServer((_, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html class="mn-mobile-app mn-phone"><style>${styles.join('\n')}</style>
        <body>${markup}</body></html>`);
    });
    t.after(async () => {
      await session?.close();
      server.closeAllConnections();
      server.close();
      await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const result = await launchBrowser({ executablePath: browser.executablePath, profileDir: path.join(scratch, 'profile'),
      allowedOriginPatterns: ['http://127.0.0.1:*'], viewport: { width: 320, height: 568 }, hardTimeoutMs: 25_000 });
    if (!result.ok) assert.fail(result.detail);
    session = result.session;
    await session.navigate(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
    const client = (session as typeof session & { client: { send(method: string, params: object): Promise<unknown> } }).client;
    await client.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    for (const [width, height] of [[320, 568], [390, 844], [320, 320], [760, 390]]) {
      await client.send('Emulation.setDeviceMetricsOverride', { width, height, mobile: false, deviceScaleFactor: 1 });
      const layout = await session.evaluate(`(() => {
        const el = selector => document.querySelector(selector);
        const rect = selector => el(selector).getBoundingClientRect();
        const panel = el('.m-model-picker');
        panel.classList.add('hidden');
        el('.composer-model-trigger__label').textContent = 'Long model name with a quantization suffix and reasoning';
        const model = rect('.composer-model-trigger');
        const send = rect('#sendBtn');
        panel.classList.remove('hidden');
        const sheet = panel.getBoundingClientRect();
        return { dimensions: [model.width, model.height, model.bottom, send.top, sheet.top, sheet.bottom, panel.scrollWidth, panel.clientWidth,
          ...Array.from(panel.children, child => [child.className, child.offsetHeight, child.scrollWidth])],
          model: model.width >= innerWidth - 48 && model.height >= 44 && model.bottom <= send.top,
          send: send.right <= innerWidth && send.bottom <= innerHeight && send.width >= 44,
          sheet: sheet.top >= 0 && sheet.bottom <= innerHeight && panel.scrollWidth <= panel.clientWidth,
          results: rect('.model-select-menu').height >= 140 && rect('.model-select-menu').top < innerHeight - 44,
        };
      })()`) as { dimensions: unknown; model: boolean; send: boolean; sheet: boolean; results: boolean };
      const { dimensions, ...checks } = layout;
      assert.deepEqual(checks, { model: true, send: true, sheet: true, results: true }, `${width}×${height}: ${JSON.stringify(dimensions)}`);
    }
  });
});
