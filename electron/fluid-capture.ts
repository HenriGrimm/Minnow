import { viewForSender, type PreviewOwner } from './workspace-owner.js';
/**
 * Fluid's capture broker: what the composer can record, and the only path by
 * which a shell window gets a display-media stream.
 *
 * - `listSources` / `thumbnail`: preview tabs of the asking window, other apps'
 *   windows, and screens (Minnow's own overlay windows left out).
 * - `arm`: a one-shot grant for the asking window's next `getDisplayMedia`,
 *   valid 5 s. The display-media handler grants only an armed request from a
 *   shell window's main frame; everything else is denied, so plugin panels and
 *   preview pages can never capture the screen.
 * - Sessions: the context track, the pill, the region outline and the global
 *   stop shortcut, all torn down with the session or with its window.
 *
 * Contract: `MinnowFluidApi` in `src/electron.d.ts`. Plan:
 * `documentation/plans/fluid.md` § "Electron: the capture broker".
 */

import {
  BrowserWindow,
  desktopCapturer,
  globalShortcut,
  screen,
  session,
  shell,
  systemPreferences,
  webContents as allWebContents,
  type DesktopCapturerSource,
  type Display,
  type IpcMainInvokeEvent,
  type NativeImage,
  type WebContents,
} from 'electron';

import * as channels from './ipc-channels.js';
import { trustedIpc } from './trusted-ipc.js';
import { DEFAULT_PREVIEW_INSTANCE_ID, findPreviewGuest, listPreviewGuests, type PreviewGuestRef } from './preview-host.js';
import { previewSurfaceHolds } from './preview-capture-gate.js';
import { DESIGN_PREVIEW_INSTANCE_ID, STUDIO_FRAME_PREVIEW_INSTANCE_PREFIX } from './preview-instance-registry.js';
import { previewCaptureGate } from './preview-capture-gate.js';
import { FluidGrantStore } from './fluid-grants.js';
import {
  capText,
  displayPixelSize,
  fitWithin,
  isFluidSessionId,
  isSameDocument,
  isValidRegionRect,
  matchScreenSourceToDisplay,
  regionCropPixels,
  screenLabel,
  stripQuery,
  type FluidRectLike,
} from './fluid-geometry.js';
import {
  parseFluidSessionOptions,
  parseFluidSessionUpdate,
  parseFluidSourceRef,
  type FluidCommand,
  type FluidSourceRef,
} from './fluid-refs.js';
import { startPreviewTrack, startScreenPointerTrack, type FluidContextTrack } from './fluid-context-track.js';
import type { FluidContextEvent } from './fluid-context-events.js';
import { FluidPill } from './fluid-pill.js';
import { FluidRegionOutline, cancelRegionPick, pickRegion } from './fluid-region.js';
import { fluidOwnedMediaSourceIds } from './fluid-windows.js';

// ── Types sent to the renderer (mirror src/electron.d.ts) ───────────────────

interface FluidSource {
  ref: FluidSourceRef;
  label: string;
  detail?: string;
  thumbnailDataUrl?: string;
  iconDataUrl?: string;
}

type ScreenPermission = 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';

interface FluidSourceList {
  minnow: FluidSource[];
  windows: FluidSource[];
  screens: FluidSource[];
  screenPermission: ScreenPermission;
}

type ArmResult =
  | { ok: true; width: number; height: number; crop?: FluidRectLike }
  | { ok: false; reason: 'missing' | 'denied' | 'unsupported'; message: string };

type GrantTarget =
  | { kind: 'desktop'; id: string; name: string }
  | { kind: 'frame'; guestId: number };

// ── State ────────────────────────────────────────────────────────────────────

const THUMB = { width: 320, height: 200 } as const;
const MAX_THUMB = { width: 1280, height: 800 } as const;
const SCREEN_PERMISSION_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';

const grants = new FluidGrantStore<GrantTarget>();

interface FluidSession {
  id: string;
  owner: WebContents;
  cleanups: (() => void)[];
  pill: FluidPill | null;
}

const sessions = new Map<string, FluidSession>();
const wiredOwners = new Set<number>();
/** Accelerator → the session that registered it. */
const shortcutOwners = new Map<string, string>();
/** Window aspect ratios seen in thumbnails, to estimate a window's size when armed. */
const windowAspects = new Map<string, number>();

let installed = false;

// ── Helpers ──────────────────────────────────────────────────────────────────

function screenPermission(): ScreenPermission {
  if (process.platform !== 'darwin') return 'granted';
  try {
    const status = systemPreferences.getMediaAccessStatus('screen');
    return status === 'granted' || status === 'denied' || status === 'not-determined' || status === 'restricted'
      ? status
      : 'unknown';
  } catch {
    return 'unknown';
  }
}

function jpegDataUrl(image: NativeImage | undefined | null): string | undefined {
  if (!image || image.isEmpty()) return undefined;
  return `data:image/jpeg;base64,${image.toJPEG(72).toString('base64')}`;
}

function pngDataUrl(image: NativeImage | undefined | null): string | undefined {
  if (!image || image.isEmpty()) return undefined;
  return image.toDataURL();
}

function clampThumbSize(raw: unknown): { width: number; height: number } {
  const size = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const width = typeof size.width === 'number' && size.width > 0 ? Math.round(size.width) : THUMB.width;
  const height = typeof size.height === 'number' && size.height > 0 ? Math.round(size.height) : THUMB.height;
  return { width: Math.min(width, MAX_THUMB.width), height: Math.min(height, MAX_THUMB.height) };
}

function shellWindowFor(sender: WebContents): PreviewOwner | null {
  const win = viewForSender(sender);
  return win && !win.isDestroyed() ? win : null;
}

function displayById(id: string): Display | undefined {
  return screen.getAllDisplays().find(display => String(display.id) === id);
}

function previewKindLabel(instanceId: string): string {
  if (instanceId === DESIGN_PREVIEW_INSTANCE_ID) return 'Design preview';
  if (instanceId.startsWith(STUDIO_FRAME_PREVIEW_INSTANCE_PREFIX)) return 'Studio frame';
  return 'Preview';
}

/**
 * A small frame of a painting guest. Hidden guests are left alone (they have no
 * surface to copy), and the copy is registered with the preview capture gate so
 * a hide waits for it, like every other preview capture.
 */
async function capturePreviewThumb(guest: PreviewGuestRef, size: { width: number; height: number }): Promise<string | undefined> {
  const wc = guest.webContents;
  if (wc.isDestroyed() || !guest.isVisible() || !guest.viewSize()) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const image = await Promise.race([
      previewCaptureGate.track(wc, wc.capturePage()),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 600); }),
    ]);
    if (!image || image.isEmpty()) return undefined;
    const fitted = fitWithin(image.getSize(), size);
    return jpegDataUrl(image.resize({ width: fitted.width, height: fitted.height, quality: 'good' }));
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getDesktopSources(
  types: ('window' | 'screen')[],
  thumbnailSize: { width: number; height: number },
  fetchWindowIcons = false,
): Promise<DesktopCapturerSource[]> {
  try {
    return await desktopCapturer.getSources({ types, thumbnailSize, fetchWindowIcons });
  } catch {
    // macOS without Screen Recording permission, or a compositor that refuses.
    return [];
  }
}

function screenSourceFor(sources: DesktopCapturerSource[], id: string, displayId: string): {
  source: DesktopCapturerSource;
  display: Display;
  index: number;
} | null {
  const displays = screen.getAllDisplays();
  const byId = sources.find(source => source.id === id);
  const candidates = byId ? [byId] : sources;
  for (const source of candidates) {
    const match = matchScreenSourceToDisplay(source, displays);
    if (!match) continue;
    if (byId || String(match.display.id) === displayId) return { source, display: match.display, index: match.index };
  }
  return null;
}

// ── Sources ──────────────────────────────────────────────────────────────────

async function listSources(event: IpcMainInvokeEvent, rawOptions: unknown): Promise<FluidSourceList> {
  const options = rawOptions && typeof rawOptions === 'object' ? rawOptions as Record<string, unknown> : {};
  const thumbnails = options.thumbnails !== false;
  const win = shellWindowFor(event.sender);

  const guests = win ? listPreviewGuests(win) : [];
  const tabsPerInstance = new Map<string, number>();
  for (const guest of guests) tabsPerInstance.set(guest.instanceId, (tabsPerInstance.get(guest.instanceId) ?? 0) + 1);
  const minnow: FluidSource[] = [];
  for (const guest of guests) {
    const url = guest.webContents.getURL();
    if (!url || url === 'about:blank') continue;
    const kind = previewKindLabel(guest.instanceId);
    const title = capText(guest.webContents.getTitle(), 60);
    const label = (tabsPerInstance.get(guest.instanceId) ?? 0) > 1 && title ? title : kind;
    const thumbnailDataUrl = thumbnails ? await capturePreviewThumb(guest, THUMB) : undefined;
    minnow.push({
      ref: { kind: 'preview', instanceId: guest.instanceId, tabId: guest.tabId },
      label,
      detail: stripQuery(url),
      ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
    });
  }
  // The workspace preview first: Code is the product.
  minnow.sort((a, b) => Number(b.ref.kind === 'preview' && b.ref.instanceId === DEFAULT_PREVIEW_INSTANCE_ID)
    - Number(a.ref.kind === 'preview' && a.ref.instanceId === DEFAULT_PREVIEW_INSTANCE_ID));

  const permission = screenPermission();
  const sources = permission === 'denied' || permission === 'restricted'
    ? []
    : await getDesktopSources(['window', 'screen'], thumbnails ? THUMB : { width: 0, height: 0 }, thumbnails);
  const own = fluidOwnedMediaSourceIds();
  const displays = screen.getAllDisplays();
  const windows: FluidSource[] = [];
  const screens: FluidSource[] = [];
  for (const source of sources) {
    if (own.has(source.id)) continue;
    if (source.id.startsWith('window:')) {
      const name = capText(source.name, 120);
      if (!name) continue;
      const thumb = source.thumbnail;
      if (thumb && !thumb.isEmpty()) {
        const { width, height } = thumb.getSize();
        if (width > 0 && height > 0) windowAspects.set(source.id, width / height);
      }
      const thumbnailDataUrl = thumbnails ? jpegDataUrl(thumb) : undefined;
      const iconDataUrl = thumbnails ? pngDataUrl(source.appIcon) : undefined;
      windows.push({
        ref: { kind: 'window', id: source.id, name },
        label: name,
        ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
        ...(iconDataUrl ? { iconDataUrl } : {}),
      });
    } else if (source.id.startsWith('screen:')) {
      const match = matchScreenSourceToDisplay(source, displays);
      if (!match) continue;
      const thumbnailDataUrl = thumbnails ? jpegDataUrl(source.thumbnail) : undefined;
      screens.push({
        ref: { kind: 'screen', id: source.id, displayId: String(match.display.id) },
        label: screenLabel(match.display, match.index),
        ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
      });
    }
  }
  screens.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
  return { minnow, windows, screens, screenPermission: permission };
}

async function thumbnail(event: IpcMainInvokeEvent, rawRef: unknown, rawSize: unknown): Promise<string | null> {
  const ref = parseFluidSourceRef(rawRef);
  if (!ref) return null;
  const size = clampThumbSize(rawSize);
  if (ref.kind === 'preview') {
    const win = shellWindowFor(event.sender);
    const guest = win ? findPreviewGuest(win, ref.instanceId, ref.tabId) : null;
    return guest ? (await capturePreviewThumb(guest, size)) ?? null : null;
  }
  if (ref.kind === 'window') {
    const sources = await getDesktopSources(['window'], size);
    return jpegDataUrl(sources.find(source => source.id === ref.id)?.thumbnail) ?? null;
  }
  if (ref.kind === 'screen') {
    const sources = await getDesktopSources(['screen'], size);
    return jpegDataUrl(screenSourceFor(sources, ref.id, ref.displayId)?.source.thumbnail) ?? null;
  }
  // Region: a screen thumbnail at display aspect, cropped to the box.
  const display = displayById(ref.displayId);
  if (!display) return null;
  const screenThumb = fitWithin(display.size, MAX_THUMB);
  const sources = await getDesktopSources(['screen'], screenThumb);
  const image = screenSourceFor(sources, ref.screenId, ref.displayId)?.source.thumbnail;
  if (!image || image.isEmpty()) return null;
  const actual = image.getSize();
  const sx = actual.width / display.size.width;
  const sy = actual.height / display.size.height;
  const crop = {
    x: Math.max(0, Math.round(ref.rect.x * sx)),
    y: Math.max(0, Math.round(ref.rect.y * sy)),
    width: Math.max(1, Math.round(ref.rect.width * sx)),
    height: Math.max(1, Math.round(ref.rect.height * sy)),
  };
  crop.width = Math.min(crop.width, actual.width - crop.x);
  crop.height = Math.min(crop.height, actual.height - crop.y);
  if (crop.width <= 0 || crop.height <= 0) return null;
  const cropped = image.crop(crop);
  const fitted = fitWithin(cropped.getSize(), size);
  return jpegDataUrl(cropped.resize({ width: fitted.width, height: fitted.height, quality: 'good' })) ?? null;
}

// ── Arming and the display-media handler ─────────────────────────────────────

function missing(message: string): ArmResult {
  return { ok: false, reason: 'missing', message };
}

async function arm(event: IpcMainInvokeEvent, rawRef: unknown, rawOptions: unknown): Promise<ArmResult> {
  const ref = parseFluidSourceRef(rawRef);
  if (!ref) return { ok: false, reason: 'unsupported', message: 'That is not a source Minnow can record.' };
  const options = rawOptions && typeof rawOptions === 'object' ? rawOptions as Record<string, unknown> : {};
  const systemAudio = options.systemAudio === true && process.platform === 'win32';
  const win = shellWindowFor(event.sender);
  if (!win) return { ok: false, reason: 'unsupported', message: 'Recording needs a Minnow window.' };
  grants.clear(event.sender.id);

  let target: GrantTarget;
  let width: number;
  let height: number;
  let crop: FluidRectLike | undefined;

  if (ref.kind === 'preview') {
    const guest = findPreviewGuest(win, ref.instanceId, ref.tabId);
    if (!guest) return missing('That preview tab is no longer open.');
    const view = guest.viewSize();
    const scale = screen.getDisplayMatching(win.getBounds()).scaleFactor || 1;
    width = Math.round((view?.width ?? 1280) * scale);
    height = Math.round((view?.height ?? 800) * scale);
    target = { kind: 'frame', guestId: guest.webContents.id };
  } else {
    const permission = screenPermission();
    if (permission === 'denied' || permission === 'restricted') {
      return {
        ok: false,
        reason: 'denied',
        message: 'Minnow needs Screen Recording permission. Turn it on in System Settings, Privacy & Security.',
      };
    }
    if (ref.kind === 'window') {
      const sources = await getDesktopSources(['window'], { width: 0, height: 0 });
      const source = sources.find(s => s.id === ref.id) ?? (ref.name ? sources.find(s => s.name === ref.name) : undefined);
      if (!source) return missing('That window is no longer open.');
      // Electron reports no window size; the stream's track settings are the truth.
      const display = screen.getDisplayMatching(win.getBounds());
      const aspect = windowAspects.get(source.id) ?? display.size.width / display.size.height;
      const area = displayPixelSize(display);
      const fitted = fitWithin({ width: area.width, height: Math.round(area.width / aspect) }, area);
      width = fitted.width;
      height = fitted.height;
      target = { kind: 'desktop', id: source.id, name: source.name };
    } else {
      const screenId = ref.kind === 'screen' ? ref.id : ref.screenId;
      const sources = await getDesktopSources(['screen'], { width: 0, height: 0 });
      const match = screenSourceFor(sources, screenId, ref.displayId);
      if (!match) return missing('That display is no longer connected.');
      const frame = displayPixelSize(match.display);
      if (ref.kind === 'region') {
        if (!isValidRegionRect(ref.rect, match.display.bounds)) {
          return { ok: false, reason: 'unsupported', message: 'That region does not fit its display any more.' };
        }
        crop = regionCropPixels(ref.rect, match.display.scaleFactor, frame);
        width = crop.width;
        height = crop.height;
      } else {
        width = frame.width;
        height = frame.height;
      }
      target = { kind: 'desktop', id: match.source.id, name: match.source.name };
    }
  }

  grants.arm(event.sender.id, { documentUrl: event.sender.getURL(), target, systemAudio }, Date.now());
  return { ok: true, width, height, ...(crop ? { crop } : {}) };
}

function installDisplayMediaHandler(): void {
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const deny = (): void => callback({});
    try {
      const frame = request.frame;
      if (!frame || frame.parent) return deny();
      const owner = allWebContents.fromFrame(frame);
      if (!owner || owner.isDestroyed() || owner.mainFrame !== frame) return deny();
      const grant = grants.take(owner.id, Date.now());
      if (!grant || !request.videoRequested) return deny();
      if (!isSameDocument(frame.url, grant.documentUrl)) return deny();
      if (grant.target.kind === 'frame') {
        const guest = allWebContents.fromId(grant.target.guestId);
        if (!guest || guest.isDestroyed()) return deny();
        callback({ video: guest.mainFrame });
        return;
      }
      callback({
        video: { id: grant.target.id, name: grant.target.name },
        ...(grant.systemAudio && request.audioRequested ? { audio: 'loopback' as const } : {}),
      });
    } catch {
      deny();
    }
  });
}

// ── Sessions ─────────────────────────────────────────────────────────────────

function sendToOwner(owner: WebContents, channel: string, ...args: unknown[]): void {
  if (owner.isDestroyed()) return;
  try { owner.send(channel, ...args); } catch { /* window closing */ }
}

function stopSessionById(id: string): void {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  session.pill?.close();
  for (const cleanup of session.cleanups.splice(0).reverse()) {
    try { cleanup(); } catch { /* best effort */ }
  }
}

function stopSessionsOwnedBy(ownerId: number): void {
  for (const [id, session] of [...sessions]) {
    if (session.owner.id === ownerId) stopSessionById(id);
  }
  grants.clear(ownerId);
}

/** A window that reloads, crashes or closes takes its recordings with it. */
function wireOwner(owner: WebContents): void {
  if (wiredOwners.has(owner.id)) return;
  wiredOwners.add(owner.id);
  const ownerId = owner.id;
  owner.once('destroyed', () => {
    wiredOwners.delete(ownerId);
    stopSessionsOwnedBy(ownerId);
  });
  owner.on('did-navigate', () => stopSessionsOwnedBy(ownerId));
  owner.on('render-process-gone', () => stopSessionsOwnedBy(ownerId));
}

/**
 * While recording, a guest that an overlay hides keeps its size and stays
 * attached (see `previewSurfaceHolds`), so the stream never drops to 0×0.
 */
function holdSurface(guest: WebContents): () => void {
  let release!: () => void;
  void previewSurfaceHolds.track(guest, new Promise<void>(resolve => { release = resolve; }));
  return () => release();
}

function retainCapturer(guest: WebContents, size: { width: number; height: number } | null): () => void {
  // Undocumented in Electron 43's typings but still in the binary; keeps a
  // recorded guest painting at full size while the preview overlay hides it.
  const api = guest as unknown as {
    incrementCapturerCount?: (size?: { width: number; height: number }, stayHidden?: boolean, stayAwake?: boolean) => void;
    decrementCapturerCount?: (stayHidden?: boolean, stayAwake?: boolean) => void;
  };
  if (typeof api.incrementCapturerCount !== 'function' || typeof api.decrementCapturerCount !== 'function') return () => {};
  try {
    api.incrementCapturerCount.call(guest, size ?? undefined, false, true);
  } catch {
    return () => {};
  }
  return () => {
    if (guest.isDestroyed()) return;
    try { api.decrementCapturerCount!.call(guest, false, true); } catch { /* gone */ }
  };
}

function registerStopShortcut(sessionId: string, accelerator: string | undefined, onStop: () => void): (() => void) | null {
  if (!accelerator || shortcutOwners.has(accelerator)) return null;
  try {
    if (!globalShortcut.register(accelerator, onStop)) return null;
  } catch {
    return null;
  }
  shortcutOwners.set(accelerator, sessionId);
  return () => {
    if (shortcutOwners.get(accelerator) !== sessionId) return;
    shortcutOwners.delete(accelerator);
    try { globalShortcut.unregister(accelerator); } catch { /* already gone */ }
  };
}

async function startSession(
  event: IpcMainInvokeEvent,
  rawId: unknown,
  rawRef: unknown,
  rawOptions: unknown,
): Promise<void> {
  if (!isFluidSessionId(rawId)) throw new Error('Invalid recording session id');
  const ref = parseFluidSourceRef(rawRef);
  if (!ref) throw new Error('That is not a source Minnow can record.');
  const options = parseFluidSessionOptions(rawOptions);
  if (!options) throw new Error('Invalid recording options');
  const owner = event.sender;
  const win = shellWindowFor(owner);
  if (!win) throw new Error('Recording needs a Minnow window.');

  const existing = sessions.get(rawId);
  if (existing && existing.owner.id !== owner.id) throw new Error('That recording belongs to another window.');
  stopSessionById(rawId);

  const id = rawId;
  const recording: FluidSession = { id, owner, cleanups: [], pill: null };
  const emit = (events: FluidContextEvent[]): void => sendToOwner(owner, channels.FLUID_EVENTS, id, events);
  const command = (name: FluidCommand): void => sendToOwner(owner, channels.FLUID_COMMAND, id, name);
  const track = (started: FluidContextTrack): void => { recording.cleanups.push(() => started.stop()); };
  const accent = options.theme && typeof (options.theme as Record<string, unknown>).accent === 'string'
    ? (options.theme as Record<string, string>).accent
    : undefined;

  let pillDisplay: Display = screen.getDisplayMatching(win.getBounds());
  try {
    if (ref.kind === 'preview') {
      const guest = findPreviewGuest(win, ref.instanceId, ref.tabId);
      if (!guest) throw new Error('That preview tab is no longer open.');
      recording.cleanups.push(holdSurface(guest.webContents));
      recording.cleanups.push(retainCapturer(guest.webContents, guest.viewSize()));
      if (options.events || options.pointer) {
        track(startPreviewTrack(guest.webContents, {
          events: options.events,
          pointer: options.pointer,
          viewSize: guest.viewSize,
          emit,
        }));
      }
    } else if (ref.kind === 'screen' || ref.kind === 'region') {
      const display = displayById(ref.displayId);
      if (!display) throw new Error('That display is no longer connected.');
      pillDisplay = display;
      const region = ref.kind === 'region' ? ref.rect : null;
      if (region && !isValidRegionRect(region, display.bounds)) throw new Error('That region does not fit its display any more.');
      if (options.pointer) track(startScreenPointerTrack({ displayId: display.id, region, emit }));
      if (region) {
        const outline = new FluidRegionOutline(display, region, accent);
        recording.cleanups.push(() => outline.close());
      }
    }
    // Windows of other apps: no bounds, so no pointer or outline; the pill sits
    // on the display Minnow is on.

    if (options.pill) {
      recording.pill = new FluidPill(pillDisplay, options.theme, (name) => command(name));
    }
    const unregister = registerStopShortcut(id, options.stopAccelerator, () => command('stop'));
    if (unregister) recording.cleanups.push(unregister);
  } catch (err) {
    recording.pill?.close();
    for (const cleanup of recording.cleanups.splice(0).reverse()) {
      try { cleanup(); } catch { /* best effort */ }
    }
    throw err;
  }

  wireOwner(owner);
  sessions.set(id, recording);
}

function updateSession(senderId: number, rawId: unknown, rawState: unknown): void {
  if (!isFluidSessionId(rawId)) return;
  const recording = sessions.get(rawId);
  if (!recording || recording.owner.id !== senderId) return;
  const state = parseFluidSessionUpdate(rawState);
  if (state) recording.pill?.update(state);
}

function stopSession(senderId: number, rawId: unknown): void {
  if (!isFluidSessionId(rawId)) return;
  const recording = sessions.get(rawId);
  if (!recording || recording.owner.id !== senderId) return;
  stopSessionById(rawId);
}

// ── Install ──────────────────────────────────────────────────────────────────

/** Register the IPC handlers and the display-media handler. Call once, after `app.whenReady()`. */
export function installFluidCapture(): void {
  if (installed) return;
  installed = true;
  installDisplayMediaHandler();

  trustedIpc.handle(channels.FLUID_LIST_SOURCES, (event, options: unknown) => listSources(event, options));
  trustedIpc.handle(channels.FLUID_THUMBNAIL, (event, ref: unknown, size: unknown) => thumbnail(event, ref, size));
  trustedIpc.handle(channels.FLUID_PICK_REGION, async (event) => {
    const owner = event.sender;
    const cancel = (): void => cancelRegionPick();
    owner.once('destroyed', cancel);
    try {
      return await pickRegion();
    } finally {
      if (!owner.isDestroyed()) owner.off('destroyed', cancel);
    }
  });
  trustedIpc.handle(channels.FLUID_ARM, (event, ref: unknown, options: unknown) => arm(event, ref, options));
  trustedIpc.handle(channels.FLUID_SESSION_START, (event, id: unknown, ref: unknown, options: unknown) =>
    startSession(event, id, ref, options));
  trustedIpc.on(channels.FLUID_SESSION_UPDATE, (event, id: unknown, state: unknown) => {
    updateSession(event.sender.id, id, state);
  });
  trustedIpc.handle(channels.FLUID_SESSION_STOP, (event, id: unknown) => {
    stopSession(event.sender.id, id);
  });
  trustedIpc.handle(channels.FLUID_OPEN_SCREEN_PERMISSION, async () => {
    if (process.platform === 'darwin') await shell.openExternal(SCREEN_PERMISSION_URL);
  });
}

/** Close every pill, outline and picker, and release shortcuts (app quit). */
export function disposeFluidCapture(): void {
  cancelRegionPick();
  for (const id of [...sessions.keys()]) stopSessionById(id);
}
