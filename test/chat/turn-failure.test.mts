/** Plain-language classification for failed chat turns (managed card + legacy bubble). */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { classifyTurnFailure, formatAvailableAt, formatWait } from '../../src/chat/turn-failure.ts';

const NOW = Date.UTC(2026, 10, 20, 15, 0);

describe('classifyTurnFailure', () => {
  test('subscription CLI auth failures offer inline sign-in', () => {
    const view = classifyTurnFailure({
      message: 'Agent CLI authentication failed. Sign in from Models → Subscriptions. Not logged in · Please run /login',
      providerId: 'claude-code-cli',
    });
    assert.equal(view.kind, 'signed_out');
    assert.equal(view.title, 'You’re signed out of Claude Code');
    assert.deepEqual(view.signIn, { kind: 'claude', label: 'Claude Code' });
    assert.equal(view.settings, 'clis');
    // The server-added prefix is guidance we already render; details keep the provider's words.
    assert.equal(view.detail, 'Not logged in · Please run /login');
  });

  test('every signed-out subscription failure offers sign-in; a plain startup timeout does not', () => {
    for (const [message, providerId, kind] of [
      ['Claude Code is not signed in. Sign in from Models → Subscriptions, then retry.', 'claude-code-cli', 'claude'],
      // Interactive Claude's StopFailure names the error with an underscore and no details.
      ['Claude authentication_failed: ', 'claude-code-cli', 'claude'],
      ['Not signed in to Cursor Agent. Sign in from Models → Subscriptions, then retry.', 'cursor-agent-cli', 'cursor'],
    ] as const) {
      const view = classifyTurnFailure({ message, providerId });
      assert.equal(view.kind, 'signed_out', message);
      assert.equal(view.signIn?.kind, kind, message);
    }
    const facts = classifyTurnFailure({ message: 'Startup stopped.', providerId: 'claude-code-cli', failure: { status: 401, code: 'cli_signed_out' } });
    assert.deepEqual(facts.signIn, { kind: 'claude', label: 'Claude Code' });
    // Other startup problems share this message, so it must not claim a sign-out.
    const timeout = classifyTurnFailure({ providerId: 'claude-code-cli',
      message: 'Claude interactive startup did not finish. Open Terminal and run claude once to complete any remaining setup or sign-in, then retry.' });
    assert.notEqual(timeout.kind, 'signed_out');
    assert.equal(timeout.signIn, undefined);
  });

  test('API providers that reject credentials point to Providers, not sign-in', () => {
    const view = classifyTurnFailure({ message: 'Upstream HTTP 401 (auth)', providerId: 'openai', providerLabel: 'OpenAI' });
    assert.equal(view.kind, 'api_key');
    assert.equal(view.signIn, undefined);
    assert.equal(view.settings, 'providers');
    assert.match(view.title, /OpenAI/);
  });

  test('structured quota failures report when usage comes back', () => {
    const resetAt = NOW + 3 * 3600_000;
    const view = classifyTurnFailure({
      message: 'You have hit your usage limit',
      failure: { kind: 'quota', resetAt, providerId: 'codex-cli', modelId: 'gpt-5' },
      now: NOW,
    });
    assert.equal(view.kind, 'usage_limit');
    assert.equal(view.title, 'You’re out of usage on Codex');
    assert.equal(view.availableAt, resetAt);
    assert.match(view.body, /resets today at|resets tomorrow at/);
  });

  test('quota wins over an auth-looking status and unknown resets still read clearly', () => {
    const view = classifyTurnFailure({ message: 'You exceeded your current quota', failure: { quotaExceeded: true, status: 403 }, now: NOW });
    assert.equal(view.kind, 'usage_limit');
    assert.equal(view.availableAt, undefined);
    assert.match(view.body, /Retry once it resets/);
  });

  test('a spent prepaid balance asks for credit and never schedules a retry', () => {
    const retryAt = NOW + 30 * 60_000;
    for (const message of ['Upstream HTTP 402: Insufficient Balance (request_id: x)', 'Upstream HTTP 402 (payment required)']) {
      const view = classifyTurnFailure({ message, failure: { kind: 'quota', retryAt, providerId: 'deepseek' }, providerLabel: 'DeepSeek', now: NOW });
      assert.equal(view.kind, 'usage_limit');
      assert.equal(view.title, 'DeepSeek is out of credit');
      assert.match(view.body, /Add credit to your DeepSeek account/);
      assert.doesNotMatch(view.body, /resets/);
      assert.equal(view.availableAt, undefined);
      assert.equal(view.settings, 'providers');
    }
  });

  test('a cooldown without a provider reset is not presented as the plan resetting', () => {
    const retryAt = NOW + 30 * 60_000;
    const view = classifyTurnFailure({ message: 'Usage limit reached', failure: { kind: 'quota', retryAt }, now: NOW });
    assert.doesNotMatch(view.body, /resets in/);
    assert.match(view.body, /Minnow can check again in 30 minutes/);
    assert.equal(view.availableAt, retryAt);
  });

  test('a past reset time is not offered as a future retry', () => {
    const view = classifyTurnFailure({ failure: { kind: 'quota', resetAt: NOW - 1000 }, now: NOW });
    assert.equal(view.availableAt, undefined);
  });

  test('rate limits, unreachable providers, model, context and timeouts are distinct', () => {
    assert.equal(classifyTurnFailure({ message: 'Upstream HTTP 429', failure: { kind: 'rate_limit', retryAt: NOW + 60_000 }, now: NOW }).kind, 'rate_limit');
    assert.equal(classifyTurnFailure({ message: 'fetch failed: ECONNREFUSED 127.0.0.1:1234' }).kind, 'unreachable');
    assert.equal(classifyTurnFailure({ failure: { providerUnreachable: true } }).kind, 'unreachable');
    assert.equal(classifyTurnFailure({ message: 'Upstream HTTP 400 (bad request / model not found)' }).kind, 'model_unavailable');
    assert.equal(classifyTurnFailure({ message: "This model's maximum context length is 8192 tokens" }).kind, 'context_limit');
    assert.equal(classifyTurnFailure({ failure: { outcome: 'timeout' } }).kind, 'timeout');
  });

  test('a window too small for one message names both sizes and what to change', () => {
    const failure = { code: 'context_too_small', requiredTokens: 11_636, limitTokens: 8192 };
    const own = classifyTurnFailure({ message: 'context budget exceeded', failure, providerId: 'own', ownServer: true });
    assert.equal(own.kind, 'context_limit');
    assert.match(own.body, /about 11,700 tokens/);
    assert.match(own.body, /running with 8,192/);
    assert.match(own.body, /new chat won’t help/);
    assert.match(own.body, /-c 32768 in llama-server/);
    const managed = classifyTurnFailure({ message: 'context budget exceeded', failure, providerId: 'llama-cpp-local', ownServer: true });
    assert.match(managed.body, /load it in Models/);
    assert.doesNotMatch(managed.body, /-c \d/);
    const hosted = classifyTurnFailure({ message: 'context budget exceeded', failure, providerId: 'openai' });
    assert.match(hosted.body, /Switch to a model with a larger context window/);
    assert.doesNotMatch(hosted.body, /server/);
    const long = classifyTurnFailure({ message: 'context budget exceeded', failure: { ...failure, code: 'message_too_large' }, providerId: 'openai' });
    assert.match(long.body, /Shorten the message/);
    // A long conversation that a new chat would fix keeps the old advice.
    assert.match(classifyTurnFailure({ message: 'context budget exceeded' }).body, /Start a new chat/);
  });

  test('a swapped local model names the one now running', () => {
    const view = classifyTurnFailure({ message: 'x', providerLabel: 'My llama',
      failure: { code: 'model_not_offered', modelId: '/models/qwen3-0.6b.gguf', offeredModelId: 'C:\\models\\smollm2.gguf' } });
    assert.equal(view.kind, 'model_unavailable');
    assert.equal(view.title, 'My llama no longer offers qwen3-0.6b');
    assert.match(view.body, /now offers smollm2\./);
    assert.match(classifyTurnFailure({ failure: { code: 'model_not_offered', modelId: 'a' } }).body, /pick another one/);
  });

  test('unknown failures stay generic and keep the raw reason as detail', () => {
    const view = classifyTurnFailure({ message: 'runTurn: something odd' });
    assert.equal(view.kind, 'generic');
    assert.equal(view.title, 'This turn didn’t finish');
    assert.equal(view.detail, 'runTurn: something odd');
    assert.equal(classifyTurnFailure({}).detail, undefined);
  });
});

describe('availability formatting', () => {
  test('short waits are relative, longer ones name a day', () => {
    assert.equal(formatWait(30_000), 'in 1 minute');
    assert.equal(formatWait(25 * 60_000), 'in 25 minutes');
    assert.equal(formatWait(130 * 60_000), 'in about 2 hours');
    const now = new Date(2026, 10, 20, 9, 0).getTime();
    assert.match(formatAvailableAt(new Date(2026, 10, 20, 16, 0).getTime(), now), /^today at /);
    assert.match(formatAvailableAt(new Date(2026, 10, 21, 9, 0).getTime(), now), /^tomorrow at /);
    assert.doesNotMatch(formatAvailableAt(new Date(2026, 10, 24, 9, 0).getTime(), now), /^(today|tomorrow)/);
  });
});
