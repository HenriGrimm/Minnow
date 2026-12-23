import type { LibraryModel } from '../../models/library';
import { isRetryableServeStatus, settingsForServeRetry } from '../../models/serve-status';
import { settingsFor } from './inspector';
import { ensureRuntimeForModel } from './runtime-install-prompt';
import { loadModel, serveForModel } from './store';

/** The library and its quick controls use the same draft, install prompt and retry plan. */
export function libraryLaunchSettings(model: LibraryModel) {
  const serve = serveForModel(model);
  const base = settingsFor(model);
  return serve && isRetryableServeStatus(serve.status) ? settingsForServeRetry(serve, base) : base;
}

export async function launchLibraryModel(model: LibraryModel): Promise<boolean> {
  if (!(await ensureRuntimeForModel(model))) return false;
  await loadModel(model, libraryLaunchSettings(model));
  return true;
}
