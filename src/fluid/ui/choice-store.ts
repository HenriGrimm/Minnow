/**
 * What each chat remembers between presses. Managed chats persist only a few
 * fields through session saves, so the choice lives in this device's
 * localStorage: a source belongs to the machine that can see it anyway.
 */

import type { FluidChoice, FluidSourceRef } from '../types';

export const FLUID_CHOICE_STORAGE_KEY = 'minnow.fluid.choice.v1';
/** Chats remembered, most recently used first. */
export const FLUID_CHOICE_LIMIT = 200;

interface StoredChoices {
  version: 1;
  /** The popover's default for a chat that has none. */
  last?: FluidChoice;
  chats: Record<string, { at: number; choice: FluidChoice }>;
}

const QUALITIES = new Set(['glance', 'standard', 'detailed']);

function isRect(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const rect = value as Record<string, unknown>;
  return ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(rect[key]));
}

function isSourceRef(value: unknown): value is FluidSourceRef {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  const text = (key: string) => typeof ref[key] === 'string';
  switch (ref.kind) {
    case 'tab': return true;
    case 'preview': return text('instanceId') && text('tabId');
    case 'window': return text('id') && text('name');
    case 'screen': return text('id') && text('displayId');
    case 'region': return text('screenId') && text('displayId') && isRect(ref.rect);
    default: return false;
  }
}

export function isFluidChoice(value: unknown): value is FluidChoice {
  if (!value || typeof value !== 'object') return false;
  const choice = value as Record<string, unknown>;
  return isSourceRef(choice.source)
    && typeof choice.label === 'string'
    && (choice.detail === undefined || typeof choice.detail === 'string')
    && (choice.micDeviceId === null || typeof choice.micDeviceId === 'string')
    && typeof choice.cursor === 'boolean'
    && typeof choice.systemSound === 'boolean'
    && QUALITIES.has(choice.quality as string);
}

function storage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

function readAll(): StoredChoices {
  const empty: StoredChoices = { version: 1, chats: {} };
  let raw: unknown;
  try { raw = JSON.parse(storage()?.getItem(FLUID_CHOICE_STORAGE_KEY) || 'null'); } catch { return empty; }
  if (!raw || typeof raw !== 'object' || (raw as StoredChoices).version !== 1) return empty;
  const stored = raw as StoredChoices;
  const chats: StoredChoices['chats'] = {};
  for (const [chatId, row] of Object.entries(stored.chats ?? {})) {
    if (row && Number.isFinite(row.at) && isFluidChoice(row.choice)) chats[chatId] = row;
  }
  return { version: 1, chats, ...(isFluidChoice(stored.last) ? { last: stored.last } : {}) };
}

function writeAll(stored: StoredChoices): void {
  try { storage()?.setItem(FLUID_CHOICE_STORAGE_KEY, JSON.stringify(stored)); } catch { /* quota or private mode */ }
}

export function readFluidChoice(chatId: string): FluidChoice | null {
  return readAll().chats[chatId]?.choice ?? null;
}

export function readLastFluidChoice(): FluidChoice | null {
  return readAll().last ?? null;
}

export function saveFluidChoice(chatId: string, choice: FluidChoice, now = Date.now()): void {
  const stored = readAll();
  stored.chats[chatId] = { at: now, choice };
  stored.last = choice;
  const rows = Object.entries(stored.chats).sort((a, b) => b[1].at - a[1].at);
  stored.chats = Object.fromEntries(rows.slice(0, FLUID_CHOICE_LIMIT));
  writeAll(stored);
}

export function forgetFluidChoice(chatId: string): void {
  const stored = readAll();
  if (!stored.chats[chatId]) return;
  delete stored.chats[chatId];
  writeAll(stored);
}
