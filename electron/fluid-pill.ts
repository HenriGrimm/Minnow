/**
 * The floating pill: control for a recording of a window, screen or region,
 * which pulls the user out of Minnow. Top centre of the captured display,
 * always on top, content-protected so it never appears in the recording, and
 * never takes focus from what is being recorded.
 */

import type { BrowserWindow, Display } from 'electron';

import { pillPosition } from './fluid-geometry.js';
import {
  FLUID_PILL_SIZE,
  parsePillCommand,
  pillUpdateScript,
  renderPillHtml,
  sanitizePillTheme,
  type FluidPillCommand,
  type FluidPillState,
} from './fluid-pages.js';
import { closeFluidWindow, createFluidOverlayWindow } from './fluid-windows.js';

const UPDATE_INTERVAL_MS = 100;

export class FluidPill {
  private readonly win: BrowserWindow;
  private latest: FluidPillState = { elapsedMs: 0, paused: false, level: 0 };
  private pushed = '';
  private timer: ReturnType<typeof setInterval> | null = null;
  private loaded = false;

  constructor(display: Display, theme: unknown, onCommand: (command: FluidPillCommand) => void) {
    const position = pillPosition(display.workArea, FLUID_PILL_SIZE);
    this.win = createFluidOverlayWindow({
      bounds: { ...position, ...FLUID_PILL_SIZE },
      html: renderPillHtml(sanitizePillTheme(theme)),
      focusable: false,
      title: 'Fluid recording',
      onHash: (url) => {
        const command = parsePillCommand(url);
        if (command) onCommand(command);
      },
    });
    // Movable so it can be dragged off something it covers.
    this.win.setMovable(true);
    this.win.webContents.once('did-finish-load', () => {
      this.loaded = true;
      this.push();
    });
    this.win.once('ready-to-show', () => {
      if (!this.win.isDestroyed()) this.win.showInactive();
    });
    this.timer = setInterval(() => this.push(), UPDATE_INTERVAL_MS);
  }

  update(state: FluidPillState): void {
    this.latest = state;
  }

  private push(): void {
    if (!this.loaded || this.win.isDestroyed()) return;
    const script = pillUpdateScript(this.latest);
    if (script === this.pushed) return;
    this.pushed = script;
    void this.win.webContents.executeJavaScript(script, false).catch(() => {});
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    closeFluidWindow(this.win);
  }
}
