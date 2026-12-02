import type { Chat } from '../types';
import { getWorkspacePath } from './workspace';

export const SURFACE_PREFERENCES_PREFIX = 'minnow.graphite.surfaces.v1';

export function chatSurfacePreferenceKey(chat: Pick<Chat, 'id' | 'workspacePath'>): string {
  return `${SURFACE_PREFERENCES_PREFIX}.thread.${JSON.stringify([chat.workspacePath || getWorkspacePath(), chat.id])}`;
}

export function readSurfacePreference(key: string): unknown {
  try {
    const value = localStorage.getItem(key);
    return value === null ? undefined : JSON.parse(value);
  } catch { return undefined; }
}

export function writeSurfacePreference(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Layout preferences are best effort. */ }
}

/** Saved tabs keep an unsent chat reachable on this device. An empty launcher doesn't. */
export function hasOpenChatSurfaces(chat: Chat): boolean {
  const saved = readSurfacePreference(chatSurfacePreferenceKey(chat)) as { open?: unknown } | undefined;
  return Array.isArray(saved?.open) && saved.open.some(tab => typeof tab === 'string' && tab.length > 0);
}
