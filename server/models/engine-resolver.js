/**
 * Which engine runs a model. The only place that decides.
 *
 * Loads from Models, chats that load on first use, model pools, retries and
 * downloads all ask here, so the same checkpoint never gets two answers. An
 * explicit choice always wins: this load's, then the model's saved one, then the
 * setting for every model. Automatic then prefers Splash wherever the installed
 * release accepts the checkpoint, and otherwise uses llama.cpp for GGUF and the
 * optional MLX runtime for MLX.
 *
 * Nothing here downloads, converts or substitutes a model. When something is
 * missing, the answer says what, how large it is, and what works without it.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { ENGINE_CHOICES, ENGINE_LABELS } from '../../src/models/engine-ids.mjs';
import { estimateSplashMemory } from '../../src/models/splash-settings.mjs';
import { getInstallStatus as getMlxStatus, isMlxSupported } from '../servers/mlx-lm.js';
import { getLaunchPrefs } from './launch-prefs.js';
import { readGgufMetadata } from './gguf-metadata.js';
import { UPSTREAM_ENGINE_ID } from './llama-forks-catalog.js';
import { isLlamaRuntimeInstallable, resolveLlamaServer } from './llama-runtime.js';
import { getModelsConfig, patchModelsConfig } from './models-config.js';
import { describeAssistant, findInstalledAssistant } from './splash/assistants.js';
import { checkAssistantFits, inspectLocalModel } from './splash/compat.js';
import { configShape, expectedSplashFamily, ggufShape } from './splash/hints.js';
import { getSplashStatus } from './splash/runtime.js';

/**
 * Saved load settings that only mean something to llama.cpp. A model someone tuned with
 * these keeps llama.cpp under Automatic, so an update never drops their setup.
 */
const LLAMA_ONLY_SETTINGS = [
  'extra_args', 'env', 'spec_type', 'spec_draft_model', 'chat_template', 'chat_template_file', 'device', 'split_mode',
  'tensor_split', 'main_gpu', 'n_gpu_layers_pin', 'n_cpu_moe', 'rope_freq_base', 'rope_freq_scale', 'kv_offload',
  'reasoning_budget_message', 'cache_type_k', 'cache_type_v', 'cache_type_pin', 'lazy_mode',
  'threads', 'batch_size', 'ubatch_size', 'parallel', 'seed', 'kv_unified', 'context_shift', 'swa_full',
];

/** @typedef {'splash' | 'llama-cpp' | 'mlx-lm'} LocalEngine */
/** @typedef {{ kind: 'runtime' | 'assistant', engine: LocalEngine, label: string, bytes: number | null, repo?: string }} MissingPart */

/**
 * @typedef {object} EngineResolution
 * @property {LocalEngine | null} engine Null when nothing on this machine runs the model.
 * @property {'auto' | LocalEngine} requested
 * @property {'load' | 'model' | 'default' | null} requestedBy Where an explicit choice came from.
 * @property {boolean} ready It can start now, with nothing to download.
 * @property {string} code
 * @property {string} reason One sentence for a person.
 * @property {MissingPart[]} missing
 * @property {{ engine: LocalEngine, ready: boolean, reason: string } | null} alternative What else runs it.
 * @property {{ engine: 'splash', family: string, verified: boolean, missing: MissingPart[] } | null} offer A faster engine
 *   this model could use after a download. `verified` is false until the installed release has checked it.
 * @property {{ state: 'supported' | 'unsupported' | 'unavailable' | 'unchecked', reason: string | null, family: string | null, vision: boolean, visionNote: string | null, weightBytes: number | null, facts: any }} splash
 */

const defaults = {
  splashStatus: getSplashStatus,
  inspect: inspectLocalModel,
  checkAssistant: checkAssistantFits,
  assistant: findInstalledAssistant,
  describeAssistant,
  llama: resolveLlamaServer,
  llamaInstallable: isLlamaRuntimeInstallable,
  mlxSupported: isMlxSupported,
  mlxStatus: getMlxStatus,
  launchPrefs: getLaunchPrefs,
  modelsConfig: getModelsConfig,
  expect: expectLocalFamily,
};
let overrides = {};
export function setEngineResolverDepsForTests(next = {}) {
  overrides = next;
}

// ── Preference ───────────────────────────────────────────────────────────────

/** The engine setting for every model. Anything unknown reads as Automatic. */
export async function getDefaultEngine(deps = {}) {
  const config = await (deps.modelsConfig ?? overrides.modelsConfig ?? getModelsConfig)();
  return ENGINE_CHOICES.includes(config.defaultEngine) ? config.defaultEngine : 'auto';
}

export async function setDefaultEngine(engine) {
  if (!ENGINE_CHOICES.includes(engine)) throw new Error('Choose Automatic, Splash, llama.cpp or MLX.');
  await patchModelsConfig({ defaultEngine: engine });
  return engine;
}

const isChoice = (engine) => ENGINE_CHOICES.includes(engine) && engine !== 'auto';

/** `gguf:` files and MLX folders. The path decides when a caller has no library id. */
export function modelFormat({ libraryId, modelPath }) {
  if (typeof libraryId === 'string' && libraryId.startsWith('mlx:')) return 'mlx';
  if (typeof libraryId === 'string' && libraryId.startsWith('gguf:')) return 'gguf';
  return /\.gguf$/i.test(path.basename(String(modelPath ?? ''))) ? 'gguf' : 'mlx';
}

export function hasLlamaOnlySettings(saved) {
  return Boolean(saved) && LLAMA_ONLY_SETTINGS.some((key) => saved[key] !== undefined && saved[key] !== null);
}

// ── Engines ──────────────────────────────────────────────────────────────────

/** What Splash would probably make of a local model, for a Mac that has not installed it. */
async function expectLocalFamily(format, modelPath) {
  try {
    const shape = format === 'gguf'
      ? ggufShape(await readGgufMetadata(modelPath))
      : configShape(JSON.parse(await fsp.readFile(path.join(modelPath, 'config.json'), 'utf8')));
    return expectedSplashFamily(format, shape);
  } catch {
    return null;
  }
}

async function probeSplash({ modelPath, needsVision }, deps) {
  const status = await deps.splashStatus();
  const unknown = { family: null, vision: false, visionNote: null, weightBytes: null, facts: null };
  if (!status.supported) return { state: 'unsupported', code: 'splash_host', reason: status.reason, status, ...unknown };
  if (!status.installed) {
    return { state: 'unavailable', code: status.damaged ? 'splash_damaged' : 'splash_missing', status, ...unknown,
      reason: status.damaged ? `The Splash runtime is damaged. ${status.damage}` : 'Splash is not installed.' };
  }
  let answer;
  try {
    answer = await deps.inspect(modelPath);
  } catch (err) {
    // A check that could not run is not a verdict. Say so, and use what is known to work.
    return { state: 'unavailable', code: 'splash_check_failed', status, ...unknown,
      reason: `Splash could not check this model: ${err instanceof Error ? err.message : String(err)}` };
  }
  const facts = { family: answer.family ?? null, vision: answer.vision === true, visionNote: answer.vision_note ?? null,
    weightBytes: Number(answer.weight_bytes?.original) || null, budgetBytes: Number(answer.memory_budget_bytes) || null, facts: answer.facts ?? null };
  if (!answer.supported) {
    return { state: 'unsupported', code: 'splash_model', reason: `Splash does not support this model: ${answer.reason}`, status, ...facts };
  }
  // A projector on disk means llama.cpp would read images with this model. Losing that silently
  // would be a worse model, not a faster one. An MLX checkpoint moves only when a request has an
  // image and the checkpoint has a vision tower Splash could not load.
  if (!facts.vision && (answer.hasProjector || needsVision)) {
    return { state: 'unsupported', code: 'splash_vision', status, ...facts,
      reason: `Splash cannot read images with this model${facts.visionNote ? `: ${facts.visionNote}` : ''}.` };
  }
  if (!answer.facts?.draft_repo) {
    return { state: 'unsupported', code: 'splash_model', status, ...facts, reason: 'Splash did not identify an assistant for this checkpoint.' };
  }
  const assistant = await deps.assistant(answer.facts.draft_repo);
  if (assistant) {
    const refusal = await deps.checkAssistant(modelPath, assistant.dir)
      .catch((err) => err instanceof Error ? err.message : String(err));
    if (refusal) return { state: 'unsupported', code: 'splash_assistant_incompatible', status, ...facts,
      reason: `Splash cannot use this assistant with the checkpoint: ${refusal}` };
  }
  const budget = Number(answer.memory_budget_bytes) || 0;
  const needed = estimateSplashMemory({ weightBytes: facts.weightBytes ?? 0, assistantBytes: assistant?.sizeBytes ?? 0, contextTokens: 0 });
  // Routed experts stream from disk when they do not fit. A dense model has to fit whole.
  if (budget && needed > budget && !answer.facts.experts) {
    return { state: 'unsupported', code: 'splash_memory', status, ...facts,
      reason: `Splash needs this model to fit in GPU memory: about ${(needed / 1024 ** 3).toFixed(0)} GB, and this Mac allows ${(budget / 1024 ** 3).toFixed(0)} GB.` };
  }
  return { state: 'supported', code: 'splash_ready', reason: null, status, assistant, ...facts };
}

async function probeLlama(format, deps) {
  if (format !== 'gguf') return { runs: false, ready: false, reason: 'llama.cpp runs GGUF models. This one is MLX.' };
  const resolved = await deps.llama();
  if (resolved.path) return { runs: true, ready: true, reason: null, engineId: resolved.engineId };
  // A selected fork that is not built is a problem to fix, not a reason to install upstream.
  if (resolved.reason) return { runs: true, ready: false, reason: resolved.reason, engineId: resolved.engineId, blocked: true };
  return deps.llamaInstallable()
    ? { runs: true, ready: false, reason: 'llama.cpp is not installed.', engineId: resolved.engineId }
    : { runs: false, ready: false, reason: 'Minnow has no llama.cpp build for this computer.' };
}

async function probeMlx(format, deps) {
  if (format !== 'mlx') return { runs: false, ready: false, reason: 'The MLX runtime runs MLX models. This one is GGUF.' };
  if (!deps.mlxSupported()) return { runs: false, ready: false, reason: 'MLX models need an Apple silicon Mac.' };
  const status = await deps.mlxStatus();
  return { runs: true, ready: status.installed === true, reason: status.installed ? null : 'The MLX runtime is not installed.' };
}

export const RUNTIME_BYTES = Object.freeze({ 'llama-cpp': 20_000_000, 'mlx-lm': 400_000_000 });

/** Remote hints and local checks must agree on saved defaults and custom builds. */
export function preferredEngine(format, preference, llamaEngineId, saved) {
  const fallback = format === 'gguf' ? 'llama-cpp' : 'mlx-lm';
  if (preference === fallback || preference === 'splash') return preference;
  if (format === 'gguf' && ((llamaEngineId && llamaEngineId !== UPSTREAM_ENGINE_ID) || hasLlamaOnlySettings(saved))) {
    return 'llama-cpp';
  }
  return 'splash';
}

/** What a resolution to `engine` still has to download. */
async function missingParts(engine, probe, deps) {
  if (engine !== 'splash') {
    return probe.ready || probe.blocked ? [] : [{ kind: 'runtime', engine, label: `${ENGINE_LABELS[engine]} runtime`, bytes: RUNTIME_BYTES[engine] }];
  }
  const missing = [];
  if (!probe.status.installed) missing.push({ kind: 'runtime', engine, label: 'Splash runtime', bytes: probe.status.downloadBytes });
  if (probe.state === 'supported' && !probe.assistant) {
    const repo = probe.facts.draft_repo;
    const described = await deps.describeAssistant(repo).catch(() => null);
    missing.push({ kind: 'assistant', engine, label: `${probe.family} assistant`, bytes: described?.sizeBytes ?? null, repo });
  }
  return missing;
}

// ── Resolve ──────────────────────────────────────────────────────────────────

/**
 * @param {object} input
 * @param {string} input.modelPath
 * @param {string} [input.libraryId]
 * @param {string} [input.engine] An explicit choice for this load only.
 * @param {{ vision?: boolean }} [input.needs] What the request about to run requires.
 * @returns {Promise<EngineResolution>}
 */
export async function resolveEngine(input, explicitDeps = {}) {
  const deps = { ...defaults, ...overrides, ...explicitDeps };
  const format = modelFormat(input);
  const fallbackEngine = format === 'gguf' ? 'llama-cpp' : 'mlx-lm';
  const saved = input.libraryId ? (await deps.launchPrefs()).byLibraryId[input.libraryId] : undefined;
  const globalEngine = await getDefaultEngine(deps);

  let requested = 'auto';
  let requestedBy = null;
  if (isChoice(input.engine)) [requested, requestedBy] = [input.engine, 'load'];
  else if (isChoice(saved?.engine)) [requested, requestedBy] = [saved.engine, 'model'];
  // A setting for every model cannot apply to a format its engine never runs.
  else if (globalEngine === 'splash' || globalEngine === fallbackEngine) [requested, requestedBy] = [globalEngine, 'default'];

  const [splash, llama, mlx] = await Promise.all([
    probeSplash({ modelPath: input.modelPath, needsVision: input.needs?.vision === true }, deps),
    probeLlama(format, deps),
    probeMlx(format, deps),
  ]);
  const other = format === 'gguf' ? llama : mlx;
  if (input.needs?.vision && (saved?.splash?.vision === false || (saved?.no_mmproj && !saved.splash))) {
    Object.assign(splash, { state: 'unsupported', code: 'splash_vision', reason: 'Images are disabled in this model’s load settings.' });
  }
  const publicSplash = {
    state: splash.state === 'unavailable' && splash.code === 'splash_missing' ? 'unchecked' : splash.state,
    reason: splash.reason, family: splash.family, vision: splash.vision, visionNote: splash.visionNote,
    weightBytes: splash.weightBytes, budgetBytes: splash.budgetBytes ?? null, assistantBytes: splash.assistant?.sizeBytes ?? null, facts: splash.facts,
  };
  const otherAsAlternative = other.runs ? { engine: fallbackEngine, ready: other.ready, reason: other.reason ?? `${ENGINE_LABELS[fallbackEngine]} runs this model.` } : null;
  const splashReady = splash.state === 'supported' && Boolean(splash.assistant);
  const splashAsAlternative = splash.state === 'supported' ? { engine: 'splash', ready: splashReady, reason: 'Splash supports this model.' } : null;

  // Before Splash is installed only the shape of the header can say whether it is worth installing.
  const expected = splash.code === 'splash_missing' || splash.code === 'splash_damaged' ? await deps.expect(format, input.modelPath) : null;

  /** The download that would let Splash run a model another engine runs now. */
  const splashOffer = async () => {
    if (splash.state === 'supported' && !splashReady) {
      return { engine: 'splash', family: splash.family, verified: true, missing: await missingParts('splash', splash, deps) };
    }
    if (!expected) return null;
    const assistant = await deps.assistant(expected.draftRepo) ? null : await deps.describeAssistant(expected.draftRepo).catch(() => null);
    return { engine: 'splash', family: expected.family, verified: false, missing: [
      ...await missingParts('splash', splash, deps),
      ...(assistant ? [{ kind: 'assistant', engine: 'splash', label: `${expected.family} assistant`, bytes: assistant.sizeBytes, repo: expected.draftRepo }] : []),
    ] };
  };

  const answer = async (engine, probe, code, reason, alternative, { offer = false } = {}) => {
    const offered = offer || engine === 'splash' ? await splashOffer() : null;
    // The offer already knows about the assistant an uninstalled Splash would need too.
    const missing = engine === 'splash' && offered ? offered.missing : engine ? await missingParts(engine, probe, deps) : [];
    return {
      engine, requested, requestedBy, ready: Boolean(engine) && (engine === 'splash' ? splashReady : probe.ready),
      code, reason, missing, alternative, offer: engine === 'splash' ? null : offered, splash: publicSplash,
    };
  };

  if (requested === 'splash') {
    if (splash.state === 'supported') return answer('splash', splash, 'chosen', 'You chose Splash for this model.', otherAsAlternative);
    if (splash.state === 'unavailable') return answer('splash', splash, splash.code, splash.reason, otherAsAlternative);
    // A preference for every model gives way to a model it cannot run. A choice for this one does not.
    if (requestedBy === 'default' && other.runs) return answer(fallbackEngine, other, splash.code, splash.reason, null);
    return answer(null, splash, splash.code, splash.reason, otherAsAlternative);
  }
  if (requested !== 'auto') {
    const probe = requested === 'llama-cpp' ? llama : mlx;
    const reason = probe.runs ? `You chose ${ENGINE_LABELS[requested]} for this model.` : probe.reason;
    return answer(probe.runs ? requested : null, probe, probe.runs ? 'chosen' : 'format_mismatch', reason, splashAsAlternative ?? (requested === fallbackEngine ? null : otherAsAlternative));
  }

  // Automatic from here on.
  if (llama.runs && preferredEngine(format, requested, llama.engineId, saved) === 'llama-cpp') {
    if (llama.engineId && llama.engineId !== UPSTREAM_ENGINE_ID) {
      return answer('llama-cpp', llama, 'llama_fork', 'You selected a custom llama.cpp build in Models → Engine.', splashAsAlternative);
    }
    return answer('llama-cpp', llama, 'llama_settings', 'This model has load settings made for llama.cpp.', splashAsAlternative);
  }
  if (splash.state === 'supported') {
    return answer('splash', splash, splashReady ? 'splash' : 'splash_assistant', 'Splash supports this checkpoint on this Mac.', otherAsAlternative);
  }
  if (expected && !other.ready) {
    return answer('splash', splash, splash.code, `${splash.reason} The model header matches a supported family.`, otherAsAlternative);
  }
  if (other.runs) return answer(fallbackEngine, other, splash.code,
    splash.code === 'splash_host' ? (other.reason ?? 'This engine supports the selected format.') : splash.reason ?? '',
    splashAsAlternative, { offer: true });
  return answer(null, other, 'unsupported', other.reason, null);
}

/** Thrown when a load has to wait for a download a person has not agreed to. */
export class EngineSetupRequiredError extends Error {
  /** @param {EngineResolution} resolution */
  constructor(resolution) {
    const bytes = resolution.missing.reduce((sum, part) => sum + (part.bytes ?? 0), 0);
    const parts = resolution.missing.map((part) => part.label).join(' and ');
    super(resolution.engine
      ? `This model needs the ${parts || ENGINE_LABELS[resolution.engine]}${bytes ? ` (${bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`})` : ''} before it can load. Open Models and choose Load to set it up.`
      : [resolution.reason, resolution.alternative ? `Choose Automatic or ${ENGINE_LABELS[resolution.alternative.engine]} as its engine in Models.` : ''].filter(Boolean).join(' '));
    this.name = 'EngineSetupRequiredError';
    this.code = resolution.engine ? 'engine_setup_required' : 'engine_unsupported';
    this.resolution = resolution;
  }
}

/**
 * The engine to start right now. Automatic uses whatever is ready rather than make a chat wait
 * for a download nobody approved. An explicit choice is never replaced.
 * @param {Parameters<typeof resolveEngine>[0]} input
 */
export async function resolveEngineForStart(input, deps = {}) {
  const resolution = await resolveEngine(input, deps);
  if (resolution.engine && resolution.ready) return { engine: resolution.engine, reason: resolution.reason, resolution };
  if (resolution.requested === 'auto' && resolution.alternative?.ready) {
    return { engine: resolution.alternative.engine, resolution,
      reason: resolution.code === 'splash_assistant' ? 'Splash can run this model faster once its assistant is downloaded.' : resolution.reason };
  }
  throw new EngineSetupRequiredError(resolution);
}
