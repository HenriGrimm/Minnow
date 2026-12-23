export type EngineUpdateKind = 'splash' | 'mlx-lm' | 'mlx-vlm' | 'llama-cpp';
export const ENGINE_UPDATE_KINDS: ReadonlySet<string> = new Set<EngineUpdateKind>(['splash', 'mlx-lm', 'mlx-vlm', 'llama-cpp']);
export interface EngineUpdateItem {
  kind: EngineUpdateKind;
  label: string;
  installedVersion: string | null;
  latestVersion: string | null;
  state: 'available' | 'current' | 'unavailable';
}

export interface EngineUpdateCheck {
  engines: EngineUpdateItem[];
  installing: EngineUpdateKind[];
  checkedAt: number;
}

export async function checkEngineUpdates(refresh: boolean): Promise<EngineUpdateCheck | null> {
  const res = await fetch(`/api/models/engines/updates${refresh ? '?refresh=1' : ''}`, {
    cache: 'no-store', signal: AbortSignal.timeout(25_000),
  });
  if (res.status === 403) return null;
  if (!res.ok) throw new Error('Could not check engine updates.');
  return res.json();
}

export async function installEngineUpdate(kind: EngineUpdateKind): Promise<{ installedVersion: string }> {
  const res = await fetch(`/api/models/engines/${kind}/update`, { method: 'POST' });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.installedVersion) throw new Error(body?.error || 'Could not update the engine.');
  return body;
}
