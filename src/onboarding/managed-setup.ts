/**
 * Managed models onboarding: hardware fit, download, engine setup and first load.
 */

import { selectProviderModel } from '../api/models';
import { getModels } from '../models/catalog';
import {
  fetchCachedModels,
  fetchHubFiles,
  fetchServeProfiles,
  resolveDownloadRepo,
  startModelDownload,
  startModelServe,
  subscribeDownloadProgress,
  type ServeRecord,
} from '../models/api-client';
import {
  fetchDownloadPlan,
  type DownloadPlan,
} from '../models/engines';
import { fetchHardware } from '../models/hardware-client';
import { buildLibrary, type LibraryModel } from '../models/library';
import type { HardwareSnapshot, ModelFitResult } from '../models/types';
import {
  artifactPathForFitRow,
  listModelsForHardware,
  pickRecommendedModel,
} from './managed-setup-core';

export {
  pickRecommendedModel,
  listModelsForHardware,
  artifactPathForFitRow,
} from './managed-setup-core';

export type ManagedSetupPhase =
  | 'idle'
  | 'probing'
  | 'installing-runtime'
  | 'downloading'
  | 'serving'
  | 'done'
  | 'error';

export interface ManagedSetupProgress {
  phase: ManagedSetupPhase;
  percent: number;
  message: string;
  error?: string;
}

export interface ManagedSetupResult {
  ok: boolean;
  providerId?: string;
  modelId?: string;
  modelLabel?: string;
  serve?: ServeRecord;
  error?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Wait for a model download job to finish. */
async function waitForDownload(
  jobId: string,
  onProgress: (progress: ManagedSetupProgress) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const unsub = subscribeDownloadProgress(jobId, (event) => {
      const total = event.totalBytes ?? 0;
      const pct =
        total > 0 ? Math.min(99, Math.round((event.bytesReceived / total) * 100)) : 40;
      onProgress({
        phase: 'downloading',
        percent: pct,
        message:
          event.status === 'running'
            ? `${event.stage === 'runtime' ? 'Setting up Splash' : event.stage === 'assistant' ? 'Downloading the assistant' : 'Downloading model'}… ${pct}%`
            : `Download ${event.status}`,
      });
      if (event.status === 'completed') {
        unsub();
        resolve();
      }
      if (event.status === 'failed' || event.status === 'cancelled') {
        unsub();
        reject(new Error(event.error || `Download ${event.status}`));
      }
    });
  });
}

/**
 * What downloading this model involves: its engine, and anything the engine adds.
 * Null when it cannot be worked out; the download then leaves extras for the first load.
 */
export async function describeManagedDownload(row: ModelFitResult): Promise<DownloadPlan | null> {
  try {
    const entry = (await getModels()).find((m) => m.name === row.name);
    const repoId = entry ? resolveDownloadRepo(entry) : null;
    if (!repoId) return null;
    const file = (await fetchHubFiles(repoId)).find((candidate) => candidate.quant === row.quant.toUpperCase() && !candidate.error);
    return file ? { ...await fetchDownloadPlan({ repoId, filename: file.filename, format: 'gguf' }), filename: file.filename } : null;
  } catch {
    return null;
  }
}

/** Load weights already in storage. The person agrees to an engine's download in a dialog, if it needs one. */
export async function runExistingModelSetup(
  model: LibraryModel,
  onProgress: (progress: ManagedSetupProgress) => void,
): Promise<ManagedSetupResult> {
  try {
    if (!model.path || !['GGUF', 'MLX'].includes(model.format) || model.incomplete) throw new Error('Choose a complete local model.');
    onProgress({ phase: 'probing', percent: 5, message: 'Checking this computer…' });
    const { ensureRuntimeForModel } = await import('../ui/models/runtime-install-prompt');
    if (!(await ensureRuntimeForModel(model))) throw new Error('Setup was cancelled. Choose the model again to continue.');
    onProgress({ phase: 'serving', percent: 85, message: `Loading ${model.name}…` });
    const serve = await startModelServe({
      modelPath: model.path, runtime: 'auto', modelLabel: model.format === 'MLX' ? model.path : model.name,
      libraryId: model.id, quant: model.quant, paramsB: model.paramsB ?? undefined,
      weightsGb: model.sizeBytes / 1024 ** 3, isMoe: model.isMoe, llama: { fit: true },
    });
    if (serve.status !== 'running') throw new Error(serve.error || 'The model did not start. Try again.');
    await selectProviderModel(serve.providerId, model.id);
    onProgress({ phase: 'done', percent: 100, message: 'Your model is ready.' });
    return { ok: true, providerId: serve.providerId, modelId: model.id, serve };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not load this model.';
    onProgress({ phase: 'error', percent: 0, message, error: message });
    return { ok: false, error: message };
  }
}

/** Download catalog GGUF when not already on disk. */
async function ensureModelDownloaded(
  row: ModelFitResult,
  onProgress: (progress: ManagedSetupProgress) => void,
  plan?: DownloadPlan | null,
): Promise<void> {
  const cached = await fetchCachedModels();
  if (await artifactPathForFitRow(row, cached, plan?.filename)) return;

  const entry = (await getModels()).find((m) => m.name === row.name);
  const repoId = entry ? resolveDownloadRepo(entry) : null;
  if (!repoId) {
    throw new Error(`No download source found for ${row.name}.`);
  }

  onProgress({ phase: 'downloading', percent: 32, message: `Downloading ${row.name}…` });
  const job = await startModelDownload({ repoId, quant: row.quant, filename: plan?.filename,
    accelerate: plan?.engine === 'splash', quote: plan ?? undefined });
  await waitForDownload(job.id, onProgress);
}

/** Set up the model's engine and start it with the balanced hardware profile. */
async function startRecommendedServe(
  row: ModelFitResult,
  hw: HardwareSnapshot,
  onProgress: (progress: ManagedSetupProgress) => void,
  filename?: string,
): Promise<ServeRecord> {
  const cached = await fetchCachedModels();
  const modelPath = await artifactPathForFitRow(row, cached, filename);
  if (!modelPath) {
    throw new Error('GGUF file not found after download.');
  }
  const model = (await buildLibrary(cached)).find((entry) => entry.path === modelPath);
  if (!model) throw new Error('Could not find this checkpoint in My models. Rescan local folders.');
  const libraryId = model.id;
  const { ensureRuntimeForModel } = await import('../ui/models/runtime-install-prompt');
  if (!await ensureRuntimeForModel(model)) throw new Error('Setup cancelled. The download is still in My models.');
  onProgress({ phase: 'serving', percent: 85, message: 'Starting model server…' });

  const modelLabel = row.name.split('/').pop() || row.name;
  const profiles = await fetchServeProfiles({
    model: modelLabel,
    quant: row.quant,
    params_b: row.params_b,
    weights_gb: row.size_gb,
    is_moe: row.is_moe,
  });
  const profile =
    profiles.profiles.find((p) => p.key === 'balanced') ?? profiles.profiles[0];

  const llama = profile
    ? {
        ctx: profile.ctx,
        cache_type: profile.cache_type,
        fit: true,
      }
    : { fit: true };

  return startModelServe({
    modelPath,
    runtime: 'auto',
    ...(libraryId ? { libraryId } : {}),
    modelLabel,
    profile: profile?.key ?? 'balanced',
    hardware: hw as unknown as Record<string, unknown>,
    quant: row.quant,
    paramsB: row.params_b,
    isMoe: row.is_moe,
    weightsGb: row.size_gb,
    llama,
  });
}

export interface ManagedSetupOptions {
  /** Catalog row to install; defaults to hardware recommendation. */
  model?: ModelFitResult;
  plan?: DownloadPlan | null;
}

/**
 * Full managed path: probe hardware, download the model with its engine, serve, select provider.
 */
export async function runManagedModelSetup(
  onProgress: (progress: ManagedSetupProgress) => void,
  options: ManagedSetupOptions = {},
): Promise<ManagedSetupResult> {
  try {
    onProgress({ phase: 'probing', percent: 2, message: 'Scanning hardware…' });
    const hw = await fetchHardware({ fresh: true });
    const row = options.model ?? (await pickRecommendedModel(hw));
    if (!row) {
      throw new Error('No catalog model fits this hardware. Try a local or cloud provider instead.');
    }

    onProgress({
      phase: 'probing',
      percent: 8,
      message: `Selected: ${row.name} (${row.quant}, ${row.fit_level.replace('_', ' ')})`,
    });

    await ensureModelDownloaded(row, onProgress, options.plan);
    const serve = await startRecommendedServe(row, hw, onProgress, options.plan?.filename);

    await selectProviderModel(serve.providerId, serve.libraryId ?? serve.modelLabel).catch(() => false);
    await sleep(400);

    onProgress({ phase: 'done', percent: 100, message: 'Model server is running.' });
    return {
      ok: true,
      providerId: serve.providerId,
      modelId: serve.libraryId ?? serve.modelLabel,
      modelLabel: serve.modelLabel,
      serve,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Managed setup failed';
    onProgress({ phase: 'error', percent: 0, message, error: message });
    return { ok: false, error: message };
  }
}
