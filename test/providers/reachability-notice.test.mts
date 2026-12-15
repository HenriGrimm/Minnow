import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { encodeModelSelectKey } from '../../src/lib/model-select-key.ts';
import {
  isProviderReliedOn,
  providerIdsForModelSelectValues,
  resetProviderReachabilityNoticesForTests,
  takeUnreachableProvidersToReport,
  unreachableProvidersMessage,
  type ProviderRelianceContext,
  type ReachabilityProvider,
} from '../../src/providers/reachability-notice.ts';

const SEEDED_AT = '2026-12-14T10:00:00.000Z';

function seededLmStudio(overrides: Partial<ReachabilityProvider> = {}): ReachabilityProvider {
  return {
    id: 'lm-studio-local', label: 'LM Studio (local)', createdAt: SEEDED_AT, updatedAt: SEEDED_AT,
    hasApiKey: false, hasBearer: false, ...overrides,
  };
}

const llamaCpp: ReachabilityProvider = {
  id: 'llama-cpp-local', label: 'llama.cpp (local)', createdAt: SEEDED_AT,
  updatedAt: '2026-12-14T11:00:00.000Z', hasApiKey: false, hasBearer: false,
};

const added: ReachabilityProvider = {
  id: 'my-gateway', label: 'My Gateway', createdAt: SEEDED_AT, updatedAt: SEEDED_AT,
  hasApiKey: true, hasBearer: false,
};

/** A fresh home: LM Studio is the seeded default, nothing picked. */
const freshHome: ProviderRelianceContext = {
  activeProviderId: 'lm-studio-local',
  activeProviderChosen: false,
  selectedProviderIds: new Set(),
};

const down = (provider: ReachabilityProvider) => ({ provider, error: 'HTTP 502' });
const up = (provider: ReachabilityProvider) => ({ provider });

beforeEach(() => resetProviderReachabilityNoticesForTests());

describe('provider reliance', () => {
  test('seeded LM Studio and Minnow-managed llama.cpp are not relied on by default', () => {
    assert.equal(isProviderReliedOn(seededLmStudio(), freshHome), false);
    // Serves move llama.cpp's updatedAt; that is Minnow writing, not the user.
    assert.equal(isProviderReliedOn(llamaCpp, freshHome), false);
  });

  test('an explicit active choice, a selected model, or a user edit makes it relied on', () => {
    assert.equal(isProviderReliedOn(seededLmStudio(), { ...freshHome, activeProviderChosen: true }), true);
    assert.equal(isProviderReliedOn(seededLmStudio(), {
      ...freshHome, selectedProviderIds: new Set(['lm-studio-local']),
    }), true);
    assert.equal(isProviderReliedOn(seededLmStudio({ updatedAt: '2026-12-14T12:00:00.000Z' }), freshHome), true);
    assert.equal(isProviderReliedOn(seededLmStudio({ hasBearer: true }), freshHome), true);
    assert.equal(isProviderReliedOn(added, freshHome), true);
    assert.equal(isProviderReliedOn(llamaCpp, {
      ...freshHome, selectedProviderIds: new Set(['llama-cpp-local']),
    }), true);
  });

  test('the seeded active id alone does not count while it was not chosen', () => {
    assert.equal(isProviderReliedOn(llamaCpp, { ...freshHome, activeProviderId: 'llama-cpp-local' }), false);
    assert.equal(isProviderReliedOn(llamaCpp, {
      ...freshHome, activeProviderId: 'llama-cpp-local', activeProviderChosen: true,
    }), true);
  });

  test('selected providers come from composite keys; My Models picks map to local serves', () => {
    const ids = providerIdsForModelSelectValues([
      encodeModelSelectKey('codex-cli', 'gpt-x'),
      encodeModelSelectKey('minnow-library', 'qwen.gguf'),
      '',
      null,
      'not-a-key',
    ]);
    assert.ok(ids.has('codex-cli'));
    assert.ok(ids.has('llama-cpp-local'));
    assert.ok(ids.has('mlx-lm-local'));
    assert.equal(ids.has('minnow-library'), false);
    assert.equal(ids.has('lm-studio-local'), false);
  });
});

describe('unreachable provider reports', () => {
  test('a fresh home with seeded local providers down reports nothing', () => {
    const results = [down(seededLmStudio()), down(llamaCpp), up(added)];
    assert.deepEqual(takeUnreachableProvidersToReport(results, freshHome), []);
    assert.deepEqual(takeUnreachableProvidersToReport(results, freshHome), []);
  });

  test('an active, unreachable LM Studio is reported once per outage', () => {
    const chosen = { ...freshHome, activeProviderChosen: true };
    const lm = seededLmStudio();
    assert.deepEqual(takeUnreachableProvidersToReport([down(lm)], chosen).map(p => p.id), ['lm-studio-local']);
    // Nothing changed: no second card, however often the catalog refreshes.
    assert.deepEqual(takeUnreachableProvidersToReport([down(lm)], chosen), []);
    assert.deepEqual(takeUnreachableProvidersToReport([down(lm), up(added)], chosen), []);
    // It answers, then drops again: that is news.
    assert.deepEqual(takeUnreachableProvidersToReport([up(lm)], chosen), []);
    assert.deepEqual(takeUnreachableProvidersToReport([down(lm)], chosen).map(p => p.id), ['lm-studio-local']);
  });

  test('a provider already down is reported when the user starts relying on it', () => {
    const lm = seededLmStudio();
    assert.deepEqual(takeUnreachableProvidersToReport([down(lm)], freshHome), []);
    const picked = { ...freshHome, selectedProviderIds: new Set(['lm-studio-local']) };
    assert.deepEqual(takeUnreachableProvidersToReport([down(lm)], picked).map(p => p.id), ['lm-studio-local']);
    assert.deepEqual(takeUnreachableProvidersToReport([down(lm)], picked), []);
  });

  test('only the newly failing provider is named when another was already reported', () => {
    const other = { ...added, id: 'other-cloud', label: 'Other Cloud' };
    assert.deepEqual(takeUnreachableProvidersToReport([down(added)], freshHome).map(p => p.id), ['my-gateway']);
    assert.deepEqual(
      takeUnreachableProvidersToReport([down(added), down(other)], freshHome).map(p => p.id),
      ['other-cloud'],
    );
  });

  test('a provider that is disabled and enabled again is reported again', () => {
    assert.equal(takeUnreachableProvidersToReport([down(added)], freshHome).length, 1);
    assert.equal(takeUnreachableProvidersToReport([], freshHome).length, 0);
    assert.equal(takeUnreachableProvidersToReport([down(added)], freshHome).length, 1);
  });

  test('while setup holds notices nothing is reported, so the check after setup can', () => {
    assert.deepEqual(takeUnreachableProvidersToReport([down(added)], freshHome, true), []);
    assert.deepEqual(takeUnreachableProvidersToReport([down(added)], freshHome).map(p => p.id), ['my-gateway']);
  });

  test('the message names each provider and points at Models → Providers', () => {
    assert.equal(
      unreachableProvidersMessage([seededLmStudio()]),
      'Cannot reach LM Studio (local). Check Models → Providers.',
    );
    assert.equal(
      unreachableProvidersMessage([seededLmStudio(), llamaCpp, added]),
      'Cannot reach LM Studio (local), llama.cpp (local) and My Gateway. Check Models → Providers.',
    );
  });
});
