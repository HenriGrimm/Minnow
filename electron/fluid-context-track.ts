/**
 * Fluid's context track: timestamped events beside the recording instead of
 * data drawn into pixels (`documentation/plans/fluid.md` § "The context track").
 *
 * - Preview guests: clicks with the element under them, the pointer, console
 *   errors and warnings, uncaught exceptions, navigations, failed requests.
 * - Screens and regions: the pointer, polled from the OS.
 * - Other apps' windows: nothing (Electron gives no window bounds).
 *
 * Events are batched and handed to `emit` every 200 ms.
 */

import { screen, type Display, type Session, type WebContents } from 'electron';

import {
  FluidEventBatcher,
  completedEvent,
  consoleEvent,
  elementAtPointScript,
  failedEvent,
  navigateEvent,
  normalizeClickTarget,
  type FluidClickTarget,
  type FluidContextEvent,
} from './fluid-context-events.js';
import { mapScreenPointToSource, mapViewPointToSource, type FluidRectLike } from './fluid-geometry.js';

const FLUSH_MS = 200;
const POINTER_POLL_MS = 33;
const CLICK_TARGET_TIMEOUT_MS = 400;
/** An isolated world of our own, so page scripts never see the lookup. */
const FLUID_ISOLATED_WORLD_ID = 1_729;

export type FluidContextEmit = (events: FluidContextEvent[]) => void;

export interface FluidContextTrack {
  stop: () => void;
}

function startBatching(emit: FluidContextEmit): { batcher: FluidEventBatcher; stop: () => void } {
  const batcher = new FluidEventBatcher();
  const timer = setInterval(() => {
    const events = batcher.flush();
    if (events.length) emit(events);
  }, FLUSH_MS);
  return {
    batcher,
    stop: () => {
      clearInterval(timer);
      const rest = batcher.flush();
      if (rest.length) emit(rest);
    },
  };
}

// ── Network (one listener per session, shared by every recorded guest) ──────

type NetworkSink = (event: FluidContextEvent) => void;

/**
 * `session.webRequest` keeps one listener per event, so a second
 * `onCompleted` would silently replace the first. The preview partition only
 * uses `onBeforeRequest` (preview-session.ts); Fluid owns `onCompleted` and
 * `onErrorOccurred` there, installs them while at least one guest is recorded
 * and clears them after.
 */
const networkSinks = new Map<Session, Map<number, Set<NetworkSink>>>();

function addNetworkSink(ses: Session, webContentsId: number, sink: NetworkSink): () => void {
  let byGuest = networkSinks.get(ses);
  if (!byGuest) {
    byGuest = new Map();
    networkSinks.set(ses, byGuest);
    const dispatch = (id: number | undefined, event: FluidContextEvent | null): void => {
      if (!event || typeof id !== 'number') return;
      for (const target of networkSinks.get(ses)?.get(id) ?? []) target(event);
    };
    ses.webRequest.onCompleted((details) => {
      dispatch(details.webContentsId, completedEvent(details, Date.now()));
    });
    ses.webRequest.onErrorOccurred((details) => {
      dispatch(details.webContentsId, failedEvent(details, Date.now()));
    });
  }
  let sinks = byGuest.get(webContentsId);
  if (!sinks) {
    sinks = new Set();
    byGuest.set(webContentsId, sinks);
  }
  sinks.add(sink);
  return () => {
    const guests = networkSinks.get(ses);
    const set = guests?.get(webContentsId);
    set?.delete(sink);
    if (set && set.size === 0) guests?.delete(webContentsId);
    if (guests && guests.size === 0) {
      networkSinks.delete(ses);
      ses.webRequest.onCompleted(null);
      ses.webRequest.onErrorOccurred(null);
    }
  };
}

// ── Preview guests ───────────────────────────────────────────────────────────

async function clickTarget(guest: WebContents, x: number, y: number): Promise<FluidClickTarget | undefined> {
  if (guest.isDestroyed()) return undefined;
  const zoom = guest.getZoomFactor() || 1;
  const lookup = guest.executeJavaScriptInIsolatedWorld(
    FLUID_ISOLATED_WORLD_ID,
    [{ code: elementAtPointScript(x / zoom, y / zoom) }],
    false,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), CLICK_TARGET_TIMEOUT_MS); });
  try {
    return normalizeClickTarget(await Promise.race([lookup, timeout]));
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface PreviewTrackOptions {
  events: boolean;
  pointer: boolean;
  /** Guest view size in DIP; input-event points are relative to it. */
  viewSize: () => { width: number; height: number } | null;
  emit: FluidContextEmit;
}

export function startPreviewTrack(guest: WebContents, options: PreviewTrackOptions): FluidContextTrack {
  const { batcher, stop: stopBatching } = startBatching(options.emit);
  const cleanups: (() => void)[] = [];
  let stopped = false;
  // Clicks whose target lookup is still running. Stop sends them without one,
  // so a click in the last 400 ms of a recording is never lost.
  const pendingClicks = new Set<Extract<FluidContextEvent, { kind: 'click' }>>();

  const onInput = (_event: unknown, input: Electron.InputEvent): void => {
    if (stopped) return;
    const type = input.type;
    if (type !== 'mouseDown' && type !== 'mouseMove') return;
    const mouse = input as Electron.MouseInputEvent;
    const size = options.viewSize();
    if (!size) return;
    const at = Date.now();
    const point = mapViewPointToSource({ x: mouse.x, y: mouse.y }, size);
    if (!point) return;
    if (type === 'mouseMove') {
      if (options.pointer) batcher.push({ at, kind: 'pointer', x: point.x, y: point.y });
      return;
    }
    if (options.pointer) batcher.push({ at, kind: 'pointer', x: point.x, y: point.y });
    if (!options.events && !options.pointer) return;
    const button = mouse.button === 'right' || mouse.button === 'middle' ? mouse.button : 'left';
    if (!options.events) {
      batcher.push({ at, kind: 'click', x: point.x, y: point.y, button });
      return;
    }
    const click: Extract<FluidContextEvent, { kind: 'click' }> = { at, kind: 'click', x: point.x, y: point.y, button };
    pendingClicks.add(click);
    void clickTarget(guest, mouse.x, mouse.y).then((target) => {
      if (stopped || !pendingClicks.delete(click)) return;
      batcher.push({ ...click, ...(target ? { target } : {}) });
    });
  };
  guest.on('input-event', onInput);
  cleanups.push(() => guest.off('input-event', onInput));

  if (options.events) {
    const onConsole = (details: Electron.Event<Electron.WebContentsConsoleMessageEventParams>): void => {
      if (stopped) return;
      batcher.push(consoleEvent({
        level: details.level,
        message: details.message,
        sourceId: details.sourceId,
        lineNumber: details.lineNumber,
      }, Date.now()));
    };
    guest.on('console-message', onConsole);
    cleanups.push(() => guest.off('console-message', onConsole));

    const onNavigate = (_event: unknown, url: string): void => {
      if (stopped) return;
      batcher.push(navigateEvent(url, guest.isDestroyed() ? '' : guest.getTitle(), Date.now()));
    };
    const onInPage = (_event: unknown, url: string, isMainFrame: boolean): void => {
      if (isMainFrame) onNavigate(_event, url);
    };
    guest.on('did-navigate', onNavigate);
    guest.on('did-navigate-in-page', onInPage);
    cleanups.push(() => {
      guest.off('did-navigate', onNavigate);
      guest.off('did-navigate-in-page', onInPage);
    });

    cleanups.push(addNetworkSink(guest.session, guest.id, (event) => {
      if (!stopped) batcher.push(event);
    }));
  }

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    for (const cleanup of cleanups.splice(0)) {
      try { cleanup(); } catch { /* guest already gone */ }
    }
    for (const click of pendingClicks) batcher.push(click);
    pendingClicks.clear();
    stopBatching();
  };
  guest.once('destroyed', stop);
  return { stop };
}

// ── Screens and regions ──────────────────────────────────────────────────────

export interface ScreenPointerTrackOptions {
  displayId: number;
  /** Region inside the display, display-relative DIP. */
  region?: FluidRectLike | null;
  emit: FluidContextEmit;
}

export function startScreenPointerTrack(options: ScreenPointerTrackOptions): FluidContextTrack {
  const { batcher, stop: stopBatching } = startBatching(options.emit);
  let display: Display | undefined = screen.getAllDisplays().find(d => d.id === options.displayId);
  const refresh = (): void => {
    display = screen.getAllDisplays().find(d => d.id === options.displayId);
  };
  screen.on('display-metrics-changed', refresh);
  screen.on('display-removed', refresh);
  const timer = setInterval(() => {
    if (!display) return;
    const point = mapScreenPointToSource(screen.getCursorScreenPoint(), display.bounds, options.region);
    if (point) batcher.push({ at: Date.now(), kind: 'pointer', x: point.x, y: point.y });
  }, POINTER_POLL_MS);
  let stopped = false;
  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      screen.off('display-metrics-changed', refresh);
      screen.off('display-removed', refresh);
      stopBatching();
    },
  };
}
