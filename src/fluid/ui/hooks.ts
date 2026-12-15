/**
 * The eager seam between the composer and Fluid's lazy UI. Send, the context
 * ring and the primary button read staged clips through here; nothing in this
 * file pulls the controller chunk. Until the controller loads there is nothing
 * staged, so every reader sees zero.
 */

import type { FluidMessageRef } from '../../lib/fluid-storyboard.mjs';

/** What the optimistic bubble shows for a clip that has no storyboard yet. */
export interface FluidLocalClipPreview {
  label: string;
  durationMs: number;
  /** Object URLs of the card's current tiles, in time order. */
  tiles: string[];
  transcript: string;
  videoUrl: string | null;
}

export interface FluidComposerController {
  isRecording: (chatId: string) => boolean;
  stagedCount: (chatId: string) => number;
  /** The card estimates, for the context ring's pending row. */
  stagedTokens: (chatId: string) => number;
  /** `storyboard: ''` marks a clip the optimistic bubble draws from the card. */
  pendingRefs: (chatId: string) => FluidMessageRef[];
  /** Freezes every staged clip; throws with the clip kept when one fails. */
  freezeForSend: (chatId: string) => Promise<FluidMessageRef[]>;
  /** The server accepted a message carrying these clips. */
  markSent: (chatId: string, clipIds: readonly string[]) => void;
  /** Send while recording: stop into the card, then send. */
  stopAndSend: (chatId: string) => void;
  localPreview: (clipId: string) => FluidLocalClipPreview | null;
  /** Repaint for the active chat (chat switch, streaming change). */
  sync: () => void;
}

let controller: FluidComposerController | null = null;
let idleSync: (() => void) | null = null;

export function registerFluidComposerController(next: FluidComposerController | null): void {
  controller = next;
}

/** The button paints itself from the stored choice until the controller loads. */
export function setFluidIdleSync(sync: (() => void) | null): void {
  idleSync = sync;
}

export function isFluidRecording(chatId: string | undefined): boolean {
  return Boolean(chatId && controller?.isRecording(chatId));
}

export function fluidStagedCount(chatId: string | undefined): number {
  return chatId && controller ? controller.stagedCount(chatId) : 0;
}

export function fluidStagedTokens(chatId: string | undefined): number {
  return chatId && controller ? controller.stagedTokens(chatId) : 0;
}

export function fluidPendingRefs(chatId: string): FluidMessageRef[] {
  return controller?.pendingRefs(chatId) ?? [];
}

export async function freezeFluidForSend(chatId: string): Promise<FluidMessageRef[]> {
  return controller ? controller.freezeForSend(chatId) : [];
}

export function markFluidSent(chatId: string, clipIds: readonly string[]): void {
  if (clipIds.length) controller?.markSent(chatId, clipIds);
}

/** True when the primary action belonged to Fluid (it stops and sends). */
export function runFluidPrimaryAction(chatId: string | undefined): boolean {
  if (!chatId || !controller?.isRecording(chatId)) return false;
  controller.stopAndSend(chatId);
  return true;
}

export function fluidLocalPreview(clipId: string): FluidLocalClipPreview | null {
  return controller?.localPreview(clipId) ?? null;
}

export function syncFluidComposer(): void {
  if (controller) controller.sync();
  else idleSync?.();
}

// ── Shortcut ─────────────────────────────────────────────────────────────────

/**
 * Start or stop for the active chat. Ctrl+Shift+Space switches input methods,
 * Mod+Shift+R reloads the shell, and Shift+Option letters type symbols on a
 * Mac, so Fluid takes Mod+Alt+R. The shell's reload handler ignores Alt.
 */
export const FLUID_SHORTCUT_CHORD = 'Mod+Alt+r';
/** Registered globally only while recording, and it only stops. */
export const FLUID_STOP_ACCELERATOR = 'CommandOrControl+Alt+R';

export function isMacFluidPlatform(): boolean {
  return typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);
}

export function fluidShortcutLabel(mac = isMacFluidPlatform()): string {
  return mac ? '⌘⌥R' : 'Ctrl+Alt+R';
}

/**
 * Option changes the character a Mac reports, so the physical key counts
 * there. Elsewhere Ctrl+Alt is AltGr on many layouts, so only the letter does.
 */
export function isFluidShortcut(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  mac = isMacFluidPlatform(),
): boolean {
  if (!event.altKey || event.shiftKey || event.ctrlKey === event.metaKey) return false;
  if (event.key?.toLowerCase() === 'r') return true;
  return mac && event.code === 'KeyR';
}
