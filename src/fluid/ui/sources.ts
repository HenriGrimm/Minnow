/** Pure source and budget helpers for the popover and the press path. */

import type { MinnowFluidSource, MinnowFluidSourceList } from '../../electron';
import { FLUID_DETAILS, type FluidDetail } from '../../lib/fluid-storyboard.mjs';
import { fluidImageTokens } from '../../lib/fluid-tokens.mjs';
import type { FluidChoice, FluidSourceRef } from '../types';

export function sameSourceRef(a: FluidSourceRef, b: FluidSourceRef): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'tab': return true;
    case 'preview': return b.kind === 'preview' && a.instanceId === b.instanceId && a.tabId === b.tabId;
    case 'window': return b.kind === 'window' && a.id === b.id;
    case 'screen': return b.kind === 'screen' && a.id === b.id;
    case 'region': return b.kind === 'region' && a.screenId === b.screenId &&
      a.rect.x === b.rect.x && a.rect.y === b.rect.y && a.rect.width === b.rect.width && a.rect.height === b.rect.height;
  }
}

function withSource(choice: FluidChoice, source: MinnowFluidSource): FluidChoice {
  return { ...choice, source: source.ref, label: source.label, ...(source.detail ? { detail: source.detail } : {}) };
}

/**
 * Re-find a remembered source in a fresh list. Desktop ids do not survive a
 * restart, so a window matches by id, then by title; a screen by id, then by
 * display. Null means the source is gone and the popover should reopen.
 */
export function resolveFluidSource(choice: FluidChoice, list: MinnowFluidSourceList): FluidChoice | null {
  const ref = choice.source;
  switch (ref.kind) {
    case 'tab':
      return choice;
    case 'preview': {
      const previews = list.minnow.filter((source) => source.ref.kind === 'preview');
      const exact = previews.find((source) => source.ref.kind === 'preview' && source.ref.instanceId === ref.instanceId && source.ref.tabId === ref.tabId);
      const sameInstance = previews.filter((source) => source.ref.kind === 'preview' && source.ref.instanceId === ref.instanceId);
      const found = exact ?? (sameInstance.length === 1 ? sameInstance[0] : undefined);
      return found ? withSource(choice, found) : null;
    }
    case 'window': {
      const found = list.windows.find((source) => source.ref.kind === 'window' && source.ref.id === ref.id)
        ?? list.windows.find((source) => source.ref.kind === 'window' && source.ref.name === ref.name);
      return found ? withSource(choice, found) : null;
    }
    case 'screen': {
      const found = list.screens.find((source) => source.ref.kind === 'screen' && source.ref.id === ref.id)
        ?? list.screens.find((source) => source.ref.kind === 'screen' && source.ref.displayId === ref.displayId);
      return found ? withSource(choice, found) : null;
    }
    case 'region': {
      const screen = list.screens.find((source) => source.ref.kind === 'screen' && source.ref.id === ref.screenId)
        ?? list.screens.find((source) => source.ref.kind === 'screen' && source.ref.displayId === ref.displayId);
      if (!screen || screen.ref.kind !== 'screen') return null;
      return { ...choice, source: { ...ref, screenId: screen.ref.id, displayId: screen.ref.displayId } };
    }
  }
}

/** One line under the popover header when a remembered source is gone. */
export function missingSourceNote(choice: FluidChoice): string {
  switch (choice.source.kind) {
    case 'window': return `${choice.label} is closed. Pick another source.`;
    case 'preview': return 'That preview tab is closed. Pick another source.';
    case 'screen': return `${choice.label} is disconnected. Pick another source.`;
    case 'region': return 'That display is disconnected. Select the region again.';
    default: return 'Pick a source to record.';
  }
}

export function regionLabel(rect: { width: number; height: number }): string {
  return `Region ${Math.round(rect.width)}×${Math.round(rect.height)}`;
}

/**
 * A minute of recording at each detail: the keyframe budget at 16:10, the
 * motion sheets a screen that moved for 20 s fills, and about 400 tokens of
 * words and events.
 */
export function fluidTokensPerMinute(detail: FluidDetail): number {
  const budget = FLUID_DETAILS[detail];
  const keyframes = budget.keyframes * fluidImageTokens(budget.keyframeLongEdge, Math.round(budget.keyframeLongEdge * 0.625));
  const frames = Math.min(budget.motionFrames, 20 * budget.motionFps);
  const sheets = budget.singleSheet ? Math.min(1, frames) : Math.ceil(frames / 12);
  return keyframes + sheets * fluidImageTokens(1024, 480) + 400;
}

export function defaultFluidChoice(source: { ref: FluidSourceRef; label: string; detail?: string }, base?: FluidChoice | null): FluidChoice {
  return {
    source: source.ref,
    label: source.label,
    ...(source.detail ? { detail: source.detail } : {}),
    micDeviceId: base ? base.micDeviceId : '',
    cursor: base?.cursor ?? true,
    systemSound: base?.systemSound ?? false,
    quality: base?.quality ?? 'standard',
  };
}
