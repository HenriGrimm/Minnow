import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  EngineSetupRequiredError, getDefaultEngine, hasLlamaOnlySettings, modelFormat, resolveEngine, resolveEngineForStart,
} from '../../server/models/engine-resolver.js';

const GIB = 1024 ** 3;
const GGUF = { modelPath: '/models/Glimmer-Q8_0.gguf', libraryId: 'gguf:org/glimmer:Glimmer-Q8_0.gguf' };
const MLX = { modelPath: '/models/glimmer-4bit', libraryId: 'mlx:org/glimmer-4bit' };
const DRAFT = 'org/assistant';
const FACTS = { draft_repo: DRAFT, experts: false, vision: true };
const accepts = { supported: true, family: 'Glimmer', vision: true, vision_note: null, weight_bytes: { original: 16 * GIB }, memory_budget_bytes: 100 * GIB, facts: FACTS, hasProjector: false };

/** A supported Mac with every engine installed; each test changes what it is about. */
function machine(changes = {}) {
  const { prefs = {}, defaultEngine, ...rest } = changes;
  return {
    splashStatus: async () => ({ supported: true, installed: true, damaged: false, downloadBytes: 126e6 }),
    inspect: async () => accepts,
    checkAssistant: async () => null,
    assistant: async () => ({ dir: '/a', sizeBytes: 5 * GIB }),
    describeAssistant: async (repo) => ({ repo, sizeBytes: 5 * GIB }),
    llama: async () => ({ path: '/llama-server', engineId: 'upstream' }),
    llamaInstallable: () => true,
    mlxSupported: () => true,
    mlxStatus: async () => ({ installed: true }),
    launchPrefs: async () => ({ byLibraryId: prefs }),
    modelsConfig: async () => ({ defaultEngine }),
    expect: async () => null,
    ...rest,
  };
}
const refuses = (reason) => async () => ({ supported: false, reason, hasProjector: false });
const olderMac = { splashStatus: async () => ({ supported: false, reason: 'Splash needs an Apple M3 or newer.', installed: false }) };
const freshMac = {
  splashStatus: async () => ({ supported: true, installed: false, damaged: false, downloadBytes: 126e6 }),
  assistant: async () => null,
  expect: async () => ({ family: 'Glimmer', draftRepo: DRAFT, vision: true }),
};
const windows = {
  splashStatus: async () => ({ supported: false, reason: 'Splash needs a Mac.', installed: false }),
  mlxSupported: () => false,
  mlxStatus: async () => ({ installed: false }),
};

describe('Automatic', () => {
  test('prefers Splash for a GGUF and an MLX checkpoint it accepts', async () => {
    for (const model of [GGUF, MLX]) {
      const out = await resolveEngine(model, machine());
      assert.equal(out.engine, 'splash');
      assert.equal(out.ready, true);
      assert.deepEqual(out.missing, []);
    }
  });

  test('sends a GGUF Splash refuses to llama.cpp, and says why', async () => {
    const out = await resolveEngine(GGUF, machine({ inspect: refuses('unsupported GGUF model architecture: nemochonk') }));
    assert.equal(out.engine, 'llama-cpp');
    assert.equal(out.ready, true);
    assert.match(out.reason, /nemochonk/);
    assert.equal(out.offer, null);
  });

  test('offers the MLX runtime for an MLX checkpoint Splash refuses, and does not install it', async () => {
    const out = await resolveEngine(MLX, machine({ inspect: refuses('unsupported'), mlxStatus: async () => ({ installed: false }) }));
    assert.equal(out.engine, 'mlx-lm');
    assert.equal(out.ready, false);
    assert.deepEqual(out.missing.map((part) => [part.kind, part.engine]), [['runtime', 'mlx-lm']]);
  });

  test('uses llama.cpp and MLX on a Mac Splash does not run on', async () => {
    assert.equal((await resolveEngine(GGUF, machine(olderMac))).engine, 'llama-cpp');
    const mlx = await resolveEngine(MLX, machine(olderMac));
    assert.equal(mlx.engine, 'mlx-lm');
    assert.equal(mlx.offer, null);
  });

  test('never offers Splash or MLX on Windows', async () => {
    const gguf = await resolveEngine(GGUF, machine(windows));
    assert.equal(gguf.engine, 'llama-cpp');
    assert.equal(gguf.offer, null);
    assert.ok(!gguf.missing.some((part) => part.engine !== 'llama-cpp'));
    const mlx = await resolveEngine(MLX, machine(windows));
    assert.equal(mlx.engine, null);
    assert.equal(mlx.alternative, null);
  });

  test('on a fresh Mac, asks for Splash and the assistant with their sizes', async () => {
    const out = await resolveEngine(GGUF, machine({ ...freshMac, llama: async () => ({ path: null, engineId: 'upstream' }) }));
    assert.equal(out.engine, 'splash');
    assert.equal(out.ready, false);
    assert.deepEqual(out.missing.map((part) => [part.kind, part.bytes]), [['runtime', 126e6], ['assistant', 5 * GIB]]);
    assert.equal(out.alternative.engine, 'llama-cpp');
  });

  test('keeps a working llama.cpp and offers Splash as an extra download', async () => {
    const out = await resolveEngine(GGUF, machine(freshMac));
    assert.equal(out.engine, 'llama-cpp');
    assert.equal(out.ready, true);
    assert.equal(out.offer.verified, false);
    assert.equal(out.offer.missing.length, 2);
  });

  test('does not suggest Splash for a model nobody expects it to run', async () => {
    const out = await resolveEngine(GGUF, machine({ ...freshMac, expect: async () => null, llama: async () => ({ path: null, engineId: 'upstream' }) }));
    assert.equal(out.engine, 'llama-cpp');
    assert.equal(out.offer, null);
  });

  test('an incompatible assistant selects a working fallback before any launch', async () => {
    const deps = machine({ checkAssistant: async () => 'incorrect shape' });
    assert.equal((await resolveEngine(GGUF, deps)).engine, 'llama-cpp');
    assert.equal((await resolveEngine(MLX, deps)).engine, 'mlx-lm');
    assert.equal((await resolveEngine({ ...MLX, engine: 'splash' }, deps)).engine, null);
  });

  test('a check that could not run is not a refusal', async () => {
    const out = await resolveEngine(GGUF, machine({ inspect: async () => { throw new Error('timed out'); } }));
    assert.equal(out.engine, 'llama-cpp');
    assert.equal(out.splash.state, 'unavailable');
    assert.match(out.reason, /could not check/);
  });

  test('does not trade image support for speed', async () => {
    const blind = { ...accepts, vision: false, vision_note: 'projector kind', hasProjector: true };
    assert.equal((await resolveEngine(GGUF, machine({ inspect: async () => blind }))).engine, 'llama-cpp');
    const mlxBlind = { ...accepts, vision: false, vision_note: 'tower shape' };
    assert.equal((await resolveEngine(MLX, machine({ inspect: async () => mlxBlind }))).engine, 'splash');
    assert.equal((await resolveEngine({ ...MLX, needs: { vision: true } }, machine({ inspect: async () => mlxBlind }))).engine, 'mlx-lm');
  });

  test('a dense model has to fit in memory, and one with streamed experts does not', async () => {
    const big = { ...accepts, memory_budget_bytes: 12 * GIB };
    assert.equal((await resolveEngine(GGUF, machine({ inspect: async () => big }))).engine, 'llama-cpp');
    const experts = { ...big, facts: { ...FACTS, experts: true } };
    assert.equal((await resolveEngine(GGUF, machine({ inspect: async () => experts }))).engine, 'splash');
  });
});

describe('existing setups', () => {
  test('a custom llama.cpp build and llama.cpp-only settings keep llama.cpp', async () => {
    const fork = await resolveEngine(GGUF, machine({ llama: async () => ({ path: '/fork', engineId: 'turbo' }) }));
    assert.equal(fork.engine, 'llama-cpp');
    assert.equal(fork.code, 'llama_fork');
    const tuned = await resolveEngine(GGUF, machine({ prefs: { [GGUF.libraryId]: { extra_args: ['--foo'] } } }));
    assert.equal(tuned.engine, 'llama-cpp');
    assert.equal(tuned.alternative.engine, 'splash');
  });

  test('a pinned context or a load time is not a llama.cpp-only setting', () => {
    assert.equal(hasLlamaOnlySettings({ ctx_pin: 32768, idle_ttl_ms: 0, lastLoadMs: 5 }), false);
    assert.equal(hasLlamaOnlySettings({ spec_type: 'draft-mtp' }), true);
  });

  test('an unknown saved default reads as Automatic', async () => {
    assert.equal(await getDefaultEngine({ modelsConfig: async () => ({ defaultEngine: 'mtplx' }) }), 'auto');
    assert.equal(await getDefaultEngine({ modelsConfig: async () => ({}) }), 'auto');
  });
});

describe('explicit choices', () => {
  test('this load wins over the model, and the model over the default', async () => {
    const deps = machine({ prefs: { [GGUF.libraryId]: { engine: 'llama-cpp' } }, defaultEngine: 'splash' });
    const saved = await resolveEngine(GGUF, deps);
    assert.deepEqual([saved.engine, saved.requestedBy], ['llama-cpp', 'model']);
    const load = await resolveEngine({ ...GGUF, engine: 'splash' }, deps);
    assert.deepEqual([load.engine, load.requestedBy], ['splash', 'load']);
  });

  test('an engine that cannot run the model is refused with a reason and an alternative', async () => {
    const splash = await resolveEngine({ ...GGUF, engine: 'splash' }, machine({ inspect: refuses('unsupported architecture') }));
    assert.equal(splash.engine, null);
    assert.match(splash.reason, /unsupported architecture/);
    assert.equal(splash.alternative.engine, 'llama-cpp');
    const wrong = await resolveEngine({ ...GGUF, engine: 'mlx-lm' }, machine());
    assert.equal(wrong.engine, null);
    assert.equal(wrong.alternative.engine, 'splash');
  });

  test('a default for every model gives way only where it cannot apply', async () => {
    const mlxDefault = machine({ defaultEngine: 'mlx-lm' });
    assert.equal((await resolveEngine(MLX, mlxDefault)).engine, 'mlx-lm');
    assert.equal((await resolveEngine(GGUF, mlxDefault)).engine, 'splash');
    assert.equal((await resolveEngine(GGUF, machine({ defaultEngine: 'splash', inspect: refuses('no') }))).engine, 'llama-cpp');
  });
});

describe('starting', () => {
  test('Automatic starts what is installed instead of waiting for a download', async () => {
    const out = await resolveEngineForStart(GGUF, machine({ assistant: async () => null }));
    assert.equal(out.engine, 'llama-cpp');
  });

  test('an explicit choice is never replaced', async () => {
    await assert.rejects(resolveEngineForStart({ ...GGUF, engine: 'splash' }, machine({ assistant: async () => null })), (err) => {
      assert.ok(err instanceof EngineSetupRequiredError);
      assert.equal(err.code, 'engine_setup_required');
      assert.match(err.message, /assistant/);
      return true;
    });
    await assert.rejects(resolveEngineForStart({ ...GGUF, engine: 'splash' }, machine({ inspect: refuses('no') })), { code: 'engine_unsupported' });
  });
});

test('the format comes from the library id, then the path', () => {
  assert.equal(modelFormat({ libraryId: 'mlx:a/b.gguf', modelPath: '/x.gguf' }), 'mlx');
  assert.equal(modelFormat({ modelPath: '/x/y.GGUF' }), 'gguf');
  assert.equal(modelFormat({ modelPath: '/x/snapshot' }), 'mlx');
});
