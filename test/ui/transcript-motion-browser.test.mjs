import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { discoverBrowser, launchBrowser } from '../../server/browser-driver/index.js';
import { resetMinnowHomeCache } from '../../server/config/home.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));

test('new work glides and fades in, and nothing already on screen jumps', { timeout: 90_000 }, async t => {
  const capability = await discoverBrowser();
  if (!capability.available) return t.skip(capability.detail);
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-motion-browser-'));
  const previousHome = process.env.MINNOW_HOME;
  process.env.MINNOW_HOME = scratch;
  resetMinnowHomeCache();
  let session;
  let server;
  t.after(async () => {
    try {
      await session?.close();
      if (server) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    } finally {
      if (previousHome === undefined) delete process.env.MINNOW_HOME;
      else process.env.MINNOW_HOME = previousHome;
      resetMinnowHomeCache();
      await fs.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
  const styles = await fs.readFile(path.join(repo, 'src/styles/messages.css'), 'utf8');
  const turnFloor = styles.match(/@property --mn-turn-floor[\s\S]*?\[data-turn-floor\]::after \{[\s\S]*?\n\}/)?.[0];
  assert.ok(turnFloor);
  const bundle = await build({
    entryPoints: [path.join(repo, 'test/fixtures/ui/transcript-motion-browser.ts')],
    bundle: true, write: false, format: 'iife', platform: 'browser', target: 'chrome120',
  });
  server = http.createServer((req, res) => {
    if (req.url === '/fixture.js') {
      res.setHeader('Content-Type', 'text/javascript'); res.end(bundle.outputFiles[0].text);
    } else {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<!doctype html><style>*{box-sizing:border-box}html,body{margin:0}
        #chatArea{height:600px;overflow-y:auto;overflow-anchor:none;display:flex;flex-direction:column}${turnFloor}</style>
        <main id="chatArea"></main><script src="/fixture.js"></script>`);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const launched = await launchBrowser({ executablePath: capability.executablePath,
    profileDir: path.join(scratch, 'profile'), allowedOriginPatterns: ['http://127.0.0.1:*'],
    viewport: { width: 1000, height: 700 }, hardTimeoutMs: 80_000,
  });
  assert.ok(launched.ok, launched.detail);
  session = launched.session;
  await session.client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await session.navigate(`http://127.0.0.1:${server.address().port}/`);
  const run = async call => {
    await session.evaluate('testMotion.reset()', { awaitPromise: true });
    return session.evaluate(`testMotion.${call}`, { awaitPromise: true });
  };
  const between = ({ tops }) => tops.filter(top => top > tops[0] && top < tops.at(-1));
  const neverBack = ({ tops }) => tops.every((top, i) => i === 0 || top >= tops[i - 1] - 0.5);

  const grown = await run('grow(200)');
  assert.ok(grown.distance <= 1, 'the glide reaches the end');
  assert.ok(between(grown).length >= 2, `a new row is scrolled in over several frames: ${grown.tops}`);
  assert.ok(neverBack(grown), 'and never runs backwards');

  const swapped = await run('resizeTail(37)');
  assert.ok(swapped.tops.every((top, i) => i === 0 || Math.abs(top - swapped.tops[i - 1]) < 23),
    `a status line going away does not drop the text in one frame: ${swapped.tops}`);
  assert.ok(swapped.distance <= 1, 'the space it held is given back');

  const composer = await run('composer(46)');
  assert.ok(composer.distance <= 1, 'a taller composer never covers the last line');
  assert.ok(Math.abs(composer.dropped) <= 1, 'and a shorter one does not drop the text at once');
  assert.ok(composer.rest <= 1);

  await run('scrollUp(700)');
  assert.equal(await session.evaluate('testMotion.pinned()'), false);
  const jumped = await session.evaluate('testMotion.jump()', { awaitPromise: true });
  assert.ok(jumped.distance <= 1 && between(jumped).length >= 2, 'Jump to latest glides the last stretch');

  const turn = await run('turn()');
  assert.equal(new Set(turn.waiting).size, 1, 'nothing moves before the sent message is painted');
  assert.ok(between(turn.sent).length >= 4 && neverBack(turn.sent), `a new turn glides up: ${turn.sent.tops}`);
  assert.ok(turn.start >= 0 && turn.start <= 40, `to the top of the view: ${turn.start}`);
  const reading = await session.evaluate('testMotion.turnReading()', { awaitPromise: true });
  assert.deepEqual([turn.replied, turn.steered, turn.afterFold, reading.returned], Array(4).fill(turn.start),
    'and stays there through its saved copy, a short reply, steering, folding steps and a look at the history');
  assert.equal(new Set(turn.folded).size, 1, 'steps folding below it do not move the view');
  assert.ok(reading.held, 'new work does not pull back someone reading the history');
  assert.ok(reading.back <= 1);
  assert.ok(reading.long <= 1 && reading.past < 0, 'a reply longer than the view is followed as before');

  assert.deepEqual(await run('arrivals()'), { opening: 0, arriving: 1, replaced: 0 },
    'rows fade in when they arrive, not when a chat opens or a row is swapped for its saved copy');

  const text = await run('text()');
  assert.equal(text.first, 1, 'the first words fade');
  assert.ok(text.fresh.includes(' and more'), `later words fade on their own: ${text.fresh}`);
  assert.match(text.ink, /rgb/);
  assert.equal(text.left, 0, 'and settle to plain text');
  assert.equal(text.reopened, 0, 'a long reply that is reopened is not new text');
  assert.equal(text.markup, 'First words and more', 'fading adds nothing to the reply');

  await session.client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(between((await run('turn()')).sent).length, 0, 'reduced motion puts a new turn at the top at once');
  const still = await run('grow(200)');
  assert.equal(between(still).length, 0, 'reduced motion lands at once');
  assert.deepEqual(await run('arrivals()'), { opening: 0, arriving: 0, replaced: 0 });
  assert.equal((await run('text()')).first, 0);
});
