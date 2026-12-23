import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { observeSplashStream, splashActivity, splashLastRequest } from '../../server/models/splash/activity.js';
import { toSplashCompletionBody } from '../../server/models/splash/request.js';
import { splashCatalogRow } from '../../server/providers/proxy.js';
import { sanitizeCompletionBodyForProvider } from '../../server/providers/sanitize-completion-body.js';
import { isContextOverflowText, parseContextOverflowNumbers } from '../../server/runner/context-overflow-error.js';

const body = (extra = {}) => ({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }], ...extra });

describe('requests', () => {
  test('tools, schemas and sampling pass through unchanged and in order', () => {
    const tools = ['b', 'a', 'c'].map((name) => ({ type: 'function', function: { name, parameters: { type: 'object' } } }));
    const source = body({ tools, tool_choice: 'auto', temperature: 1, top_k: 64, top_p: 0.95, min_p: 0.05, response_format: { type: 'json_schema' }, reasoning_effort: 'xhigh' });
    const before = structuredClone(source);
    const out = toSplashCompletionBody(source);
    for (const key of ['tools', 'messages', 'tool_choice', 'temperature', 'top_k', 'top_p', 'min_p', 'response_format', 'reasoning_effort']) assert.deepEqual(out[key], before[key], key);
    assert.deepEqual(source, before, 'the caller keeps its own body');
    assert.equal(out.return_progress, true);
  });

  test('every way of turning thinking off means effort none', () => {
    for (const extra of [{ thinking_budget_tokens: 0 }, { thinking: { type: 'disabled' } }, { enable_thinking: false }, { chat_template_kwargs: { enable_thinking: false } }]) {
      const out = toSplashCompletionBody(body(extra));
      assert.equal(out.reasoning_effort, 'none', JSON.stringify(extra));
      for (const key of ['thinking', 'enable_thinking', 'thinking_budget_tokens', 'chat_template_kwargs']) assert.equal(key in out, false, key);
    }
  });

  test('llama.cpp spellings are translated', () => {
    const out = toSplashCompletionBody(body({ repeat_penalty: 1.1, thinking_budget_tokens: 2048, cache_prompt: true, chat_template_kwargs: { reasoning_effort: 'high', preserve_thinking: true, custom: 1 } }));
    assert.equal(out.repetition_penalty, 1.1);
    assert.equal(out.thinking_token_budget, 2048);
    assert.equal(out.reasoning_effort, 'high');
    assert.equal(out.preserve_thinking, true);
    assert.deepEqual(out.chat_template_kwargs, { custom: 1 });
    assert.equal('cache_prompt' in out, false);
  });

  test('a setting that would be lost is refused by name, and an unset one is not', () => {
    assert.throws(() => toSplashCompletionBody(body({ grammar: 'root ::= "a"', mirostat: 2 })), /grammar, mirostat/);
    assert.doesNotThrow(() => toSplashCompletionBody(body({ mirostat: 0, typical_p: null })));
    assert.throws(() => toSplashCompletionBody(body({ stop: ['1', '2', '3', '4', '5'] })), /up to 4/);
  });

  test('explicit effort survives the provider sanitizer without cached capabilities', () => {
    const request = sanitizeCompletionBodyForProvider(body({ reasoning_effort: 'low' }), { id: 'splash-local', apiKind: 'openai-v1' });
    assert.equal(toSplashCompletionBody(request).reasoning_effort, 'low');
  });

  test('prompt reuse: isolated by default, shared or off on request', () => {
    const salt = (context) => toSplashCompletionBody(body(), context).cache_salt;
    assert.equal(salt({ prefixCache: 'shared', chatId: 'a' }), undefined);
    assert.notEqual(salt({ chatId: 'a' }), salt({ chatId: 'b' }));
    assert.equal(salt({ prefixCache: 'chat', chatId: 'a' }), salt({ prefixCache: 'chat', chatId: 'a' }));
    assert.notEqual(salt({ prefixCache: 'chat', chatId: 'a' }), salt({ prefixCache: 'chat', chatId: 'b' }));
    assert.notEqual(salt({ prefixCache: 'off', chatId: 'a' }), salt({ prefixCache: 'off', chatId: 'a' }));
    assert.ok(!salt({ prefixCache: 'chat', chatId: 'private-id' }).includes('private-id'));
  });

  test('titles and summaries wait for chats', () => {
    assert.equal(toSplashCompletionBody(body(), { background: true }).priority, 'background');
    assert.equal(toSplashCompletionBody(body()).priority, 'foreground');
  });
});

const status = (changes = {}) => ({
  maximum_context_tokens: 131072, memory_plan: { budget: { concurrent_requests: 1 } }, active_requests: [],
  metrics: { prefill_input_tokens: 100, prefill_wall_ms: 500, decode_output_tokens: 80, decode_cycle_ms: 1000, drafted_tokens: 60, accepted_draft_tokens: 40, ttft_ms: { p50: 210 } },
  cache: { prompt_tokens: 1000, reused_tokens: 900 }, requests: { completed: 3 },
  memory_governor: { limit_bytes: 100, host_telemetry: { phys_footprint_bytes: 42 } }, memory_pressure: 'normal', thermal_state: 'nominal', transport: { restarts: 0 }, ...changes,
});
const tracker = () => ({ samples: new Map(), last: null });

describe('telemetry', () => {
  test('first token excludes role and prompt progress, not queue time, across split SSE chunks', () => {
    let result;
    let time = 0;
    const observe = observeSplashStream(timings => { result = splashLastRequest(timings); }, () => time);
    observe(Buffer.from('data: {"prompt_progress":{"processed":11}}\n\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\n'));
    time = 460;
    observe(Buffer.from('data: {"choices":[{"delta":{"reasoning_content":"yes"}}]}\n\ndata: {"tim'));
    time = 900;
    observe(Buffer.from('ings": {"prompt_ms":250,"prompt_n":11,"predicted_n":7}}\n\ndata: [DONE]\n'));
    assert.equal(result.firstTokenMs, 460);
    assert.equal(result.outputTokens, 7);
  });

  test('memory is the engine footprint, and generated tokens exclude rejected drafts', () => {
    const out = splashActivity(status(), tracker(), 1);
    assert.equal(out.engine.footprintBytes, 42);
    assert.equal(out.totals.generatedTokens, 80);
    assert.deepEqual([out.totals.draftTokens, out.totals.acceptedTokens], [60, 40]);
    assert.deepEqual([out.cacheTotals.promptTokens, out.cacheTotals.cachedTokens], [1000, 900]);
    assert.equal(out.engine.expertStreaming, null);
  });

  test('rates come from two samples of the same request, without the cached prefix', () => {
    const state = tracker();
    const at = (request, now) => splashActivity(status({ active_requests: [{ id: 7, prompt_tokens: 4000, generated_tokens: 0, ...request }] }), state, now).slots[0];
    assert.equal(at({ phase: 'prefill', prompt_processed: 2000 }, 1000).promptTokensPerSecond, null);
    assert.equal(at({ phase: 'prefill', prompt_processed: 3000 }, 2000).promptTokensPerSecond, 1000);
    at({ phase: 'decode', prompt_processed: 4000, generated_tokens: 10 }, 3000);
    const slot = at({ phase: 'decode', prompt_processed: 4000, generated_tokens: 60 }, 3500);
    assert.deepEqual([slot.state, slot.tokensPerSecond, slot.contextUsed], ['generating', 100, 4060]);
  });

  test('waiting requests are queued, not running', () => {
    const out = splashActivity(status({ active_requests: [{ id: 1, phase: 'queued' }, { id: 2, phase: 'waiting_resources' }] }), tracker(), 1);
    assert.equal(out.queued, 2);
    assert.ok(out.slots.every((slot) => slot.state === 'idle'));
  });

  test('heat, pressure and streamed experts are reported when they happen', () => {
    const out = splashActivity(status({ thermal_state: 'serious', memory_pressure: 'warning', streamed_experts: { resident: 50, experts: 100, arena_bytes: 9, decode: { routed: 10, hit_rate: 0.9, read_bytes: 3 }, prefill: { read_bytes: 4 } } }), tracker(), 1);
    assert.deepEqual([out.engine.thermalState, out.engine.memoryPressure], ['serious', 'warning']);
    assert.deepEqual(out.engine.expertStreaming, { residentExperts: 50, totalExperts: 100, storeBytes: 9, decodeHitRate: 0.9, readBytes: 7 });
  });

  test('a status with nothing in it does not throw or invent figures', () => {
    const out = splashActivity({}, tracker(), 1);
    assert.equal(out.engine.footprintBytes, null);
    assert.equal(out.cacheTotals, null);
  });

  test('the last request uses the timings that came with it', () => {
    const out = splashLastRequest({ prompt_n: 1014, cache_n: 960, predicted_n: 86, predicted_per_second: 117.6, prompt_per_second: 709, prompt_ms: 76, draft_n: 126, draft_n_accepted: 67 }, 5);
    assert.deepEqual([out.promptTokens, out.cachedTokens, out.outputTokens, out.decodeTokS, out.acceptedTokens], [54, 960, 86, 117.6, 67]);
    assert.equal(splashLastRequest(null), null);
  });
});

test('a full context is recognized with its numbers', () => {
  const text = 'prompt exceeds the context window: 140153 tokens > 131071 maximum input tokens';
  assert.equal(isContextOverflowText(text), true);
  assert.deepEqual(Object.values(parseContextOverflowNumbers(text)).slice(0, 2), [140153, 131071]);
});

test('the catalog row reports what the server said it can do', () => {
  const row = splashCatalogRow({ modelLabel: 'm', splashSettings: { vision: false, context: 65536, reasoning: { efforts: ['none', 'low', 'xhigh'], default: 'xhigh' } } });
  assert.deepEqual(row.reasoning, { allowed_options: ['off', 'low', 'xhigh'], default: 'xhigh' });
  assert.equal(row.loaded_context_length, 65536);
  assert.equal(row.catalogVision, false);
});
