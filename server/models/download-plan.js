/**
 * Everything a download involves, worked out before it starts: the model, the
 * engine that will run it, what that engine still needs, the space it takes and
 * the memory it wants on this machine.
 *
 * With Splash installed the answer comes from its own check of the remote
 * headers. Without it, the shape of the header says what to expect, and the
 * download asks the real question after the runtime arrives and before the
 * weights do.
 */

import { estimateSplashMemory, splashPreset } from '../../src/models/splash-settings.mjs';
import { freeBytesAt } from '../runtime/disk-space.js';
import { detectHardware } from '../system/hardware.js';
import { getInstallStatus as getMlxStatus, isMlxSupported } from '../servers/mlx-lm.js';
import { getDefaultEngine, preferredEngine, RUNTIME_BYTES } from './engine-resolver.js';
import { groupGgufFiles } from './hf-files.js';
import { listRepoFilesRecursive, resolveHfTokenAsync, validateRepoFilePath } from './hf-client.js';
import { readHubGgufMetadata } from './hf-gguf-meta.js';
import { isLlamaRuntimeInstallable, resolveLlamaServer } from './llama-runtime.js';
import { getModelsRoot } from './paths.js';
import { describeAssistant, findInstalledAssistant } from './splash/assistants.js';
import { inspectRemoteModel } from './splash/compat.js';
import { configShape, expectedSplashFamily, ggufShape } from './splash/hints.js';
import { getSplashStatus } from './splash/runtime.js';
import { validateRepoId } from './validate.js';

/** Context the memory figure allows for. The same default Discover judges fit with. */
const PLAN_CONTEXT = 16_384;

async function fetchRepoConfig(repoId) {
  const token = await resolveHfTokenAsync();
  const res = await fetch(`https://huggingface.co/${repoId}/resolve/main/config.json`, {
    headers: { 'User-Agent': 'Minnow/1.0', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Could not read the model's configuration (HTTP ${res.status}).`);
  return res.json();
}

const defaults = {
  list: listRepoFilesRecursive, splashStatus: getSplashStatus, inspect: inspectRemoteModel, assistant: findInstalledAssistant,
  describeAssistant, ggufMeta: readHubGgufMetadata, config: fetchRepoConfig, llama: resolveLlamaServer,
  llamaInstallable: isLlamaRuntimeInstallable, mlxSupported: isMlxSupported, mlxStatus: getMlxStatus, defaultEngine: getDefaultEngine,
  freeBytes: () => freeBytesAt(getModelsRoot()), hardware: detectHardware,
};

/**
 * @typedef {object} DownloadPlan
 * @property {'splash' | 'llama-cpp' | 'mlx-lm' | null} engine
 * @property {'verified' | 'expected' | 'fallback' | 'unsupported'} compatibility `expected` is settled during the download.
 * @property {string} reason
 * @property {string | null} family
 * @property {number | null} modelBytes Weights and, for a GGUF, its vision projector.
 * @property {number} assistantBytes Still to download. 0 when it is installed or not needed.
 * @property {number} runtimeBytes Still to download.
 * @property {number | null} totalBytes
 * @property {number | null} freeBytes
 * @property {number | null} memoryBytes Estimated with a 16K context. Null when the engine has its own estimate.
 * @property {boolean | null} fitsMemory
 * @property {string | null} assistantRepo
 * @property {string | null} note
 */

/**
 * @param {{ repoId: string, filename?: string, format?: 'gguf' | 'mlx' }} input
 * @returns {Promise<DownloadPlan>}
 */
export async function planDownload(input, explicitDeps = {}) {
  const deps = { ...defaults, ...explicitDeps };
  const repoId = validateRepoId(input.repoId);
  const format = input.format === 'mlx' ? 'mlx' : 'gguf';
  const [listed, status, preference, free] = await Promise.all([deps.list(repoId), deps.splashStatus(), deps.defaultEngine(), deps.freeBytes()]);

  let files = null;
  let projector = null;
  let modelBytes = null;
  if (format === 'gguf') {
    if (!input.filename) throw new Error('Choose a GGUF file.');
    validateRepoFilePath(input.filename);
    const group = groupGgufFiles(listed).find((entry) => entry.filename === input.filename || entry.files.includes(input.filename));
    if (!group || group.error) throw new Error(group?.error ?? 'That file is no longer in the repository. Refresh and choose again.');
    projector = group.projector ?? null;
    files = group.files.filter((file) => file !== projector);
    modelBytes = group.sizeBytes;
  } else {
    const wanted = listed.filter((file) => !/\.(?:gguf|pth|bin)$|^original\//i.test(file.path));
    modelBytes = wanted.reduce((sum, file) => sum + (file.size ?? 0), 0) || null;
  }

  const plan = {
    engine: null, compatibility: 'unsupported', reason: '', family: null, modelBytes, assistantBytes: 0, runtimeBytes: 0,
    totalBytes: modelBytes, freeBytes: free, memoryBytes: null, fitsMemory: null, assistantRepo: null, note: null,
  };

  const withSplash = async (family, draftRepo, compatibility, reason, answer) => {
    const installed = await deps.assistant(draftRepo);
    const assistant = installed ?? await deps.describeAssistant(draftRepo);
    const weightBytes = Number(answer?.weight_bytes?.original) || modelBytes || 0;
    const memoryBytes = estimateSplashMemory({ weightBytes, assistantBytes: assistant.sizeBytes, contextTokens: PLAN_CONTEXT,
      kvFormat: splashPreset('balanced', family, answer?.facts).kv_format });
    const budget = Number(answer?.memory_budget_bytes) || 0;
    if (budget && !answer?.facts?.experts && estimateSplashMemory({
      weightBytes, assistantBytes: assistant.sizeBytes, contextTokens: 0,
    }) > budget) {
      refusal = 'This checkpoint and its assistant exceed the available GPU memory.';
      return;
    }
    Object.assign(plan, {
      engine: 'splash', compatibility, reason, family, assistantRepo: draftRepo,
      assistantBytes: installed ? 0 : assistant.sizeBytes, runtimeBytes: status.installed ? 0 : status.downloadBytes,
      memoryBytes, fitsMemory: budget ? memoryBytes <= budget || Boolean(answer?.facts?.experts) : null,
      note: answer?.vision_note ? `Text only: Splash cannot read this download's ${format === 'gguf' ? 'vision projector' : 'vision weights'}.` : null,
    });
  };

  const llama = format === 'gguf' ? await deps.llama() : null;
  // The same rules a load follows: a chosen engine and a custom llama.cpp build come first.
  const wantsSplash = preferredEngine(format, preference, llama?.engineId) === 'splash';
  let refusal = status.supported ? null : status.reason;
  if (status.supported && wantsSplash) {
    try {
      if (status.installed) {
        const answer = await deps.inspect({ repoId, files: files ?? undefined, mmproj: projector });
        if (!answer.supported) refusal = `Splash does not support this model: ${answer.reason}`;
        // Images would be lost, and llama.cpp keeps them.
        else if (projector && !answer.vision) refusal = 'Splash cannot read images with this model.';
        else await withSplash(answer.family, answer.facts.draft_repo, 'verified', 'Splash checked this model and supports it.', answer);
      } else {
        const meta = format === 'gguf' ? await deps.ggufMeta(repoId, files[0]) : null;
        const shape = meta ? ggufShape(meta) : configShape(await deps.config(repoId));
        const expected = expectedSplashFamily(format, shape);
        // An n-gram embedding table is read from disk as it is needed, so it is not memory.
        const resident = meta ? (Number(meta.layerBytes) || 0) + (Number(meta.fixedBytes) || 0) : 0;
        if (expected) {
          await withSplash(expected.family, expected.draftRepo, 'expected', 'Splash should run this model. Minnow checks before the weights download.',
            resident ? { weight_bytes: { original: resident } } : null);
        }
        else refusal = 'Splash is not known to support this model.';
      }
    } catch (err) {
      refusal = `Splash could not check this model: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (plan.engine !== 'splash') {
    if (format === 'gguf') {
      const ready = Boolean(llama.path);
      if (ready || deps.llamaInstallable()) {
        Object.assign(plan, { engine: 'llama-cpp', compatibility: 'fallback', reason: refusal ?? 'llama.cpp runs this model.', runtimeBytes: ready ? 0 : RUNTIME_BYTES['llama-cpp'] });
      } else plan.reason = llama.reason ?? 'Minnow has no llama.cpp build for this computer.';
    } else if (deps.mlxSupported()) {
      const installed = (await deps.mlxStatus()).installed === true;
      Object.assign(plan, { engine: 'mlx-lm', compatibility: 'fallback', reason: refusal ?? 'The MLX runtime runs this model.', runtimeBytes: installed ? 0 : RUNTIME_BYTES['mlx-lm'] });
      if (!installed) plan.note = 'Minnow asks before it installs the MLX runtime, when you first load this model.';
    } else plan.reason = 'MLX models need an Apple silicon Mac.';
  }
  if (plan.engine && plan.modelBytes && (!plan.memoryBytes || plan.fitsMemory == null)) {
    const hardware = await deps.hardware().catch(() => null);
    plan.memoryBytes ??= Math.round(plan.modelBytes * 1.1 + 1024 ** 3);
    const available = Number(hardware?.availableRamGb) + (hardware?.unifiedMemory ? 0 : Number(hardware?.gpuVramGb ?? 0));
    if (available > 0) plan.fitsMemory = plan.memoryBytes <= available * 1024 ** 3;
  }
  plan.totalBytes = modelBytes == null ? null : modelBytes + plan.assistantBytes + plan.runtimeBytes;
  return plan;
}

/**
 * After the runtime is in place and before the weights: is the assistant really the one this
 * model needs? Null when Splash turns the model down, so nothing more is downloaded for it.
 */
export async function settleAcceleration({ repoId, files, projector }, deps = {}) {
  const answer = await (deps.inspect ?? inspectRemoteModel)({ repoId, files: files?.length ? files : undefined, mmproj: projector ?? null });
  if (!answer.supported || (projector && !answer.vision)) {
    return { assistantRepo: null, reason: answer.supported ? 'Splash cannot read images with this model.' : answer.reason };
  }
  return { assistantRepo: answer.facts.draft_repo, reason: null };
}
