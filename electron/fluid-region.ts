/**
 * Region recording: a dimmed overlay on every display to drag a box, then a
 * click-through outline around the box while it records. Both are
 * content-protected, so neither shows up in the capture.
 */

import { desktopCapturer, screen, type BrowserWindow, type Display } from 'electron';

import { matchScreenSourceToDisplay, normalizeRegionRect, outlineBounds, type FluidRectLike } from './fluid-geometry.js';
import {
  FLUID_OUTLINE_STROKE,
  parseRegionPickerMessage,
  renderOutlineHtml,
  renderRegionPickerHtml,
} from './fluid-pages.js';
import { closeFluidWindow, createFluidOverlayWindow } from './fluid-windows.js';

export interface FluidRegionPick {
  kind: 'region';
  screenId: string;
  displayId: string;
  rect: FluidRectLike;
}

let activePick: Promise<FluidRegionPick | null> | null = null;
let cancelActivePick: (() => void) | null = null;

/** The desktop capturer screen source for a display, or null. */
export async function screenSourceIdForDisplay(display: Display): Promise<string | null> {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  const displays = screen.getAllDisplays();
  for (const source of sources) {
    const match = matchScreenSourceToDisplay(source, displays);
    if (match?.display.id === display.id) return source.id;
  }
  return null;
}

/** Cancel an open picker (its owner went away). */
export function cancelRegionPick(): void {
  cancelActivePick?.();
}

/** One picker at a time: a second call while one is open shares its result. */
export function pickRegion(): Promise<FluidRegionPick | null> {
  if (activePick) return activePick;
  activePick = runPicker().finally(() => {
    activePick = null;
    cancelActivePick = null;
  });
  return activePick;
}

function runPicker(): Promise<FluidRegionPick | null> {
  return new Promise((resolve) => {
    const windows: { win: BrowserWindow; display: Display }[] = [];
    let settled = false;

    const finish = (result: { display: Display; rect: FluidRectLike } | null): void => {
      if (settled) return;
      settled = true;
      for (const { win } of windows) closeFluidWindow(win);
      if (!result) {
        resolve(null);
        return;
      }
      void screenSourceIdForDisplay(result.display).then(
        (screenId) => resolve(screenId
          ? { kind: 'region', screenId, displayId: String(result.display.id), rect: result.rect }
          : null),
        () => resolve(null),
      );
    };
    cancelActivePick = () => finish(null);

    const cursor = screen.getCursorScreenPoint();
    const under = screen.getDisplayNearestPoint(cursor);
    for (const display of screen.getAllDisplays()) {
      const win = createFluidOverlayWindow({
        bounds: display.bounds,
        html: renderRegionPickerHtml(),
        focusable: true,
        title: 'Select a region',
        onHash: (url) => {
          const message = parseRegionPickerMessage(url);
          if (!message) return;
          if (message.kind === 'cancel') {
            finish(null);
            return;
          }
          const rect = normalizeRegionRect(message.start, message.end, display.bounds);
          // Too small to be a region: a stray click. Keep the picker open.
          if (rect) finish({ display, rect });
        },
      });
      // Exactly the display, even where the OS would shrink a window to its work area.
      win.once('ready-to-show', () => {
        if (win.isDestroyed() || settled) return;
        win.setBounds(display.bounds);
        if (display.id === under.id) {
          win.show();
          win.focus();
        } else {
          win.showInactive();
        }
      });
      win.on('closed', () => {
        if (!settled) finish(null);
      });
      windows.push({ win, display });
    }
    if (!windows.length) finish(null);
  });
}

/** A click-through frame just outside a recorded region. */
export class FluidRegionOutline {
  private readonly win: BrowserWindow;

  constructor(display: Display, rect: FluidRectLike, accent: string | undefined) {
    this.win = createFluidOverlayWindow({
      bounds: outlineBounds(display.bounds, rect, FLUID_OUTLINE_STROKE),
      html: renderOutlineHtml(accent ?? ''),
      focusable: false,
      clickThrough: true,
      title: 'Fluid region',
    });
    this.win.once('ready-to-show', () => {
      if (!this.win.isDestroyed()) this.win.showInactive();
    });
  }

  close(): void {
    closeFluidWindow(this.win);
  }
}
