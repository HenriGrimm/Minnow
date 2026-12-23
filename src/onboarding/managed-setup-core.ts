/**
 * Pure managed-model helpers (no browser API imports) — unit-testable.
 */

import { getModels } from '../models/catalog';
import { buildLibrary, type LibraryModel } from '../models/library';
import { resolveDownloadRepo, type CachedModelRow } from '../models/api-client';
import {
  defaultGpuGroupIndex,
  hardwareForGpuBudget,
  rankModels,
} from '../models/fit';
import type { HardwareSnapshot, ModelFitResult } from '../models/types';

/** Rank catalog rows for this machine (hardware-aware budget). */
export async function listModelsForHardware(
  hw: HardwareSnapshot,
  options: { limit?: number; fitOnly?: boolean; search?: string } = {},
): Promise<ModelFitResult[]> {
  const gpuIndex = defaultGpuGroupIndex(hw);
  const budgetHw = hardwareForGpuBudget(hw, gpuIndex);
  return rankModels(budgetHw, {
    limit: options.limit ?? 40,
    fitOnly: options.fitOnly ?? false,
    search: options.search || null,
    useCase: 'general',
  });
}

/** Pick the best-fitting catalog row for this machine. */
export async function pickRecommendedModel(
  hw: HardwareSnapshot,
): Promise<ModelFitResult | null> {
  const rows = await listModelsForHardware(hw, { limit: 8, fitOnly: true });
  return rows.find((row) => row.fit_level !== 'too_tight') ?? rows[0] ?? null;
}

/** A different quant or a projector in the same repo is not the requested download. */
export function matchingCheckpoint(
  models: LibraryModel[], repoId: string, quant: string, filename?: string,
): LibraryModel | undefined {
  return models.find(model => model.format === 'GGUF' && model.repoId === repoId && !model.incomplete &&
    model.path && model.quant.toUpperCase() === quant.toUpperCase() &&
    (!filename || model.path.replace(/\\/g, '/').endsWith(`/${filename}`)));
}

/** Use the scanner's paths for both managed files and Hugging Face snapshots. */
export async function artifactPathForFitRow(
  row: ModelFitResult,
  cached: CachedModelRow[],
  filename?: string,
): Promise<string | null> {
  const entry = (await getModels()).find((m) => m.name === row.name) ?? null;
  const repoId = entry ? resolveDownloadRepo(entry) : row.name.includes('/') ? row.name : null;
  if (!repoId) return null;
  return matchingCheckpoint(await buildLibrary(cached), repoId, row.quant, filename)?.path ?? null;
}
