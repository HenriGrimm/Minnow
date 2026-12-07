/**
 * In-flight llama.cpp `prompt_progress` from a Minnow-owned completion.
 *
 * `/slots` has no prompt total, so Local Server can only show a prefill percent
 * when this overlay is live. External `curl` traffic keeps an honest token count.
 */

import type { ServeActivity } from './api-client';

export interface InFlightPromptOverlay {
  serveId: string | null;
  libraryId: string | null;
  modelLabel: string;
  processed: number;
  total: number;
  cache: number;
  /** Live generated-token count; 0 during prefill. */
  predictedN: number;
}

let overlay: InFlightPromptOverlay | null = null;
const remoteOverlays = new Map<string, InFlightPromptOverlay>();
let channel: BroadcastChannel | null = null;
const sourceId = Math.random().toString(36).slice(2);
const listeners = new Set<() => void>();

// Each renderer owns its own stream. Never echo received updates or let an idle
// Models window clear another renderer's progress when its own request finishes.
function ensureChannel(): void {
  if (channel || typeof window === 'undefined' || typeof BroadcastChannel !== 'function') return;
  channel = new BroadcastChannel('minnow:in-flight-prompt');
  channel.onmessage = ({ data }) => {
    if (!data || typeof data.source !== 'string' || data.source === sourceId) return;
    if (data.type === 'request') {
      if (overlay) channel?.postMessage({ type: 'update', source: sourceId, overlay });
      return;
    }
    if (data.type !== 'update') return;
    remoteOverlays.delete(data.source);
    if (data.overlay) remoteOverlays.set(data.source, data.overlay);
    emit();
  };
  // Node keeps a referenced channel alive forever; a renderer never needs it to.
  (channel as BroadcastChannel & { unref?: () => void }).unref?.();
  channel.postMessage({ type: 'request', source: sourceId });
  window.addEventListener('pagehide', () => {
    channel?.postMessage({ type: 'update', source: sourceId, overlay: null });
    channel?.close();
    channel = null;
    remoteOverlays.clear();
  }, { once: true });
}

function emit(): void {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {}
  }
}

/** Current overlay, or null when Minnow is not pre-filling a prompt. */
export function getInFlightPromptOverlay(): InFlightPromptOverlay | null {
  ensureChannel();
  return overlay ?? [...remoteOverlays.values()].at(-1) ?? null;
}

export function setInFlightPromptOverlay(next: InFlightPromptOverlay | null): void {
  ensureChannel();
  overlay = next;
  channel?.postMessage({ type: 'update', source: sourceId, overlay });
  emit();
}

export function subscribeInFlightPromptOverlay(listener: () => void): () => void {
  ensureChannel();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True when this serve's busy slot is the Minnow completion that published the overlay. */
export function overlayMatchesActivity(
  activity: ServeActivity,
  current: InFlightPromptOverlay | null,
): boolean {
  if (!current) return false;
  if (current.serveId && current.serveId === activity.serveId) return true;
  if (current.libraryId && activity.libraryId && current.libraryId === activity.libraryId) {
    return true;
  }
  if (current.modelLabel && activity.libraryId && current.modelLabel === activity.libraryId) {
    return true;
  }
  if (current.libraryId && activity.modelLabel && current.libraryId === activity.modelLabel) {
    return true;
  }
  if (current.modelLabel && activity.modelLabel && current.modelLabel === activity.modelLabel) {
    return true;
  }
  return false;
}

/** Drop the overlay when the Minnow-owned stream ends. */
export function clearInFlightPromptOverlay(): void {
  if (!overlay) return;
  setInFlightPromptOverlay(null);
}
