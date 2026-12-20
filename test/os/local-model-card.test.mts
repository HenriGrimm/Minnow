import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

import type { ServeActivity, ServeActivitySlot, ServeRecord } from '../../src/models/api-client.ts';

const serve = (overrides: Partial<ServeRecord> = {}): ServeRecord => ({
  id: 'serve-1', runtime: 'llama-cpp', modelPath: '/m/qwen.gguf', modelLabel: 'Qwen3.5-9B', port: 8085,
  baseUrl: 'http://127.0.0.1:8085', providerId: 'llama-cpp-local', status: 'running', runId: null, pid: null,
  error: null, startedAt: 0, stoppedAt: null, ...overrides,
});

const slot = (overrides: Partial<ServeActivitySlot>): ServeActivitySlot => ({
  id: 0, taskId: 1, state: 'idle', promptProcessed: 0, promptCached: 0, decoded: 0, remaining: null,
  tokensPerSecond: null, contextSize: 32768, contextUsed: 0, ...overrides,
});

let updatedAt = 1;
const activity = (slots: ServeActivitySlot[], extra: Partial<ServeActivity> = {}): ServeActivity => ({
  serveId: 'serve-1', modelLabel: 'Qwen3.5-9B', libraryId: null, updatedAt: ++updatedAt,
  available: true, stale: false, queued: 0, slots, ...extra,
});

describe('sidebar local model card', () => {
  beforeEach(async () => {
    const { Window } = await import('happy-dom');
    const window = new Window();
    globalThis.window = window as never;
    globalThis.document = window.document as never;
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  test('shows prompt progress and its speed, then generation speed', async () => {
    const { createLocalModelCard } = await import('../../src/os/local-model-card.ts');
    const { setInFlightPromptOverlay } = await import('../../src/models/in-flight-prompt.ts');
    const card = createLocalModelCard(() => {});
    card.setServe(serve());
    assert.equal(card.trackedServeId(), 'serve-1');

    setInFlightPromptOverlay({ serveId: 'serve-1', libraryId: null, modelLabel: 'Qwen3.5-9B', processed: 4000, total: 16000, cache: 0, predictedN: 0 });
    card.paint(activity([slot({ state: 'prompt', promptProcessed: 4000, promptTokensPerSecond: 1240, contextUsed: 4000 })]));
    const el = card.element;
    assert.equal(el.querySelector('.mn-graphite-local-model__detail')?.textContent, 'Reading prompt 25%');
    assert.equal(el.querySelector('.mn-graphite-local-model__rate')?.textContent, '1,240 tok/s');
    assert.equal(el.querySelector('.mn-graphite-local-model__rate')?.getAttribute('title'), 'Prompt processing speed');
    assert.equal(el.dataset.activity, 'prompt');
    assert.equal(el.hasAttribute('data-progress'), true);
    setInFlightPromptOverlay(null);

    card.paint(activity([slot({ state: 'generating', decoded: 80, tokensPerSecond: 44.8, contextUsed: 16080 })]));
    assert.equal(el.querySelector('.mn-graphite-local-model__detail')?.textContent, 'Generating');
    assert.equal(el.querySelector('.mn-graphite-local-model__rate')?.textContent, '44.8 tok/s');
    assert.equal(el.querySelector('.mn-graphite-local-model__usage')?.textContent, 'Slot busy');
    assert.equal(el.querySelector('.mn-graphite-local-model__context')?.textContent, '16.1K / 32.8K');
    assert.match(el.getAttribute('aria-label') ?? '', /Generating, 44\.8 tok\/s generation.*Slot busy, context 16\.1K \/ 32\.8K/);

    card.paint(activity([slot({ contextUsed: 16100 })]));
    assert.equal(el.querySelector('.mn-graphite-local-model__detail')?.textContent, 'Ready');
    assert.equal((el.querySelector('.mn-graphite-local-model__rate') as HTMLElement).hidden, true);
    assert.equal(el.dataset.activity, undefined);
  });

  test('shows how many slots are in use, the queue, and the fullest slot', async () => {
    const { createLocalModelCard } = await import('../../src/os/local-model-card.ts');
    const card = createLocalModelCard(() => {});
    card.setServe(serve(), 1);
    card.paint(activity([
      slot({ state: 'generating', decoded: 10, tokensPerSecond: 30, contextUsed: 8000 }),
      slot({ id: 1, state: 'prompt', promptProcessed: 900, contextUsed: 31000 }),
      slot({ id: 2, contextUsed: 2000 }),
    ], { queued: 2 }));
    const el = card.element;
    assert.equal(el.querySelector('.mn-graphite-local-model__usage')?.textContent, '2/3 slots');
    assert.equal(el.querySelector('.mn-graphite-local-model__queued')?.textContent, '2 queued');
    assert.equal(el.querySelector('.mn-graphite-local-model__context')?.textContent, '31K / 32.8K');
    assert.equal(el.querySelector('.mn-graphite-local-model__slots')?.hasAttribute('data-near-full'), true);
    assert.deepEqual(
      Array.from(el.querySelectorAll<HTMLElement>('.mn-graphite-local-model__pip')).map((pip) => pip.dataset.state),
      ['generating', 'prompt', 'idle'],
    );
    assert.equal(el.querySelector('.mn-graphite-local-model__more')?.textContent, '+1');
  });

  test('ignores other serves and stops tracking a model that is not running', async () => {
    const { createLocalModelCard } = await import('../../src/os/local-model-card.ts');
    const card = createLocalModelCard(() => {});
    card.setServe(serve({ status: 'starting' }));
    assert.equal(card.trackedServeId(), undefined);
    assert.equal(card.element.querySelector('.mn-graphite-local-model__detail')?.textContent, 'Loading…');
    card.paint(activity([slot({ state: 'generating', tokensPerSecond: 50 })]));
    assert.equal(card.element.querySelector('.mn-graphite-local-model__detail')?.textContent, 'Loading…');

    card.setServe(null);
    assert.equal(card.element.hidden, true);
  });
});
