import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { transformSync } from 'esbuild';
import { discoverBrowser, launchBrowser } from '../../server/browser-driver/index.js';

test('pointer focus hides the issue ring without changing focus, selection, or editing', { timeout: 30_000 }, async t => {
  const browser = await discoverBrowser();
  if (!browser.available) return t.skip(browser.detail);
  const styles = await Promise.all(['tokens', 'issues', 'issue-editor'].map(name =>
    readFile(new URL(`../../src/styles/${name}.css`, import.meta.url), 'utf8')));
  const source = await readFile(new URL('../../src/ui/focus-input.ts', import.meta.url), 'utf8');
  const tracking = transformSync(source, { loader: 'ts', format: 'esm' }).code;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><html data-theme="swamp-dark"><style>${styles.join('\n')}</style>
      <button id="toggle">Toggle sidebar</button>
      <div id="row" class="issues-row" tabindex="0">Issue</div>
      <div id="editor" class="mn-editor__body" contenteditable="true">Description</div>
      <script type="module">
        ${tracking}
        installFocusInputTracking();
        document.querySelector('#row').onclick = event => event.currentTarget.classList.add('is-selected');
      </script>`);
  });
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'minnow-issues-focus-'));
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
    allowedOriginPatterns: ['http://127.0.0.1:*'], viewport: { width: 1000, height: 720 },
    hardTimeoutMs: 25_000,
  });
  assert.ok(result.ok, result.detail);
  session = result.session;
  await session.navigate(`http://127.0.0.1:${server.address().port}/`);

  const check = async (id, focused, width) => {
    const result = await session.evaluate(`(() => {
      const el = document.getElementById(${JSON.stringify(id)});
      const css = getComputedStyle(el);
      return [document.activeElement === el, css.outlineStyle === 'none' ? '0px' : css.outlineWidth];
    })()`);
    assert.deepEqual(result, [focused, `${width}px`], id);
  };
  const click = async id => {
    const point = await session.evaluate(`(() => {
      const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await session.client.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
  };
  const tab = async (modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) {
      await session.client.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers });
    }
  };

  await tab();
  await check('toggle', true, 2);
  await click('toggle'); // Even a click on the currently keyboard-focused control clears the ring.
  await check('toggle', true, 0);
  await tab();
  await check('row', true, 2);
  await click('row');
  await check('row', true, 1); // The selected-issue border is not a focus ring.
  await click('editor');
  await check('row', false, 1);
  await check('editor', true, 0);
  await session.client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'x', code: 'KeyX', text: 'x' });
  await session.client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'x', code: 'KeyX' });
  assert.match(await session.evaluate("document.querySelector('#editor').textContent"), /x/);
  await check('editor', true, 0);
  await tab(8); // Shift+Tab
  await check('row', true, 2);
  await tab();
  await check('editor', true, 2);
});
