import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { build, preview } from 'vite';
import { discoverBrowser, launchBrowser } from '../server/browser-driver/index.js';

import { launchBenchmarkWindow, runElectronBenchmark } from './chat-benchmark-electron.mjs';

const electron = Boolean(process.versions.electron);
const { values } = parseArgs({
  args: process.argv.filter((arg) => !electron || !arg.startsWith('--user-data-dir=')).slice(2),
  options: {
    electron: { type: 'boolean' },
    structural: { type: 'boolean' },
    scenario: { type: 'string', default: 'baseline' },
    seconds: { type: 'string' },
    output: { type: 'string' },
  },
});
const scenario = values.scenario;
if (!['baseline', 'matrix', 'soak', 'check'].includes(scenario))
  throw Error('Expected baseline, matrix, soak or check');
const duration =
  1000 * Number(values.seconds ?? (scenario === 'soak' ? 3600 : scenario === 'matrix' ? 60 : 5));
if (!Number.isFinite(duration) || duration <= 0) throw Error('Invalid duration');
if (values.electron && !electron) {
  process.exitCode = await runElectronBenchmark();
} else if (electron) {
  const { app } = await import('electron');
  run().then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
} else {
  await run();
  // Chrome's updater can inherit its stderr pipe long after the disposable
  // browser exits. All benchmark resources have been closed at this point.
  process.stdout.write('', () => process.exit(0));
}

async function run() {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-chat-bench-'));
  process.env.MINNOW_HOME = scratch;
  const outDir = path.join(scratch, 'dist');
  const cases =
    scenario === 'soak'
      ? [[16, 275, 'compact']]
      : scenario === 'matrix'
        ? [1, 4, 8, 16, 32].flatMap((n) => ['compact', 'full'].map((view) => [n, 275, view]))
        : scenario === 'check'
          ? [
              [1, 280, 'compact'],
              [1, 2800, 'compact'],
              [16, 275, 'compact'],
            ]
          : [
              [1, 4, 'compact'],
              [1, 275, 'compact'],
              [1, 275, 'full'],
            ];
  let server, session;
  const results = [];
  try {
    const config = {
      configFile: false,
      logLevel: 'error',
      publicDir: false,
      build: { outDir, reportCompressedSize: false },
    };
    await build({
      ...config,
      plugins: [
        {
          name: 'chat-benchmark',
          enforce: 'pre',
          transform(code, id) {
            if (id.endsWith('/src/main.ts'))
              return (
                (code.match(/^import ['"].*\.css['"];?/gm) ?? []).join('\n') +
                "\nimport '../test/fixtures/ui/concurrent-chats.ts';"
              );
          },
          transformIndexHtml: {
            order: 'pre',
            handler: (html) => {
              const start = html.indexOf('<div class="app-body" id="appBody">');
              const end = html.indexOf('<!-- Composer metrics -->', start);
              if (start < 0 || end < 0) throw Error('Chat shell markup changed');
              return `<!doctype html><html lang="en" data-theme="graphite-dark" class="mn-graphite-workspace mn-graphite-apps"><head>
        ${html.match(/<link rel="stylesheet"[^>]+>/g).join('\n')}
        <style>body,#appBody{height:100vh}#appBody,#workspaceSplit,#mainColumn{display:flex;min-height:0}
        #workspaceSplit{position:absolute;left:240px;top:0;width:860px;height:100vh}
        #mainColumn{flex:1;min-width:0;width:860px;flex-direction:column}
        #mainColumn>.chat-viewport{flex:1 1 auto;min-height:0;width:100%}
        #mainColumn>.input-bar{max-height:160px}
        #chatArea{overflow-y:auto;width:100%}</style></head><body>
        ${html.slice(start, end)}</div></div></div><script type="module" src="/src/main.ts"></script></body></html>`;
            },
          },
        },
      ],
    });
    server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0, open: false } });
    if (electron) session = await launchBenchmarkWindow();
    else {
      const browser = await discoverBrowser();
      if (!browser.available) throw Error(browser.detail);
      const launched = await launchBrowser({
        executablePath: browser.executablePath,
        profileDir: path.join(scratch, 'profile'),
        allowedOriginPatterns: ['http://127.0.0.1:*'],
        viewport: { width: 1440, height: 1000 },
        hardTimeoutMs: (duration + 90000) * cases.length,
        commandTimeoutMs: duration + 90000,
      });
      if (!launched.ok) throw Error(launched.detail);
      session = launched.session;
    }
    const product = electron
      ? 'Chrome/' + process.versions.chrome
      : (await session.client.send('Browser.getVersion')).product;
    async function metrics() {
      const { metrics } = await session.client.send('Performance.getMetrics');
      return Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
    }
    for (const [count, rounds, view] of cases) {
      await session.navigate('http://127.0.0.1:' + server.httpServer.address().port + '/');
      await session.client.send('Performance.enable');
      await session.evaluate("document.getElementById('msgInput').focus({preventScroll:true})");
      const typing = setInterval(
        () => session.client.send('Input.insertText', { text: 'x' }).catch(() => {}),
        200,
      );
      const samples = [];
      const monitor =
        scenario === 'soak'
          ? setInterval(async () => {
              try {
                const progress = await session.evaluate('window.benchmarkProgress');
                await session.client.send('HeapProfiler.collectGarbage');
                const { usedSize } = await session.client.send('Runtime.getHeapUsage');
                const counters = await session.client.send('Memory.getDOMCounters');
                const sample = { ...progress, usedSize, ...counters };
                samples.push(sample);
                console.log(JSON.stringify(sample));
              } catch (error) {
                console.error('Sampling failed', error);
              }
            }, 40000)
          : undefined;
      try {
        const start = await metrics();
        const result = await session.evaluate(
          'runChatBenchmark(' +
            JSON.stringify({ count, rounds, view, duration, verify: scenario === 'check' }) +
            ')',
          { awaitPromise: true, timeoutMs: duration + 90000 },
        );
        const end = await metrics();
        // Includes initial mount, traversal and final reconciliation as well as streaming.
        result.total = Object.fromEntries(
          ['LayoutCount', 'RecalcStyleCount', 'LayoutDuration', 'RecalcStyleDuration', 'TaskDuration'].map(
            (key) => [key, end[key] - start[key]],
          ),
        );
        if (monitor) result.samples = samples;
        results.push(result);
        console.log(JSON.stringify(result));
      } catch (error) {
        console.error(session.consoleMessages().slice(-4));
        throw error;
      } finally {
        clearInterval(typing);
        clearInterval(monitor);
      }
    }
    if (values.output)
      await fs.writeFile(
        values.output,
        JSON.stringify(
          {
            scenario,
            duration,
            browser: product,
            electron: process.versions.electron,
            platform: process.platform,
            release: os.release(),
            cpu: os.cpus()[0].model,
            results,
          },
          null,
          2,
        ) + '\n',
      );
    if (scenario === 'soak' && duration >= 3600000) {
      const samples = results[0].samples;
      const first = samples.find((s) => s.switches >= 19);
      const later = samples.find((s) => s.switches >= 99);
      if (
        !first ||
        !later ||
        samples.length < 85 ||
        later.usedSize > first.usedSize * 1.1 ||
        samples.at(-1).usedSize > first.usedSize * 1.1
      )
        throw Error('Missing endurance samples or retained heap growth over 10%');
    }
    if (
      ['check', 'matrix', 'soak'].includes(scenario) &&
      ((scenario === 'check' && results[1].elements > 1.1 * results[0].elements) ||
        results.some(
          (r) =>
            r.tail > 2 ||
            r.hiddenTools ||
            !r.tick ||
            !r.inputP95 ||
            !r.paintP95 ||
            !r.frameP95 ||
            (duration > 3000 && r.count > 1 && !r.switchP95) ||
            (!values.structural &&
              r.count <= 16 &&
              (r.inputP95 > 50 ||
                r.paintP95 > 100 ||
                r.frameP95 > 33 ||
                r.maxTask > 100 ||
                r.switchP95 > 150)),
        ))
    ) {
      throw Error('Concurrent chat budget exceeded');
    }
  } finally {
    await session?.close();
    server?.httpServer.closeAllConnections();
    server?.httpServer.close();
    await fs.rm(scratch, { recursive: true, force: true, maxRetries: 4 });
  }
}
