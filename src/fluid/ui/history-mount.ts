/**
 * Eager stub for clips in user bubbles: reserves the space at once so the
 * transcript does not jump, then the lazy history chunk fills it in.
 */

import type { FluidMessageRef } from '../../lib/fluid-storyboard.mjs';

/** `[recording: Preview · 0:42]`: the server's text placeholder for a clip. */
const PLACEHOLDER_RE = /\[recording: [^\]\n]{1,120}? · \d+:\d{2}(?:\.\d)?\]/g;

/** The bubble draws the clip itself, so its placeholder leaves the prose. */
export function stripFluidPlaceholders(text: string): string {
  return text.replace(PLACEHOLDER_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

type FluidHistoryModule = typeof import('./history');
let historyPromise: Promise<FluidHistoryModule> | null = null;

export function loadFluidHistory(): Promise<FluidHistoryModule> {
  historyPromise ??= import('./history').catch((error: unknown) => {
    historyPromise = null;
    throw error;
  });
  return historyPromise;
}

export function mountFluidClips(bubble: HTMLElement, refs: readonly FluidMessageRef[]): void {
  if (!refs.length) return;
  const list = document.createElement('div');
  list.className = 'fluid-h-clips';
  for (const ref of refs) {
    const clip = document.createElement('div');
    clip.className = 'fluid-h-clip fluid-h-clip--loading';
    clip.dataset.clipId = ref.clipId;
    clip.dataset.storyboard = ref.storyboard;
    clip.setAttribute('aria-busy', 'true');
    list.append(clip);
  }
  bubble.classList.add('msg-bubble--fluid');
  bubble.prepend(list);
  void loadFluidHistory().then((m) => {
    for (const el of list.querySelectorAll<HTMLElement>('.fluid-h-clip')) m.hydrateFluidClip(el);
  }).catch(() => {
    for (const el of list.querySelectorAll<HTMLElement>('.fluid-h-clip')) {
      el.classList.remove('fluid-h-clip--loading');
      el.removeAttribute('aria-busy');
      el.textContent = 'Recording unavailable';
    }
  });
}
