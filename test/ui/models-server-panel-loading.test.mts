import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { mock } from 'node:test';

// Keep the UI fixture independent of the transport; wire tests cover the real socket.
mock.module('../../src/api/stream-event-source.ts', {
  namedExports: { StreamEventSource: class {
    constructor(url: string) { return new globalThis.EventSource(url); }
  } },
});
import type { ServeRecord } from '../../src/models/api-client.ts';
import type { ServeActivity } from '../../src/models/api-client.ts';
import type { LoadProgress } from '../../src/ui/models/store.ts';

function sampleLoad(overrides: Partial<LoadProgress> = {}): LoadProgress {
  return {
    serveId: 'serve-load-1',
    modelId: 'gguf:acme/model:weights/model-Q4_K_M.gguf',
    percent: null,
    phase: 'Starting runtime',
    phaseKey: 'spawning',
    etaMs: null,
    bytesTotal: 4_000_000_000,
    startedAt: 1_700_000_000_000,
    error: null,
    ...overrides,
  };
}

function sampleStartingServe(overrides: Partial<ServeRecord> = {}): ServeRecord {
  return {
    id: 'serve-load-1',
    runtime: 'llama-cpp',
    modelPath: '/models/qwen.gguf',
    modelLabel: 'Qwen',
    port: 8085,
    baseUrl: 'http://127.0.0.1:8085',
    providerId: 'llama-cpp-local',
    status: 'starting',
    runId: null,
    pid: null,
    error: null,
    startedAt: 1_700_000_000_000,
    stoppedAt: null,
    llamaSettings: null,
    mlxSettings: null,
    libraryId: null,
    exitCode: null,
    failure: null,
    ...overrides,
  };
}

describe('models local server loading card', () => {
  const previousEventSource = globalThis.EventSource;
  beforeEach(async () => {
    const { Window } = await import('happy-dom');
    const window = new Window();
    globalThis.window = window;
    globalThis.document = window.document;
    globalThis.localStorage = window.localStorage;
    globalThis.EventSource = class {
      onmessage = null;
      close() {}
    } as unknown as typeof EventSource;

    document.body.innerHTML = `
      <section id="modelsSection-server" class="is-active">
        <div id="modelsServerBody"></div>
      </section>
    `;
  });

  afterEach(async () => {
    const { teardownServerSection } = await import('../../src/ui/models/server-panel.ts');
    const { getModelsState } = await import('../../src/ui/models/store.ts');
    teardownServerSection();
    getModelsState().loads.length = 0;
    getModelsState().serves.length = 0;
    getModelsState().activity.clear();
    getModelsState().selectedServeId = null;
    globalThis.EventSource = previousEventSource;
    document.body.innerHTML = '';
  });

  test('progress ticks keep the same spinner node', async () => {
    const { render } = await import('../../src/ui/models/server-panel.ts');
    const { getModelsState } = await import('../../src/ui/models/store.ts');

    getModelsState().loads = [sampleLoad()];
    render();

    const spinner = document.querySelector('.models-spinner');
    assert.ok(spinner, 'loading chip should include a spinner');
    assert.equal(document.querySelector('.models-session__load-label')?.textContent, 'Loading');

    getModelsState().loads[0].percent = 42;
    getModelsState().loads[0].phase = 'Loading weights';
    render();

    assert.equal(document.querySelector('.models-spinner'), spinner);
    assert.equal(document.querySelector('.models-session__load-label')?.textContent, 'Loading 42%');
    const fill = document.querySelector('.models-progress__fill') as HTMLElement | null;
    assert.ok(fill);
    assert.equal(fill?.classList.contains('is-indeterminate'), false);
    assert.equal(fill?.style.getPropertyValue('--progress'), '0.42');
    assert.match(document.querySelector('.models-session__load-meta')?.textContent ?? '', /Loading weights/);
  });

  test('a failed load rebuilds the card instead of patching', async () => {
    const { render } = await import('../../src/ui/models/server-panel.ts');
    const { getModelsState } = await import('../../src/ui/models/store.ts');

    getModelsState().loads = [sampleLoad({ percent: 12 })];
    render();
    assert.ok(document.querySelector('.models-spinner'));

    getModelsState().loads[0].error = 'Runtime crashed';
    getModelsState().loads[0].percent = 12;
    render();

    assert.equal(document.querySelector('.models-spinner'), null);
    assert.match(document.querySelector('.models-session')?.textContent ?? '', /Runtime crashed/);
    assert.ok(Array.from(document.querySelectorAll('.models-session button')).some((b) => b.textContent === 'Clear'));
  });

  test('runId appearing during a patched load reconnects the runtime log stream', async () => {
    // Eject-then-reload opens EventSource on llama-starting (no runId). Load-card
    // patches must rebind once spawn assigns the log file, or the pane stays empty.
    const urls: string[] = [];
    class FakeEventSource {
      url: string;
      onmessage: ((msg: MessageEvent) => void) | null = null;
      constructor(url: string) {
        this.url = url;
        urls.push(url);
      }
      close() {}
    }
    const previous = globalThis.EventSource;
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    (window as unknown as { EventSource: typeof EventSource }).EventSource =
      FakeEventSource as unknown as typeof EventSource;

    try {
      const { render } = await import('../../src/ui/models/server-panel.ts');
      const { getModelsState } = await import('../../src/ui/models/store.ts');

      const serve = sampleStartingServe();
      getModelsState().loads = [sampleLoad()];
      getModelsState().serves = [serve];
      render();
      const openedBeforeRunId = urls.length;
      assert.ok(openedBeforeRunId >= 1, 'first paint should follow the starting serve');

      serve.runId = 'run-after-spawn';
      render();
      assert.ok(
        urls.length > openedBeforeRunId,
        'a patched tick must reopen the stream once runId exists',
      );
    } finally {
      globalThis.EventSource = previous;
    }
  });

  test('runtime output preserves history and completed rows while streaming partial tokens', async () => {
    let source: { onmessage: ((msg: MessageEvent) => void) | null } | undefined;
    class FakeEventSource {
      onmessage: ((msg: MessageEvent) => void) | null = null;
      constructor(public url: string) { source = this; }
      close() {}
    }
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    const { render } = await import('../../src/ui/models/server-panel.ts');
    const { getModelsState } = await import('../../src/ui/models/store.ts');
    getModelsState().serves = [sampleStartingServe({ runId: 'run-tokens' })];
    render();
    assert.match((source as FakeEventSource).url, /logs\/stream\?tail=1/);
    const emit = (text: string, initial = false) => {
      source?.onmessage?.({ data: JSON.stringify({ text, initial }) } as MessageEvent);
    };
    const history = Array.from({ length: 600 }, (_, i) => `line ${i}`);
    emit(history.join('\n') + '\n\nnext token: hel', true);
    const body = document.getElementById('modelsLogBody')!;
    const first = body.firstElementChild;
    assert.equal(body.children.length, 602);
    emit('lo\nsrv update_slots: all slots are idle\n');
    assert.equal(body.firstElementChild, first);
    assert.equal(body.children[601].textContent, 'next token: hello');
    assert.equal(body.children[602].textContent, 'srv update_slots: all slots are idle');
    emit('trace\n'.repeat(20000) + 'keep\npartial', true);
    assert.equal(body.children.length, 1000);
    const keep = body.children[998];
    emit(' line\nlast');
    assert.equal(body.children.length, 1000);
    assert.equal(body.children[997], keep);
    assert.equal(body.children[998].textContent, 'partial line');
    assert.equal(body.lastElementChild?.textContent, 'last');
    emit('z'.repeat(300000));
    assert.equal(body.children.length, 1);
    assert.equal(body.textContent?.length, 128 * 1024);
    emit('end');
    assert.ok(body.textContent?.endsWith('end'));
    assert.equal(body.textContent?.length, 128 * 1024);
    document.querySelector<HTMLButtonElement>('[aria-label="Clear view"]')!.click();
    emit('new');
    assert.equal(body.textContent, 'new');
    emit('fresh run\n', true);
    assert.equal(body.firstElementChild?.textContent, 'fresh run');
    assert.equal(body.children.length, 2);
  });

  test('live activity patches cards while keeping focus, spinners and log scroll', async () => {
    const { render } = await import('../../src/ui/models/server-panel.ts');
    const { getModelsState } = await import('../../src/ui/models/store.ts');
    const state = getModelsState();
    const serve = sampleStartingServe({ status: 'running', runId: 'run-1' });
    const activity: ServeActivity = {
      serveId: serve.id, modelLabel: serve.modelLabel, libraryId: null,
      available: true, stale: false, queued: 0, updatedAt: Date.now(),
      slots: [{ id: 0, taskId: 1, state: 'generating', promptProcessed: 0,
        promptCached: 0, decoded: 10, remaining: null, tokensPerSecond: 20 }],
    };
    state.serves = [serve];
    state.activity.set(serve.id, activity);
    render();
    const session = document.querySelector('.models-session');
    const live = session?.querySelector('.models-live');
    const eject = session?.querySelector<HTMLButtonElement>('.models-btn--danger');
    const log = document.getElementById('modelsLogBody')!;
    log.scrollTop = 37;
    eject!.focus();

    activity.slots[0].decoded = 25;
    activity.slots[0].tokensPerSecond = 30;
    activity.updatedAt += 400;
    state.serves = [{ ...serve }];
    state.selectedServeId = serve.id;
    render();

    assert.equal(document.querySelector('.models-session'), session);
    assert.equal(session?.querySelector('.models-live'), live);
    assert.equal(document.activeElement, eject);
    assert.equal(document.getElementById('modelsLogBody'), log);
    assert.equal(log.scrollTop, 37);
    assert.match(live?.textContent ?? '', /Generating\s*30\.0\s*tok\/s/);
    assert.match(session?.querySelector('.models-slot')?.textContent ?? '', /Generating.*25 out · 30\.0 tok\/s/);
    assert.match(session?.querySelector('.models-slots__summary')?.textContent ?? '', /Slot busy/);
    assert.doesNotMatch(session?.querySelector('.models-session__facts')?.textContent ?? '', /tok\/s/);

    activity.slots[0].state = 'idle';
    activity.updatedAt += 400;
    render();
    assert.equal(live?.querySelector('.models-live__label')?.textContent, 'Ready');
    assert.equal(live?.getAttribute('data-phase'), 'idle');
    assert.equal(document.activeElement, eject);

    state.serves = [{ ...serve, status: 'stopped' }];
    render();
    assert.equal(document.querySelector('.models-session'), null);
    assert.ok(document.querySelector('.models-server-empty'));
    assert.match(document.querySelector('.models-status-bar__label')?.textContent ?? '', /Stopped/);
  });

  test('slot rows show context in use and flag a nearly full slot', async () => {
    const { render } = await import('../../src/ui/models/server-panel.ts');
    const { getModelsState } = await import('../../src/ui/models/store.ts');
    const state = getModelsState();
    const serve = sampleStartingServe({ status: 'running', llamaSettings: { ctx: 65536, parallel: 2 } });
    const idle = { taskId: 1, promptProcessed: 0, promptCached: 0, decoded: 0, remaining: null, tokensPerSecond: null, contextSize: 32768 };
    state.serves = [serve];
    state.activity.set(serve.id, {
      serveId: serve.id, modelLabel: serve.modelLabel, libraryId: null,
      available: true, stale: false, queued: 1, updatedAt: Date.now(),
      slots: [{ ...idle, id: 0, state: 'idle', contextUsed: 4096 }, { ...idle, id: 1, state: 'generating', decoded: 12, contextUsed: 31000 }],
      totals: null,
    });
    render();
    const rows = document.querySelectorAll<HTMLElement>('.models-slot');
    assert.equal(rows.length, 2);
    assert.match(rows[0].textContent ?? '', /4\.1K cached.*4\.1K \/ 32\.8K/);
    assert.equal(rows[0].hasAttribute('data-near-full'), false);
    assert.equal(rows[1].hasAttribute('data-near-full'), true);
    assert.equal(document.querySelector('.models-slots__summary')?.textContent, '1 of 2 slots busy · 1 queued');
    assert.match(document.querySelector('.models-launch')?.textContent ?? '', /Context per slot32,768.*Parallel slots2/);
    assert.match(document.querySelector('.models-requests')?.textContent ?? '', /Reload this model to see queue depth and average speeds since load/);
    const activity = state.activity.get(serve.id)!;
    activity.lastRequest = { slot: 0, promptTokens: 100, cachedTokens: 0, outputTokens: 20, promptTokS: 50, decodeTokS: 10, finishedAt: Date.now() };
    activity.cacheTotals = { source: 'runtime', promptTokens: 1000, cachedTokens: 800, requests: 2 };
    render();
    const groups = document.querySelectorAll('.models-requests__group');
    assert.match(groups[0].textContent ?? '', /Last request.*Cache hit rate0%/);
    assert.match(groups[1].textContent ?? '', /Since load.*Cache hit rate80%2 requests/);
  });

  test('MTPLX metrics keep performance details expanded', async () => {
    const { render } = await import('../../src/ui/models/server-panel.ts');
    const { getModelsState } = await import('../../src/ui/models/store.ts');
    const state = getModelsState();
    const serve = sampleStartingServe({ status: 'running', runtime: 'mtplx' });
    const activity: ServeActivity = {
      serveId: serve.id, modelLabel: serve.modelLabel, libraryId: null,
      available: true, stale: false, queued: 0, updatedAt: Date.now(), slots: [],
      mtplx: { activeRequests: 1, latest: { decode_tok_s: 10, accepted_by_depth: [5] } },
    };
    state.serves = [serve];
    state.activity.set(serve.id, activity);
    render();
    const details = document.querySelector<HTMLDetailsElement>('.models-session details')!;
    details.open = true;
    activity.mtplx!.latest = { decode_tok_s: 15, accepted_by_depth: [9], prompt_tokens: 1000, cached_tokens: 625 };
    render();
    assert.equal(document.querySelector('.models-session details'), details);
    assert.equal(details.open, true);
    assert.match(details.querySelector('pre')?.textContent ?? '', /9/);
    assert.match(document.querySelector('.models-requests')?.textContent ?? '', /Last request.*Generation15\.0 tok\/s/);
    assert.match(document.querySelector('.models-requests')?.textContent ?? '', /Cache hit rate62\.5%/);
    activity.mtplx!.latest = { decode_tok_s: 14, prompt_tokens: 1000 };
    render();
    assert.doesNotMatch(document.querySelector('.models-requests')?.textContent ?? '', /Cache hit rate/);
    assert.match(document.querySelector('.models-slots')?.textContent ?? '', /Requests.*1 request active/);
  });

  test('a second model completing its load updates the session strip during another load', async () => {
    const { render } = await import('../../src/ui/models/server-panel.ts');
    const { getModelsState } = await import('../../src/ui/models/store.ts');
    const state = getModelsState();
    state.loads = [sampleLoad()];
    state.serves = [sampleStartingServe(), sampleStartingServe({ id: 'serve-2', modelLabel: 'Gemma' })];
    render();
    assert.equal(document.querySelectorAll('.models-server-tab').length, 0, 'one session needs no strip');
    state.serves[1].status = 'running';
    render();
    const tabs = Array.from(document.querySelectorAll<HTMLElement>('.models-server-tab'));
    assert.deepEqual(tabs.map((tab) => tab.dataset.tone), ['loading', 'ready']);
    assert.equal(document.querySelector('.models-session')?.getAttribute('data-serve-id'), 'serve-2', 'a ready model is shown before a loading one');
  });

  test('keyboard selection in the session strip follows the log and connection', async () => {
    const { render } = await import('../../src/ui/models/server-panel.ts');
    const { getModelsState } = await import('../../src/ui/models/store.ts');
    const state = getModelsState();
    state.selectedServeId = null;
    state.serves = [sampleStartingServe({ status: 'running' }), sampleStartingServe({
      id: 'serve-second', status: 'running', modelLabel: 'Second model', port: 8086, baseUrl: 'http://127.0.0.1:8086',
    })];
    render();
    const first = document.querySelector<HTMLElement>('.models-server-tab[data-serve-id="serve-load-1"]')!;
    assert.equal(first.getAttribute('aria-selected'), 'true');
    first.focus();
    first.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    assert.equal(state.selectedServeId, 'serve-second');
    const second = document.querySelector<HTMLElement>('.models-server-tab[data-serve-id="serve-second"]')!;
    assert.equal(second.getAttribute('aria-selected'), 'true');
    assert.equal(document.activeElement, second);
    assert.equal(document.querySelector('.models-session')?.getAttribute('aria-labelledby'), second.id);
    assert.equal((document.querySelector('.models-logs select') as HTMLSelectElement).value, 'serve-second');
    assert.match(document.querySelector('.models-server-connection')?.textContent ?? '', /127\.0\.0\.1:8086/);
  });

  test('a crashed runtime remains available as a log source', async () => {
    const { render } = await import('../../src/ui/models/server-panel.ts');
    const { getModelsState } = await import('../../src/ui/models/store.ts');
    getModelsState().serves = [sampleStartingServe({ status: 'crashed', runId: 'crashed-run' })];
    render();
    assert.match(document.querySelector('.models-status-bar__label')?.textContent ?? '', /Crashed/);
    assert.equal(document.querySelector('.models-server-connection'), null);
    assert.equal(document.querySelector('.models-session')?.getAttribute('data-kind'), 'attention');
    assert.match(document.getElementById('modelsLogBody')?.textContent ?? '', /Waiting for runtime output/);
  });
});

test('uptime rolls over into hours and days', async () => {
  const { formatUptime } = await import('../../src/ui/models/server-panel.ts');
  const now = 1_000_000_000;
  assert.equal(formatUptime(now - (3 * 60 + 12) * 60_000, now), '3h 12m');
  assert.equal(formatUptime(now - (52 * 60) * 60_000, now), '2d 4h');
});
