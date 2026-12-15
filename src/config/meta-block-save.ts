import { isServerStorageMode } from './storage-mode';

/**
 * Save part of one or more meta blocks. The server merges each block field by
 * field, so sending only what changed never overwrites a field another window
 * (or a failed load) did not mean to touch. Throws when the save failed.
 */
export async function putMetaPatch(body: Record<string, unknown>): Promise<void> {
  const res = await fetch('/api/config/meta', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Config API ${res.status}`);
}

/**
 * The fields of `value` that `patch` names, as normalized in `value`. A
 * nested map (fallback roles, say) is sent as given in `patch`: the server
 * merges it entry by entry, and `value` holds the whole map built from a
 * copy that may be stale.
 */
export function pickPatchedFields<T extends object>(value: T, patch: Partial<T>): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(patch) as (keyof T)[]) {
    const changed = patch[key];
    if (changed === undefined) continue;
    const isMap = changed !== null && typeof changed === 'object' && !Array.isArray(changed);
    out[key] = isMap ? (changed as T[keyof T]) : value[key];
  }
  return out;
}

/**
 * Show a settings error toast. The toast module is imported lazily: settings
 * modules load early and in headless runs, and must not pull in the UI graph.
 */
export function showSettingsError(message: string): void {
  void import('../ui/toast')
    .then(({ showToast }) => showToast(message, 'error'))
    .catch(() => undefined);
}

/** Tell the user a settings save failed and was undone. */
export function showSettingsSaveFailed(label: string): void {
  showSettingsError(`Could not save ${label} to ~/.minnow. The change was undone.`);
}

/**
 * Save the fields of one `config.json` meta block that `patch` changed. The
 * server merges a block field by field, so a page built on a stale or
 * never-loaded copy cannot overwrite fields the user did not touch. When the
 * save fails, `revert` puts the previous value back and the user is told;
 * returns false in that case. Outside server storage mode this does nothing.
 */
export async function saveMetaBlockPatch<T extends object>(
  block: string,
  next: T,
  patch: Partial<T>,
  { label, revert }: { label: string; revert: () => void },
): Promise<boolean> {
  if (!isServerStorageMode()) return true;
  try {
    await putMetaPatch({ [block]: pickPatchedFields(next, patch) });
    return true;
  } catch {
    revert();
    showSettingsSaveFailed(label);
    return false;
  }
}
