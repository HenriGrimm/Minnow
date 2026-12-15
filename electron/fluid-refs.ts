/**
 * Validation of what the renderer sends the capture broker. Mirrors the Fluid
 * types in `src/electron.d.ts`; anything malformed is refused, never coerced.
 */

import { capText, type FluidRectLike } from './fluid-geometry.js';

export type FluidSourceRef =
  | { kind: 'preview'; instanceId: string; tabId: string }
  | { kind: 'window'; id: string; name: string }
  | { kind: 'screen'; id: string; displayId: string }
  | { kind: 'region'; screenId: string; displayId: string; rect: FluidRectLike };

export interface FluidSessionOptions {
  events: boolean;
  pointer: boolean;
  pill: boolean;
  stopAccelerator?: string;
  theme?: unknown;
}

export type FluidCommand = 'stop' | 'stop-send' | 'pause' | 'resume' | 'discard';

const ID = /^[\w:.\-]{1,200}$/;

function str(value: unknown, pattern = ID): string | null {
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function parseFluidSourceRef(raw: unknown): FluidSourceRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const ref = raw as Record<string, unknown>;
  switch (ref.kind) {
    case 'preview': {
      const instanceId = str(ref.instanceId);
      const tabId = str(ref.tabId);
      return instanceId && tabId ? { kind: 'preview', instanceId, tabId } : null;
    }
    case 'window': {
      const id = str(ref.id);
      if (!id || !id.startsWith('window:')) return null;
      return { kind: 'window', id, name: capText(ref.name, 200) };
    }
    case 'screen': {
      const id = str(ref.id);
      const displayId = typeof ref.displayId === 'string' ? ref.displayId.slice(0, 64) : '';
      return id && id.startsWith('screen:') ? { kind: 'screen', id, displayId } : null;
    }
    case 'region': {
      const screenId = str(ref.screenId);
      const displayId = typeof ref.displayId === 'string' ? ref.displayId.slice(0, 64) : '';
      const rect = ref.rect && typeof ref.rect === 'object' ? ref.rect as Record<string, unknown> : null;
      const x = finite(rect?.x);
      const y = finite(rect?.y);
      const width = finite(rect?.width);
      const height = finite(rect?.height);
      if (!screenId || !screenId.startsWith('screen:') || x === null || y === null || width === null || height === null) return null;
      return { kind: 'region', screenId, displayId, rect: { x, y, width, height } };
    }
    default:
      return null;
  }
}

/** Accelerators are short and made of key names joined by `+`. */
const ACCELERATOR = /^[A-Za-z0-9+]{1,64}$/;

export function parseFluidSessionOptions(raw: unknown): FluidSessionOptions | null {
  if (!raw || typeof raw !== 'object') return null;
  const opts = raw as Record<string, unknown>;
  const accelerator = typeof opts.stopAccelerator === 'string' && ACCELERATOR.test(opts.stopAccelerator)
    ? opts.stopAccelerator
    : undefined;
  return {
    events: opts.events === true,
    pointer: opts.pointer === true,
    pill: opts.pill === true,
    ...(accelerator ? { stopAccelerator: accelerator } : {}),
    ...(opts.theme && typeof opts.theme === 'object' ? { theme: opts.theme } : {}),
  };
}

export interface FluidSessionUpdate {
  elapsedMs: number;
  paused: boolean;
  level: number;
}

export function parseFluidSessionUpdate(raw: unknown): FluidSessionUpdate | null {
  if (!raw || typeof raw !== 'object') return null;
  const state = raw as Record<string, unknown>;
  const elapsedMs = finite(state.elapsedMs);
  if (elapsedMs === null || elapsedMs < 0) return null;
  const level = finite(state.level);
  return {
    elapsedMs,
    paused: state.paused === true,
    level: level === null ? 0 : Math.max(0, Math.min(1, level)),
  };
}
