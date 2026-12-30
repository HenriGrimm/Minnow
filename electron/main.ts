import './json-runtime.js';
import { WebContentsView, webContents } from 'electron';
import { StartupTimeline } from './startup.js';
import { WorkspaceDeck, type WorkspaceAction } from './workspace-deck.js';
import { hostForSender, workspaceOwner, WorkspaceOwner, type PreviewOwner, viewById } from './workspace-owner.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  crashReporter,
  dialog,
  Menu,
  powerMonitor,
  powerSaveBlocker,
  session,
  shell,
  utilityProcess,
} from 'electron';
import { configurePreviewSession, PREVIEW_SESSION_PARTITION } from './preview-session.js';
import { allowedExternalUrl } from './navigation-policy.js';
import { wireShellNavigation } from './shell-navigation.js';
import { closeComputerWindow, openComputerWindow } from './computer-window.js';
import { setTrustedShellUrl, trustShellWebContents, trustedIpc, untrustShellWebContents } from './trusted-ipc.js';
import { installShellTokenHeader } from './shell-token-header.js';
import * as channels from './ipc-channels.js';
import type { CodeWindowCommand } from './code-window-command.js';

const codeCommandReady = new Set<number>();
const pendingCodeCommands = new Map<number, CodeWindowCommand[]>();
const codeCommandOrigins = new Map<string, { originId: number; targetId: number; issueId: string }>();
let codeCommandSequence = 0;
import * as crashLog from './crash-log.js';
import {
  destroyAllPreviewHosts,
  registerPreviewHostIpc,
} from './preview-host.js';
import { readPersistedDefaultWorkspace } from './default-workspace.js';
import { getProjectRoot, importServerModule } from './server-import.js';
import { BACKEND_SERVICE_NAME, superviseBackend, type DesktopBackend } from './backend-process.js';
import { allowBackendRestart, blockBackendRequests, restoreBackendClaims } from './backend-recovery.js';
import {
  loadWindowSet,
  markWindowBackgrounded,
  saveWindowSetForQuit,
  reserveWindowSet,
  retainFailedWindow,
  replaceLastView,
  workspaceOpened,
  setWindowStateQuitting,
  trackWindowState,
  type PersistedWindowState,
  type WindowSlot,
} from './window-state.js';
import { ShellWindowRegistry } from './shell-window-registry.js';
import { appWindowDenialReason, isAppWindowAllowed } from './app-window-allowlist.js';
import { resolveMinnowPort } from './minnow-port.js';
import { disposeUpdater, initUpdater } from './updater.js';
import {
  readCloseToTrayPreference,
  readHardwareAccelerationPreference,
  readHardwareAccelerationSync,
  readShellZoomPercent,
  readWindowCloseAction,
  writeCloseToTrayPreference,
  writeHardwareAccelerationPreference,
  writeShellZoomPercent,
  writeWindowCloseAction,
} from './desktop-shell-config.js';
import {
  applyShellZoom,
  DEFAULT_SHELL_ZOOM_PERCENT,
  macTrafficLightPosition,
  onShellZoomApplied,
  shellZoomFactorFromPercent,
  wireShellZoom,
} from './shell-zoom.js';
import { wireShellReload } from './shell-reload.js';
import { wireShellRendererHealth } from './shell-renderer-health.js';
import { buildShellEditMenu } from './shell-context-menu.js';
import { readLoginItemSnapshot, writeLoginItemOpenAtLogin } from './login-item.js';
import { createTrayManager, type TrayManager } from './tray.js';
import {
  resolveTrayIconFallbackPath,
  resolveTrayIconPath,
} from './tray-icon.js';
import {
  normalizeWindowCloseAction,
  shouldQuitOnWindowAllClosed,
  type WindowCloseAction,
} from './tray-close.js';
import { workspaceMenuLabel, type TrayWorkspaceEntry } from './tray-workspaces.js';
import {
  buildWindowClosePromptCopy,
  formatNativeWindowCloseDetail,
  parseWindowClosePromptIpc,
  type WindowClosePromptCopy,
  type WindowClosePromptReply,
} from './window-close-prompt.js';
import { revealAbsolutePathInExplorer } from './shell-reveal.js';
import { registerDesktopNotificationIpc } from './desktop-notifications.js';
import { disposeFluidCapture, installFluidCapture } from './fluid-capture.js';
import { resolveFileDragPaths } from './shell-file-drag-paths.js';
import { startShellFileDrag } from './shell-file-drag.js';
import type { ProjectFileRequest, ProjectFileDelivery, ProjectFileResult } from './project-file-gesture.js';
import { createBackendPowerClaims, createChatPowerGuard, readBackendPowerDemand, wireChatPowerGuard } from './chat-power-guard.js';
import { formatUnknownError } from './error-text.js';
import { workspaceClaimHttpBase } from './workspace-claim-transport.js';
import {
  EMPTY_TRAY_STATUS,
  type TrayRendererCommand,
  type TrayStatusSnapshot,
} from './tray-status.js';

// ── App paths ────────────────────────────────────────────────────────────────

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const chatPowerGuard = createChatPowerGuard(powerSaveBlocker);
const backendPower = createBackendPowerClaims(chatPowerGuard, () => powerMonitor.isOnBatteryPower());

function appIconPath(): string {
  const root = app.isPackaged
    ? app.getAppPath()
    : getProjectRoot();
  if (process.platform === 'win32') {
    return path.join(root, 'build', 'icon.ico');
  }
  // macOS paints the whole canvas as the Dock tile, so it needs Apple's inset
  // artwork (824 px in a 1024 px canvas); the full-bleed PNG is for the
  // surfaces that mask the icon themselves.
  if (process.platform === 'darwin') {
    return path.join(root, 'build', 'icon-mac.png');
  }
  return path.join(
    root,
    'public',
    'logos',
    'minnow-logo',
    'minnow',
    'png',
    'minnow-1024.png',
  );
}

function appRoot(): string {
  return app.isPackaged ? app.getAppPath() : getProjectRoot();
}

function trayIconPath(): string {
  return resolveTrayIconPath(process.platform, appRoot());
}

function trayIconFallbackPath(): string {
  return resolveTrayIconFallbackPath(appRoot());
}

// ── Shell state ──────────────────────────────────────────────────────────────

const isDev = process.env.MINNOW_ELECTRON_DEV === '1';
const devUserData = !app.isPackaged && isDev ? process.env.MINNOW_DEV_USER_DATA?.trim() : '';
// Vite HMR needs eval in dev; suppress Electron's expected CSP warning.
if (isDev) {
  process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true';
}
const devUrl = (
  process.env.MINNOW_DEV_URL?.trim() || `http://localhost:${resolveMinnowPort()}/`
).replace(/\/?$/, '/');

let desktopBackend: DesktopBackend | undefined;
let backendExited = false;
let backendRetryAvailable = false;
let quitInProgress = false;
let quitReady = false;
let checkingQuit = false;
let closeToTrayEnabled = true;
let windowCloseAction: WindowCloseAction = 'ask';
/**
 * Windows the user (or the tray) has decided really are going away. Without
 * this, close-to-tray would hide them right back and the workspace would stay
 * claimed forever — the pile-up this whole feature exists to stop.
 */
const forceClosingWindowIds = new Set<number>();
let shellZoomPercent = DEFAULT_SHELL_ZOOM_PERCENT;
let trayManager: TrayManager | null = null;
let bootstrapPromise: Promise<void> | null = null;
const startupTimeline = new StartupTimeline();
const openingWorkspaces = new WeakMap<Electron.WebContents, Promise<void>>();
let firstShellShown = false;
/** A viewer is auxiliary chrome, never a workspace/session shell window. */

/**
 * Which window is on which workspace. Keys must match the server's exactly, so
 * the normalizer is the server's own — see `installWorkspaceKeyNormalizer`.
 */
let normalizeWorkspaceKey: (absPath: string) => string = (absPath) => absPath;
const shellWindows = new ShellWindowRegistry({
  normalizeKey: (absPath) => normalizeWorkspaceKey(absPath),
});

class DesktopDeck extends WorkspaceDeck<WorkspaceOwner> {
  persist: (select?: boolean) => void = () => {};
  readonly opening = new Set<WorkspaceOwner>();
  private beforePrompt?: WorkspaceOwner;
  private cancelChat?: () => void;

  override requestSelection() {
    this.cancelPendingChat();
    return super.requestSelection();
  }

  cancelPendingChat() {
    this.cancelChat?.();
    this.cancelChat = undefined;
  }

  // A project header can reveal its saved view immediately. A chat row names
  // a specific transcript, so keep the source on screen until that one mounts.
  async selectChat(source: WorkspaceOwner, target: WorkspaceOwner, chatId: string, sidebarScrollTop?: number) {
    if (this.active !== source) return { ok: true };
    const current = this.requestSelection();
    const valid = () => current() && this.active === source && this.views.includes(target) &&
      !target.isDestroyed() && !this.isClosing(target) && !this.isClosing(source);
    if (!valid()) return { ok: false, error: 'Workspace unavailable' };
    const timeoutMs = 8000;
    let started = false;
    let cancel!: () => void;
    const stopped = new Promise<false>(resolve => {
      cancel = () => {
        resolve(false);
        if (started && !target.isDestroyed()) {
          void target.webContents.executeJavaScript('globalThis.__minnowOpenWorkspaceChat?.(null)').catch(() => {});
        }
      };
    });
    this.cancelChat = cancel;
    const timer = setTimeout(cancel, timeoutMs);
    const prepare = async () => {
      if (!target.ready && !await target.whenReady(timeoutMs)) return false;
      if (this.cancelChat !== cancel || !valid()) return false;
      target.fit();
      started = true;
      return target.webContents.executeJavaScript(
        `globalThis.__minnowOpenWorkspaceChat?.(${JSON.stringify(chatId)}, ${JSON.stringify(sidebarScrollTop)})`,
      );
    };
    const ready = await Promise.race([prepare(), stopped]).catch(() => false);
    clearTimeout(timer);
    if (this.cancelChat !== cancel) return { ok: true };
    this.cancelChat = undefined;
    if (!ready || !valid()) return { ok: false, error: 'Could not open this conversation in its workspace.' };
    this.select(target);
    return { ok: true };
  }

  get savedView() {
    return this.beforePrompt && this.views.includes(this.beforePrompt) ? this.beforePrompt : this.active;
  }

  constructor(readonly win: BrowserWindow) {
    super(normalizeWorkspaceKey);
    decks.set(win.id, this);
    win.on('resize', () => this.active?.fit());
    win.on('focus', () => this.active?.emit('focus'));
    win.once('closed', () => {
      decks.delete(win.id);
      for (const view of this.views) disposeWorkspace(view);
    });
  }

  publish(focus = false, select = false) {
    if (this.win.isDestroyed()) return;
    const state = this.snapshot();
    shellWindows.retarget(this.win.id, state.active);
    // Present the destination first, independent of tab order. Never take the
    // old surface down before its replacement is attached, sized and visible.
    this.active?.fit();
    this.active?.setVisible(true);
    for (const view of this.views) {
      const selected = view === this.active;
      if (!selected) view.setVisible(false);
      view.webContents.send(channels.WORKSPACE_DECK, state);
      view.webContents.send(channels.WINDOW_VISIBILITY_CHANGED, selected && this.win.isVisible() && !this.win.isMinimized());
    }
    if (focus) this.active?.webContents.focus();
    this.persist(select);
    notifyWorkspaceWindowsChanged();
  }

  select(view: WorkspaceOwner, action?: WorkspaceAction, temporary = false) {
    if (!this.views.includes(view)) throw new Error('Workspace was closed');
    this.requestSelection();
    // Revealing a draft prompt isn't a selection, even if quit stalls there.
    this.beforePrompt = temporary && view !== this.savedView ? this.savedView : undefined;
    this.active = view;
    this.publish(true, !temporary);
    view.pending = undefined;
    if (action?.app || action?.task) {
      if (view.ready) view.webContents.send(channels.WORKSPACE_NAVIGATE, action);
      else view.pending = action;
    }
  }

  async open(folder: string, route = '') {
    const existing = this.find(folder);
    if (existing) return existing;
    if (findView(folder) || !path.isAbsolute(folder)) throw new Error('Choose an available workspace folder');
    const id = shellWindows.nextViewId();
    const early = Boolean(desktopBackend && !desktopBackend.endpoint() && !route);
    const child = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'preload.mjs'), sandbox: false, contextIsolation: true,
        nodeIntegration: false, webviewTag: false, backgroundThrottling: false,
        zoomFactor: shellZoomFactorFromPercent(shellZoomPercent),
        additionalArguments: [`--minnow-workspace=${folder}`, `--minnow-view-id=${id}`],
      },
    });
    const view = new WorkspaceOwner(this.win, folder, child);
    this.add(view);
    this.opening.add(view);
    view.setVisible(view === this.active);
    this.win.contentView.addChildView(view.contentView);
    view.fit();
    const wc = view.webContents;
    wireWorkspaceRenderer(view);
    wc.on('did-navigate-in-page', () => decks.get(view.host.id)?.persist());
    wc.on('did-start-navigation', details => {
      if (!details.isMainFrame || details.isSameDocument) return;
      view.ready = false;
      codeCommandReady.delete(wc.id);
    });
    try {
      const claim = claimWorkspaceOnServer(folder).then(() => {
        if (view.isDestroyed()) {
          void releaseWorkspaceOnServer(folder);
          throw new Error('Window closed');
        }
        claimedViews.set(view, folder);
      });
      if (early) {
        // Load the actual Code document now. startApp cannot read sessions
        // or send until this exact view owns its workspace on the server.
        openingWorkspaces.set(wc, claim);
        try {
          await Promise.all([wc.loadURL(shellBaseUrl), claim]);
        } finally {
          openingWorkspaces.delete(wc);
        }
      } else {
        await claim;
        await wc.loadURL(shellBaseUrl + route);
      }
      if (!this.views.includes(view)) throw new Error('Workspace closed');
      this.opening.delete(view);
      workspaceOpened(this.win.id, folder);
      return view;
    } catch (error) {
      this.opening.delete(view);
      this.remove(view);
      disposeWorkspace(view);
      if (this.active) this.publish();
      throw error;
    }
  }
}

const decks = new Map<number, DesktopDeck>();
const claimedViews = new Map<PreviewOwner, string>();
function disposeWorkspace(view: WorkspaceOwner) {
  if (claimedViews.delete(view)) void releaseWorkspaceOnServer(view.path);
  const id = -view.id;
  codeCommandReady.delete(id);
  pendingCodeCommands.delete(id);
  rendererCrashTimestamps.delete(view.id);
  view.dispose();
}
function findView(folder: string) {
  for (const deck of decks.values()) {
    const view = deck.find(folder);
    if (view) return view;
  }
}
function activeContents(win: BrowserWindow) {
  return decks.get(win.id)?.active?.webContents ?? win.webContents;
}
function renderers(win: BrowserWindow): PreviewOwner[] {
  return decks.get(win.id)?.views ?? [win];
}
function focusView(view: WorkspaceOwner, temporary = false) {
  decks.get(view.host.id)?.select(view, undefined, temporary);
  focusWindow(view.host);
}

// Native window close doesn't run beforeunload in child WebContentsViews.
// Flush each view, revealing only projects with a decision for the user.
async function prepareWindowClose(deck: DesktopDeck): Promise<boolean> {
  const original = deck.active;
  const views = [...deck.views];
  for (const view of views) {
    if (view.isDestroyed() || view.host !== deck.win || deck.isClosing(view)) return false;
    if (view.webContents.isCrashed()) continue;
    if (!view.ready) {
      // During boot the editor may be mounted before the final ready signal.
      const mounted = await view.webContents.executeJavaScript('typeof globalThis.__minnowCloseWorkspace === "function"');
      if (!mounted) continue;
    }
    const saved = await view.webContents.executeJavaScript('globalThis.__minnowCloseWorkspace?.(true)');
    if (saved) continue;
    focusView(view, true);
    if (!await view.webContents.executeJavaScript('globalThis.__minnowCloseWorkspace?.(false, true)', true)) {
      if (deck.active === view && original && deck.views.includes(original)) deck.select(original, undefined, true);
      return false;
    }
  }
  if (deck.views.length !== views.length || views.some(v => !deck.views.includes(v))) return false;
  if (original && original !== deck.active) deck.select(original, undefined, true);
  return true;
}

async function closeView(view: WorkspaceOwner) {
  const deck = decks.get(view.host.id);
  if (!deck || checkingQuit || quitInProgress) return false;
  return deck.closeOnce(view, async () => {
    if (!await view.whenReady() || view.isDestroyed() || !deck.views.includes(view)) return false;
    const previous = deck.active;
    focusView(view, true);
    try {
      const saved = await view.webContents.executeJavaScript('globalThis.__minnowCloseWorkspace?.()', true);
      if (!saved || deck.active !== view || view.isDestroyed() || view.host !== deck.win) return false;
      if (deck.views.length === 1) {
        await openShellWindow({ replacing: deck.win });
      } else {
        deck.remove(view);
        disposeWorkspace(view);
        if (previous && deck.views.includes(previous)) deck.active = previous;
        deck.publish(true);
      }
      return true;
    } finally {
      // Cancel or a failed save should not strand the user in a background tab.
      if (deck.active === view && previous && previous !== view && deck.views.includes(previous) && !deck.win.isDestroyed()) {
        deck.select(previous, undefined, true);
      }
    }
  });
}

async function handleProjectFileDrop(sender: Electron.WebContents, request: ProjectFileRequest): Promise<ProjectFileResult> {
  const source = workspaceOwner(sender);
  const deck = source && decks.get(source.host.id);
  const target = typeof request?.destination === 'string' && deck?.find(request.destination);
  const unavailable = { error: 'This project or conversation is no longer available.' };
  if (!source || !deck || !target) return unavailable;
  const current = () => decks.get(source.host.id) === deck && deck.active === source && deck.views.includes(target)
    && [source, target].every(view => view.ready && !view.isDestroyed() && !deck.isClosing(view));
  if (!current()) return unavailable;
  const { chatId } = request;
  try {
    if (chatId !== undefined) {
      if (typeof chatId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(chatId)) return unavailable;
      const response = await requestBackend('/api/chats/' + chatId + '?view=navigation', {
        headers: { 'X-Minnow-Workspace': target.path, 'X-Minnow-Chat-Protocol': '1' },
      }, 5000);
      const chat = await response.json() as { available?: boolean; chatId?: string };
      if (!chat.available || chat.chatId !== chatId || !current()) return unavailable;
    }
    const { transferProjectFiles } = await importServerModule<{
      transferProjectFiles(project: string, target: string, request: ProjectFileRequest, home: string, current: () => boolean):
        Promise<{ error: string } | Pick<ProjectFileDelivery, 'attachments'>>;
    }>('workspace/project-file-drop.js');
    const result = await transferProjectFiles(source.path, target.path, request, minnowHomeDir(), current);
    if ('error' in result) return result;
    if (!chatId) return { copied: request.paths.length };
    if (!current()) return unavailable;
    // Both views are ready. The receiving renderer opens Code and verifies the chat.
    if (source !== target) deck.select(target);
    target.webContents.send(channels.PROJECT_FILE_DROP, { ...result, destination: target.path, chatId });
    return {};
  } catch { return unavailable; }
}

async function handleDeck(sender: Electron.WebContents, action: WorkspaceAction) {
  const source = workspaceOwner(sender);
  const deck = source && decks.get(source.host.id);
  if (!source || !deck || !action) throw new Error('No workspace in this window');
  if (action.kind === 'cancel-chat') {
    if (deck.active === source) deck.cancelPendingChat();
  } else if (action.kind === 'ready') {
    source.ready = true;
    source.emit('ready');
    if (source.pending && !deck.isClosing(source)) sender.send(channels.WORKSPACE_NAVIGATE, source.pending);
    source.pending = undefined;
  } else if (action.kind === 'restore') {
    deck.restore = action.restore !== false;
    deck.publish();
  } else if (action.kind !== 'list') {
    const folder = typeof action.path === 'string' ? action.path.trim() : '';
    if (!folder) throw new Error('Choose a workspace');
    const existing = deck.find(folder);
    const opening = action.kind === 'open' && !existing;
    const stillCurrent = opening ? deck.requestSelection() : undefined;
    const view = opening ? await deck.open(folder) : existing;
    if (!view) throw new Error('Workspace no longer open');
    if (action.kind === 'move') {
      deck.move(view, action.before ? deck.find(action.before) : undefined);
      deck.publish();
    } else if (action.kind === 'close') {
      await closeView(view);
    } else if (action.kind === 'detach') {
      if (deck.views.length < 2 || deck.isClosing(view)) return deck.snapshot();
      const other = await createShellWindow({ workspacePath: view.path });
      if (view.isDestroyed() || !deck.views.includes(view) || deck.views.length < 2 || deck.isClosing(view)) {
        other.destroy();
        throw new Error('Workspace closed');
      }
      deck.remove(view);
      deck.win.contentView.removeChildView(view.contentView);
      view.host = other;
      other.contentView.addChildView(view.contentView);
      const target = decks.get(other.id)!;
      target.restore = deck.restore;
      trayStateFor(other.id).ready = view.ready;
      target.add(view);
      deck.publish(true);
      other.show();
      target.publish(true);
    } else if (action.kind === 'activate' || action.kind === 'open') {
      // Only a brand-new page needs its initial boot. Never gate activation of
      // an open workspace on JavaScript or frames in a background renderer.
      if (stillCurrent?.() && action.app && !view.ready && !deck.isClosing(view)) {
        await view.whenReady(1500);
      }
      if (!deck.views.includes(view)) return deck.snapshot();
      if (deck.isClosing(view) || (stillCurrent && !stillCurrent())) deck.publish();
      else deck.select(view, action);
    }
  }
  return deck.snapshot();
}

/** Tray command queue per window — a window is not ready until its renderer says so. */
const trayReadyByWindow = new Map<number, { ready: boolean; queue: TrayRendererCommand[] }>();

function trayStateFor(windowId: number): { ready: boolean; queue: TrayRendererCommand[] } {
  let entry = trayReadyByWindow.get(windowId);
  if (!entry) {
    entry = { ready: false, queue: [] };
    trayReadyByWindow.set(windowId, entry);
  }
  return entry;
}

let closePromptSeq = 0;
const pendingClosePrompts = new Map<
  number,
  { requestId: string; resolve: (reply: WindowClosePromptReply | null) => void }
>();

function settleClosePrompt(
  windowId: number,
  requestId: string,
  reply: WindowClosePromptReply | null,
): void {
  const pending = pendingClosePrompts.get(windowId);
  if (!pending || pending.requestId !== requestId) return;
  pendingClosePrompts.delete(windowId);
  pending.resolve(reply);
}

/**
 * Ask the SPA to show the Minnow close dialog. Resolves `null` if send fails
 * so the native MessageBox can still run.
 */
function askRendererWindowClose(
  win: BrowserWindow,
  copy: WindowClosePromptCopy,
): Promise<WindowClosePromptReply | null> {
  return new Promise((resolve) => {
    if (win.isDestroyed() || activeContents(win).isDestroyed()) {
      resolve(null);
      return;
    }
    const requestId = `wcp-${win.id}-${++closePromptSeq}`;
    const previous = pendingClosePrompts.get(win.id);
    if (previous) {
      previous.resolve({ action: 'cancel', remember: false });
      pendingClosePrompts.delete(win.id);
    }

    const onClosed = () => {
      settleClosePrompt(win.id, requestId, { action: 'cancel', remember: false });
    };
    pendingClosePrompts.set(win.id, {
      requestId,
      resolve: (reply) => {
        win.removeListener('closed', onClosed);
        resolve(reply);
      },
    });
    win.once('closed', onClosed);
    try {
      activeContents(win).send(channels.WINDOW_CLOSE_PROMPT, { requestId, ...copy });
    } catch {
      settleClosePrompt(win.id, requestId, null);
    }
  });
}

/** Every live shell window, most recently focused first. */
function listShellWindows(): BrowserWindow[] {
  const out: BrowserWindow[] = [];
  for (const record of shellWindows.list()) {
    const win = BrowserWindow.fromId(record.windowId);
    if (win && !win.isDestroyed()) out.push(win);
  }
  return out;
}

/** Send to every shell window — for app-wide prefs and notifications. */
function broadcastToShellWindows(channel: string, ...args: unknown[]): void {
  for (const win of listShellWindows()) {
    for (const view of renderers(win)) view.webContents.send(channel, ...args);
  }
}

function focusedShellWindow(): BrowserWindow | null {
  const record = shellWindows.mostRecentlyFocused();
  if (!record) return null;
  const win = BrowserWindow.fromId(record.windowId);
  return win && !win.isDestroyed() ? win : null;
}

// ── Open workspaces ──────────────────────────────────────────────────────────

/**
 * Every shell window with the state the tray and the pickers need: which folder
 * it holds and whether it is still on screen. A window hidden to the tray is
 * reported as a background workspace rather than silently counted as open.
 */
function listWorkspaceWindows(): TrayWorkspaceEntry[] {
  const out: TrayWorkspaceEntry[] = [];
  for (const record of shellWindows.list()) {
    if (record.appId) continue;
    const win = BrowserWindow.fromId(record.windowId);
    if (!win || win.isDestroyed()) continue;
    for (const view of renderers(win)) {
      out.push({
        windowId: view.id,
        workspacePath: view instanceof WorkspaceOwner ? view.path : record.workspacePath,
        visible: win.isVisible(),
      });
    }
  }
  return out;
}

/** Rebuild the tray menu and let every renderer repaint its workspace lists. */
function notifyWorkspaceWindowsChanged(): void {
  if (quitInProgress) return;
  trayManager?.rebuildMenu();
  broadcastToShellWindows(channels.WINDOW_WORKSPACES_CHANGED, listWorkspaceWindows());
}

/**
 * Close a window for real. `forceClosingWindowIds` is what tells the
 * close-to-tray handler to step aside — otherwise this would just hide it.
 */
function closeWorkspaceWindow(windowId: number): boolean {
  const win = BrowserWindow.fromId(windowId);
  if (!win || win.isDestroyed()) {
    shellWindows.unregister(windowId);
    return false;
  }
  forceClosingWindowIds.add(windowId);
  win.close();
  return true;
}

/** Close whichever window holds this folder, if any. */
async function closeWorkspaceByPath(
  workspacePath: string,
): Promise<{ ok: true; closed: boolean } | { ok: false; error: string }> {
  const view = findView(workspacePath);
  if (view) return { ok: true, closed: await closeView(view) };
  const record = shellWindows.findByWorkspace(workspacePath);
  if (!record) return { ok: true, closed: false };
  return { ok: true, closed: closeWorkspaceWindow(record.windowId) };
}

// ── Renderer recovery ────────────────────────────────────────────────────────

/** Per window, else one crashy window burns the others' reload allowance. */
const rendererCrashTimestamps = new Map<number, number[]>();
const RENDERER_CRASH_WINDOW_MS = 60_000;
const RENDERER_CRASH_RELOAD_CAP = 3;

function recoverRenderer(win: PreviewOwner): void {
  if (win.isDestroyed()) return;

  const now = Date.now();
  let timestamps = rendererCrashTimestamps.get(win.id);
  if (!timestamps) {
    timestamps = [];
    rendererCrashTimestamps.set(win.id, timestamps);
  }
  timestamps.push(now);
  while (timestamps.length > 0 && now - timestamps[0]! > RENDERER_CRASH_WINDOW_MS) {
    timestamps.shift();
  }

  if (timestamps.length > RENDERER_CRASH_RELOAD_CAP) {
    const recoveryHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Minnow — recovery</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0e0e10; color: #e8e8ea; margin: 0; padding: 2rem; }
    h1 { font-size: 1.25rem; margin-bottom: 0.5rem; }
    p { color: #a0a0a8; line-height: 1.5; }
    button { margin-top: 1rem; padding: 0.5rem 1rem; font-size: 1rem; cursor: pointer; }
    code { background: #1a1a1e; padding: 0.15rem 0.35rem; border-radius: 4px; }
  </style>
</head>
<body>
  <h1>Minnow keeps crashing</h1>
  <p>The renderer restarted too many times. Check <code>~/.minnow/logs/crash.jsonl</code> for details.</p>
  <button type="button" onclick="location.reload()">Reload</button>
</body>
</html>`;
    void win.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(recoveryHtml)}`);
    return;
  }

  win.webContents.reload();
}

function wirePowerWakeNotifications(): void {
  const notify = (): void => {
    broadcastToShellWindows(channels.POWER_SCREEN_UNLOCKED);
  };
  powerMonitor.on('resume', notify);
  powerMonitor.on('unlock-screen', notify);
  powerMonitor.on('on-ac', backendPower.powerSourceChanged);
  powerMonitor.on('on-battery', backendPower.powerSourceChanged);
}

// ── IPC handlers ─────────────────────────────────────────────────────────────

function registerIpcHandlers(): void {
  registerPreviewHostIpc();
  installFluidCapture();
  registerDesktopNotificationIpc((win, sender) => {
    const view = workspaceOwner(sender);
    if (view) focusView(view);
    else focusWindow(win);
  }, appIconPath(), hostForSender);
  trustedIpc.handle(channels.WORKSPACE_DECK, (event, action: WorkspaceAction) => handleDeck(event.sender, action));
  trustedIpc.handle(channels.PROJECT_FILE_DROP, (event, request: ProjectFileRequest) => handleProjectFileDrop(event.sender, request));
  trustedIpc.handle(channels.APP_OPEN_EXTERNAL, async (_event, rawUrl: unknown) => {
    const url = allowedExternalUrl(rawUrl);
    if (!url) throw new Error('Unsupported external URL');
    await shell.openExternal(url);
  });

  trustedIpc.handle(
    channels.SHELL_REVEAL_IN_EXPLORER,
    async (_event, absolutePath: unknown, kind: unknown) => {
      if (typeof absolutePath !== 'string' || !absolutePath.trim()) {
        return { ok: false, error: 'path is required' };
      }
      if (kind !== 'file' && kind !== 'dir') {
        return { ok: false, error: 'kind must be file or dir' };
      }
      return revealAbsolutePathInExplorer(absolutePath.trim(), kind);
    },
  );

  // Synchronous so the renderer knows at dragstart whether to cancel its HTML5
  // drag; the native drag itself starts after the reply so the renderer can
  // still process dragover/drop while Windows and Linux spin the drag loop.
  trustedIpc.on(channels.SHELL_START_FILE_DRAG, (event, root: unknown, paths: unknown) => {
    const files = resolveFileDragPaths(root, paths);
    event.returnValue = files !== null;
    if (!files) return;
    const sender = event.sender;
    setImmediate(() => {
      void startShellFileDrag(sender, files, trayIconFallbackPath());
    });
  });

  trustedIpc.on(channels.DIAGNOSTICS_REPORT_ERROR, (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const p = payload as Record<string, unknown>;
    const kind = typeof p.kind === 'string' ? p.kind : 'renderer-error';
    const message = typeof p.message === 'string' ? p.message : '';
    const stack = typeof p.stack === 'string' ? p.stack : undefined;
    crashLog.logCrash({ source: 'renderer', kind, message, stack });
  });

  trustedIpc.handle(channels.WINDOW_WAIT_FOR_HOST, async ({ sender }) => {
    await desktopBackend?.ready;
    await openingWorkspaces.get(sender);
    if (!backendExited) return desktopBackend?.endpoint()?.token;
  });
  trustedIpc.handle(channels.DIAGNOSTICS_STARTUP, () => startupTimeline.snapshot());
  trustedIpc.handle(channels.DIAGNOSTICS_LAST_CRASH, () => {
    const marker = crashLog.readLastCrashMarker();
    crashLog.clearLastCrashMarker();
    return marker;
  });

  trustedIpc.handle(channels.DIAGNOSTICS_OOM_PAUSE, () => crashLog.readOomPauseMarker());

  trustedIpc.handle(channels.DIAGNOSTICS_CLEAR_OOM_PAUSE, () => {
    crashLog.clearOomPauseMarker();
  });

  trustedIpc.handle(channels.POWER_SET_CHAT_ACTIVE, (event, active: unknown) => {
    chatPowerGuard.setActive(event.sender.id, active === true && !quitInProgress);
  });

  trustedIpc.handle(channels.WINDOW_MINIMIZE, (event) => {
    hostForSender(event.sender)?.minimize();
  });

  trustedIpc.handle(channels.WINDOW_MAXIMIZE, (event) => {
    const win = hostForSender(event.sender);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });

  trustedIpc.handle(channels.WINDOW_CLOSE, (event) => {
    hostForSender(event.sender)?.close();
  });

  trustedIpc.handle(channels.WINDOW_IS_MAXIMIZED, (event) => {
    const win = hostForSender(event.sender);
    return win?.isMaximized() ?? false;
  });

  trustedIpc.handle(channels.WINDOW_IS_FULL_SCREEN, (event) => {
    const win = hostForSender(event.sender);
    return win?.isFullScreen() ?? false;
  });

  trustedIpc.handle(channels.WINDOW_RESTORE_FOCUS, (event) => {
    const win = hostForSender(event.sender);
    if (!win) return;
    restoreShellWindowFocus(win);
    setTimeout(() => restoreShellWindowFocus(win), 0);
  });

  trustedIpc.on(channels.TRAY_PUBLISH_STATUS, (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    const p = payload as Record<string, unknown>;
    const names = Array.isArray(p.localModelNames)
      ? p.localModelNames.filter((n): n is string => typeof n === 'string')
      : [];
    const status: TrayStatusSnapshot = {
      agentCount: typeof p.agentCount === 'number' ? p.agentCount : 0,
      localModelCount: typeof p.localModelCount === 'number' ? p.localModelCount : 0,
      localModelNames: names,
    };
    trayManager?.updateStatus(status);
  });

  trustedIpc.on(channels.TRAY_NOTIFY_READY, (event) => {
    const win = hostForSender(event.sender);
    if (!win || win.isDestroyed()) return;
    trayStateFor(win.id).ready = true;
    flushQueuedTrayCommands(win);
  });

  trustedIpc.on(channels.WINDOW_CLOSE_PROMPT_RESULT, (event, payload: unknown) => {
    const win = hostForSender(event.sender);
    if (!win || win.isDestroyed()) return;
    const parsed = parseWindowClosePromptIpc(payload);
    settleClosePrompt(win.id, parsed.requestId, parsed);
  });

  trustedIpc.handle(channels.TRAY_GET_CLOSE_TO_TRAY, () => closeToTrayEnabled);

  trustedIpc.handle(channels.TRAY_SET_CLOSE_TO_TRAY, async (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') return closeToTrayEnabled;
    closeToTrayEnabled = await writeCloseToTrayPreference(enabled, persistDesktopShell);
    trayManager?.rebuildMenu();
    broadcastToShellWindows(channels.TRAY_CLOSE_TO_TRAY_CHANGED, closeToTrayEnabled);
    return closeToTrayEnabled;
  });

  trustedIpc.handle(channels.TRAY_GET_WINDOW_CLOSE_ACTION, () => windowCloseAction);

  trustedIpc.handle(channels.TRAY_SET_WINDOW_CLOSE_ACTION, async (_event, action: unknown) => {
    windowCloseAction = await writeWindowCloseAction(normalizeWindowCloseAction(action), persistDesktopShell);
    return windowCloseAction;
  });

  trustedIpc.handle(channels.TRAY_GET_LOGIN_ITEM, () => readLoginItemSnapshot());

  trustedIpc.handle(channels.TRAY_SET_LOGIN_ITEM, (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') return readLoginItemSnapshot();
    const next = writeLoginItemOpenAtLogin(enabled);
    trayManager?.rebuildMenu();
    return next;
  });

  trustedIpc.handle(channels.APP_GET_HARDWARE_ACCELERATION, () =>
    readHardwareAccelerationPreference(),
  );

  trustedIpc.handle(channels.APP_SET_HARDWARE_ACCELERATION, async (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') return readHardwareAccelerationPreference();
    return writeHardwareAccelerationPreference(enabled, persistDesktopShell);
  });

  trustedIpc.handle(channels.APP_RESTART, async () => {
    if (!await prepareDesktopQuit()) return;
    app.relaunch();
    app.exit(0);
  });

  trustedIpc.handle(channels.SHELL_GET_ZOOM_PERCENT, () => shellZoomPercent);

  // Shell zoom stays an app-wide preference, so apply it everywhere — but this
  // used to ignore `event.sender` entirely and zoom whichever window happened to
  // be `mainWindow`.
  trustedIpc.handle(channels.SHELL_SET_ZOOM_PERCENT, async (event, percent: unknown) => {
    if (typeof percent !== 'number' || !Number.isFinite(percent)) return shellZoomPercent;
    shellZoomPercent = await writeShellZoomPercent(percent, persistDesktopShell);
    for (const win of listShellWindows()) {
      for (const view of renderers(win)) {
        applyShellZoom(view.webContents, shellZoomPercent);
        view.webContents.send(channels.SHELL_ZOOM_PERCENT_CHANGED, shellZoomPercent);
      }
    }
    return shellZoomPercent;
  });

  trustedIpc.handle(channels.WINDOW_NEW, async () => openNewShellWindow());

  trustedIpc.handle(channels.COMPUTER_OPEN, (_event, request: { id: string; name: string; url: string; hash?: string }) =>
    openComputerWindow({ id: String(request?.id), name: String(request?.name ?? 'Minnow').slice(0, 80), url: String(request?.url), hash: request?.hash }, {
      icon: appIconPath(),
      readComputers: since => fetchBackendJson(`/api/computers?since=${since}&wait=${since ? 25_000 : 0}`, 35_000),
    }));
  trustedIpc.handle(channels.COMPUTER_CLOSE, (_event, id: unknown) => closeComputerWindow(id));

  trustedIpc.handle(channels.WINDOW_CODE_READY, (event) => {
    const win = hostForSender(event.sender);
    if (!win || shellWindows.get(win.id)?.appId) return;
    codeCommandReady.add(event.sender.id);
    for (const command of pendingCodeCommands.get(event.sender.id) ?? []) {
      event.sender.send(channels.WINDOW_CODE_COMMAND, command);
    }
    pendingCodeCommands.delete(event.sender.id);
  });

  trustedIpc.handle(channels.WINDOW_CODE_LINK, (event, requestId: string, chatId: string) => {
    const source = codeCommandOrigins.get(requestId);
    if (!source || source.targetId !== event.sender.id || typeof chatId !== 'string') return;
    codeCommandOrigins.delete(requestId);
    const origin = webContents.fromId(source.originId);
    if (origin && !origin.isDestroyed()) origin.send(channels.WINDOW_CODE_LINK, source.issueId, chatId);
  });

  trustedIpc.handle(channels.WINDOW_CODE_COMMAND, async (event, command: CodeWindowCommand) => {
    if (!command || typeof command.workspacePath !== 'string' || !command.workspacePath.trim() ||
        !['seed', 'file', 'chat', 'board', 'activity'].includes(command.kind)) {
      return { ok: false, error: 'Invalid Code window command' };
    }
    const source = workspaceOwner(event.sender);
    const deck = source && decks.get(source.host.id);
    const local = deck?.find(command.workspacePath.trim());
    const switching = deck && local && deck.active !== local && command.kind === 'chat';
    if (switching && typeof command.chatId === 'string' && command.chatId.trim()) {
      return deck.selectChat(source, local, command.chatId.trim(), command.sidebarScrollTop);
    }
    if (!switching) {
      const opened = await openOrFocusWorkspaceWindow(command.workspacePath.trim());
      if (!opened.ok) return opened;
    }
    const target = findView(command.workspacePath.trim())?.webContents;
    if (!target || target.isDestroyed()) return { ok: false, error: 'Code window unavailable' };
    if (command.kind === 'seed' && command.issueId) {
      const requestId = String(++codeCommandSequence);
      codeCommandOrigins.set(requestId, { originId: event.sender.id, targetId: target.id, issueId: command.issueId });
      command = { ...command, requestId };
      setTimeout(() => codeCommandOrigins.delete(requestId), 60 * 60 * 1000).unref();
    }
    if (codeCommandReady.has(target.id)) target.send(channels.WINDOW_CODE_COMMAND, command);
    else pendingCodeCommands.set(target.id, [...(pendingCodeCommands.get(target.id) ?? []), command]);
    if (switching && deck && local && !deck.isClosing(local)) deck.select(local);
    return { ok: true };
  });

  trustedIpc.handle(channels.WINDOW_OPEN_WORKSPACE, async (_event, workspacePath: unknown) => {
    if (typeof workspacePath !== 'string' || !workspacePath.trim()) {
      return { ok: false, error: 'workspacePath is required' };
    }
    return openOrFocusWorkspaceWindow(workspacePath.trim());
  });

  trustedIpc.handle(channels.WINDOW_LIST_WORKSPACES, () =>
    listWorkspaceWindows().map(record => record.workspacePath).filter(Boolean),
  );

  trustedIpc.handle(channels.WINDOW_LIST_WORKSPACE_WINDOWS, () => listWorkspaceWindows());

  trustedIpc.handle(channels.WINDOW_CLOSE_WORKSPACE, (_event, workspacePath: unknown) => {
    if (typeof workspacePath !== 'string' || !workspacePath.trim()) {
      return { ok: false, error: 'workspacePath is required' };
    }
    return closeWorkspaceByPath(workspacePath.trim());
  });

  trustedIpc.handle(channels.WINDOW_SWITCH_WORKSPACE, async (event, workspacePath: unknown) => {
    if (typeof workspacePath !== 'string' || !workspacePath.trim()) {
      return { ok: false, error: 'workspacePath is required' };
    }
    const win = hostForSender(event.sender);
    if (!win || win.isDestroyed()) return { ok: false, error: 'No window' };
    const source = workspaceOwner(event.sender);
    if (source) {
      // A main-folder change rebinds this workspace, unlike adding a folder via the picker.
      try {
        const deck = decks.get(win.id)!;
        const destination = workspacePath.trim();
        if (deck.find(destination) === source) return { ok: true };
        if (findView(destination)) return { ok:false, error:'This workspace is already open.' };
        const replacement = await deck.open(destination);
        deck.move(replacement, source);
        deck.remove(source);
        deck.select(replacement);
        setImmediate(() => disposeWorkspace(source));
        return { ok: true };
      } catch (err) { return { ok: false, error: String(err) }; }
    }
    return retargetShellWindow(win, workspacePath.trim());
  });

  trustedIpc.handle(channels.WINDOW_OPEN_APP, async (event, appId: unknown) => {
    return openOrFocusAppWindow(appId, hostForSender(event.sender));
  });

  trustedIpc.handle(channels.WINDOW_HAS_APP, (_event, appId: unknown) => {
    if (!isAppWindowAllowed(appId)) return { open: false };
    return { open: Boolean(shellWindows.findAppWindow(appId)) };
  });
}

// ── Window chrome ────────────────────────────────────────────────────────────

function wireShellWindowState(win: BrowserWindow): void {
  const emit = (): void => {
    if (win.isDestroyed()) return;
    for (const view of renderers(win)) {
      view.webContents.send(channels.WINDOW_MAXIMIZED_CHANGED, win.isMaximized());
      view.webContents.send(channels.WINDOW_FULL_SCREEN_CHANGED, win.isFullScreen());
    }
  };

  win.on('maximize', emit);
  win.on('unmaximize', emit);
  win.on('enter-full-screen', emit);
  win.on('leave-full-screen', emit);
  win.webContents.on('did-finish-load', emit);
}

function wireShellWindowVisibility(win: BrowserWindow): void {
  const emit = (): void => {
    if (win.isDestroyed()) return;
    const visible = win.isVisible() && !win.isMinimized();
    for (const view of renderers(win)) {
      view.webContents.send(channels.WINDOW_VISIBILITY_CHANGED, visible && view.webContents === activeContents(win));
    }
  };

  // Minimizing is not backgrounding: only hide/show move a window in and out of
  // the tray, and only that decides whether the next launch restores it.
  win.on('show', () => {
    markWindowBackgrounded(win.id, false);
    notifyWorkspaceWindowsChanged();
    emit();
  });
  win.on('hide', () => {
    markWindowBackgrounded(win.id, true);
    notifyWorkspaceWindowsChanged();
    emit();
  });
  win.on('minimize', emit);
  win.on('restore', emit);
  win.webContents.on('did-finish-load', emit);
}

async function pauseOrchestrateBoardsInRenderer(win: PreviewOwner): Promise<void> {
  if (win.isDestroyed()) return;
  try {
    win.webContents.send(channels.BOARD_PAUSE_FOR_SHUTDOWN);
    await win.webContents.executeJavaScript(
      '(typeof globalThis.__minnowPrepareForShutdown==="function"&&globalThis.__minnowPrepareForShutdown())||(typeof globalThis.__minnowPauseBoardsForShutdown==="function"&&globalThis.__minnowPauseBoardsForShutdown())',
      true,
    );
  } catch {
  }
}

// ── Shutdown ─────────────────────────────────────────────────────────────────

async function shutdownRuntime(): Promise<void> {
  const modelShutdown = isDev
    ? callBackend('/api/models/shutdown', { method: 'POST' }, 30_000).catch((err) => {
      console.error('[electron] shutdown model serves failed:', err);
    })
    : Promise.resolve();
  try {
    if (!backendExited) {
      // Let renderers settle while their transport still exists. A wedged
      // renderer must not keep the backend alive indefinitely during quit.
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all(listShellWindows().flatMap(renderers).map(pauseOrchestrateBoardsInRenderer)),
          new Promise<void>(resolve => { deadline = setTimeout(resolve, 5_000); }),
        ]);
      } finally {
        clearTimeout(deadline);
      }
    }
    destroyAllPreviewHosts();
    if (isDev) {
      await callBackend('/api/browser-agent/shutdown', { method: 'POST' }).catch((err) => {
        console.error('[electron] shutdown Agent Browser failed:', err);
      });
    }
  } finally {
    try {
      await modelShutdown;
    } finally {
      await desktopBackend?.close();
    }
  }
}

/** Quit, settings restart and update installation must all allow cancellation
 * before any service is stopped. Only the first caller owns the final exit. */
async function prepareDesktopQuit(): Promise<boolean> {
  if (checkingQuit || quitInProgress) return false;
  checkingQuit = true;
  try {
    for (const deck of decks.values()) {
      if (!await prepareWindowClose(deck)) return false;
    }
    quitInProgress = true;
    setWindowStateQuitting(true);
    await saveWindowSetForQuit();
    chatPowerGuard.dispose();
    disposeFluidCapture();
    trayManager?.destroyTray();
    disposeUpdater();
    // Once shutdown starts, finish exiting even if a service fails to stop.
    await shutdownRuntime().catch(err => console.error('[electron] shutdown error:', err));
    quitReady = true;
    return true;
  } finally {
    checkingQuit = false;
  }
}

function restoreShellWindowFocus(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  activeContents(win).focus();
}

/** Focus a specific window, else the most recently focused one. */
function focusWindow(target?: BrowserWindow | null): void {
  const win = target && !target.isDestroyed() ? target : focusedShellWindow();
  if (!win) return;
  restoreShellWindowFocus(win);
}

/** Tray commands go to the focused window. */
function sendTrayCommand(command: TrayRendererCommand): void {
  const win = focusedShellWindow();
  if (!win) return;
  const state = trayStateFor(win.id);
  if (!state.ready) {
    state.queue.push(command);
    return;
  }
  activeContents(win).send(channels.TRAY_COMMAND, command);
}

function flushQueuedTrayCommands(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  const state = trayStateFor(win.id);
  while (state.queue.length > 0) {
    const command = state.queue.shift();
    if (command) activeContents(win).send(channels.TRAY_COMMAND, command);
  }
}

function requestExplicitQuit(): void {
  app.quit();
}

// ── Tray ─────────────────────────────────────────────────────────────────────

async function persistWindowCloseAnswer(
  answer: WindowClosePromptReply,
): Promise<WindowClosePromptReply> {
  if (answer.remember && answer.action !== 'cancel') {
    windowCloseAction = await writeWindowCloseAction(answer.action, persistDesktopShell);
  }
  return answer;
}

/**
 * Ask what closing one of several windows should do.
 *
 * Prefers the in-app Minnow dialog in that window. Native MessageBox is only
 * used when the renderer is not ready yet. "Remember" writes the answer to
 * `config.json`; the Desktop settings section can set it back to asking.
 */
async function promptWindowClose(
  win: BrowserWindow,
): Promise<WindowClosePromptReply> {
  const record = shellWindows.get(win.id);
  const folder = record?.workspacePath?.trim() ?? '';
  const name = folder ? workspaceMenuLabel(folder) : 'this window';
  const count = decks.get(win.id)?.views.length ?? 0;
  const copy = count > 1
    ? buildWindowClosePromptCopy('', 'this window with ' + count + ' workspaces')
    : buildWindowClosePromptCopy(folder, name);

  if (!win.isDestroyed() && trayStateFor(win.id).ready) {
    restoreShellWindowFocus(win);
    const inApp = await askRendererWindowClose(win, copy);
    if (inApp) return persistWindowCloseAnswer(inApp);
  }

  const { response, checkboxChecked } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Close workspace', 'Keep in background', 'Cancel'],
    defaultId: 1,
    cancelId: 2,
    title: copy.title,
    message: copy.heading,
    detail: formatNativeWindowCloseDetail(copy),
    checkboxLabel: copy.checkboxLabel,
    checkboxChecked: false,
    noLink: true,
  });

  const action: WindowClosePromptReply['action'] =
    response === 0 ? 'close' : response === 1 ? 'background' : 'cancel';
  return persistWindowCloseAnswer({ action, remember: checkboxChecked === true });
}

function ensureTrayManager(): TrayManager {
  if (!trayManager) {
    trayManager = createTrayManager({
      trayIconPath,
      trayIconFallbackPath,
      // Closing every workspace can now really leave zero windows, so the tray
      // has to be able to bring one back rather than clicking into nothing.
      focusMainWindow: () => {
        if (shellWindows.size > 0) {
          focusWindow();
          return;
        }
        bootstrap()
          .then(() => restoreShellWindows())
          .catch(failBootstrap);
      },
      newWindow: () => {
        void openNewShellWindow();
      },
      requestQuit: requestExplicitQuit,
      sendTrayCommand: (command) => {
        focusWindow();
        sendTrayCommand(command);
      },
      getCloseToTray: () => closeToTrayEnabled,
      setCloseToTray: async (enabled) => {
        closeToTrayEnabled = await writeCloseToTrayPreference(enabled, persistDesktopShell);
        broadcastToShellWindows(channels.TRAY_CLOSE_TO_TRAY_CHANGED, closeToTrayEnabled);
        return closeToTrayEnabled;
      },
      getLoginItem: readLoginItemSnapshot,
      setLoginItem: writeLoginItemOpenAtLogin,
      isQuitInProgress: () => quitInProgress,
      listWorkspaceWindows,
      countWindows: () => listShellWindows().filter(win => !shellWindows.get(win.id)?.appId).length,
      focusWorkspaceWindow: (windowId) => {
        const view = viewById(windowId);
        if (view instanceof WorkspaceOwner) focusView(view);
        else if (view && !view.isDestroyed()) focusWindow(view);
      },
      closeWorkspaceWindow: (windowId) => {
        const view = viewById(windowId);
        if (view instanceof WorkspaceOwner) void closeView(view).catch(console.error);
        else closeWorkspaceWindow(windowId);
      },
      isForceClosing: (windowId) => forceClosingWindowIds.has(windowId),
      getWindowCloseAction: () => windowCloseAction,
      promptWindowClose: promptWindowClose,
    });
  }
  return trayManager;
}

// ── Main window ──────────────────────────────────────────────────────────────

function wireWorkspaceRenderer(win: PreviewOwner) {
  win.webContents.once('dom-ready', () => {
    startupTimeline.mark('First document ready');
    if (win instanceof WorkspaceOwner && openingWorkspaces.has(win.webContents)
      && !win.isDestroyed() && !quitInProgress && !win.host.isVisible()) {
      win.host.show();
      win.webContents.focus();
    }
  });
  win.webContents.once('did-finish-load', () => startupTimeline.mark('First page loaded'));
  const host = () => win instanceof WorkspaceOwner ? win.host : win;
  // Window-local, not a `globalShortcut` — that would take Ctrl/Cmd+Shift+N
  // away from every other app on the machine.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key?.toLowerCase() !== 'n') return;
    if (!input.shift) return;
    const modifier = process.platform === 'darwin' ? input.meta : input.control;
    if (!modifier) return;
    event.preventDefault();
    void openNewShellWindow();
  });

  const offerHungRendererRestart = wireShellRendererHealth(win, {
    isQuitting: () => quitInProgress,
    confirmRestart: async (signal) => {
      const { response } = await dialog.showMessageBox(host(), {
        type: 'warning', title: 'Minnow is unresponsive', message: 'This Minnow window has stopped responding.',
        detail: 'Restart the renderer to reopen this workspace. Unsaved changes in affected views may be lost.',
        buttons: ['Keep waiting', 'Restart renderer'], defaultId: 0, cancelId: 0, noLink: true, signal,
      });
      return response === 1;
    },
    record: (kind, details) => {
      const metric = app.getAppMetrics().find(process => process.pid === details.rendererPid);
      crashLog.logCrash({
        source: 'renderer', kind,
        extra: {
          ...details,
          cumulativeCPUSeconds: metric?.cpu.cumulativeCPUUsage,
          workingSetKiB: metric?.memory.workingSetSize,
        },
      });
    },
  });
  wireShellReload(win, () => {
    if (!backendExited) return offerHungRendererRestart();
    // A normal reload needs a working host to save drafts and serve the page.
    if (backendRetryAvailable && !quitInProgress) retryDesktopBackend();
    return true;
  });
  win.webContents.on('context-menu', (_event, params) => {
    const items = buildShellEditMenu(params);
    if (items.length) Menu.buildFromTemplate(items).popup({ window: host() });
  });
  wireChatPowerGuard(win.webContents, chatPowerGuard);
  wireShellNavigation(win.webContents, shellBaseUrl, {
    trust: trustShellWebContents,
    untrust: untrustShellWebContents,
    openExternal: (url) => shell.openExternal(url),
  });
  wireShellZoom(win, {
    readPercent: async () => shellZoomPercent,
    writePercent: async (percent) => {
      shellZoomPercent = await writeShellZoomPercent(percent, persistDesktopShell);
      return shellZoomPercent;
    },
    notifyPercentChanged: (percent) => {
      if (win.isDestroyed()) return;
      win.webContents.send(channels.SHELL_ZOOM_PERCENT_CHANGED, percent);
    },
  });
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    console.error(
      `[electron] Failed to load ${validatedURL}: ${errorDescription} (${errorCode})`,
    );
    if (!(win instanceof WorkspaceOwner) && !win.isDestroyed() && !host().isVisible()) {
      host().show();
    }
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    crashLog.logCrash({
      source: 'renderer',
      kind: 'render-process-gone',
      reason: details.reason,
      exitCode: details.exitCode,
      message: `Renderer process gone: ${details.reason}`,
    });
    crashLog.writeLastCrashMarker({
      kind: 'render-process-gone',
      reason: details.reason,
      exitCode: details.exitCode,
      message: `Renderer process gone: ${details.reason}`,
    });
    if (details.reason === 'oom') {
      crashLog.writeOomPauseMarker();
    }
    crashLog.flushCrashLogSync();
    if (details.reason === 'clean-exit' || win.isDestroyed() || quitInProgress || backendExited) return;
    recoverRenderer(win);
  });
}

interface ShellWindowOptions {
  workspacePath?: string;
  bounds?: PersistedWindowState;
  appId?: string;
  slot?: WindowSlot;
  temporaryGate?: boolean;
}

/**
 * One SPA renderer per workspace.
 *
 * The workspace reaches the renderer through `webPreferences.additionalArguments`,
 * read in preload from `process.argv` and exposed as `window.minnow.viewContext`.
 * No IPC round-trip, and it works in dev and packaged alike.
 *
 * Preload is electron/preload.mjs; Electron treats .js preloads as CommonJS.
 */
async function createShellWindow(options: ShellWindowOptions = {}): Promise<BrowserWindow> {
  const workspacePath = options.workspacePath?.trim() ?? '';
  const saved = options.bounds ?? (await loadWindowSet()).windows[0]!;
  const preloadPath = path.join(__dirname, 'preload.mjs');
  const viewId = shellWindows.nextViewId();
  const appId = options.appId?.trim() || undefined;

  const extraArgs = [
    `--minnow-workspace=${workspacePath}`,
    `--minnow-view-id=${viewId}`,
  ];
  if (appId) extraArgs.push(`--minnow-app-window=${appId}`);

  const hosted = Boolean(workspacePath && !appId);
  const win = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    x: saved.x,
    y: saved.y,
    show: false,
    icon: appIconPath(),
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: macTrafficLightPosition(shellZoomFactorFromPercent(shellZoomPercent)),
        }
      : { frame: false, thickFrame: true }),
    backgroundColor: '#0e0e10',
    webPreferences: hosted ? { sandbox: true, contextIsolation: true } : {
      preload: preloadPath,
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      zoomFactor: shellZoomFactorFromPercent(shellZoomPercent),
      backgroundThrottling: false,
      additionalArguments: extraArgs,
    },
  });

  shellWindows.register(win.id, workspacePath, viewId, appId);
  startupTimeline.mark('Main window created');
  win.once('show', () => {
    if (firstShellShown || quitInProgress) return;
    firstShellShown = true;
    startupTimeline.mark('Main window visible');
    if (desktopBackend?.endpoint()) desktopBackend.shellVisible();
  });
  const deck = hosted ? new DesktopDeck(win) : undefined;
  if (!deck) wireWorkspaceRenderer(win);
  if (devUserData) {
    const title = appId ? `Minnow Dev — ${appId.charAt(0).toUpperCase()}${appId.slice(1)}` : 'Minnow Dev';
    win.setTitle(title);
    win.on('page-title-updated', (event) => event.preventDefault());
  } else if (appId) {
    win.setTitle(`Minnow — ${appId.charAt(0).toUpperCase()}${appId.slice(1)}`);
  }
  if (!deck) notifyWorkspaceWindowsChanged();
  win.on('focus', () => shellWindows.markFocused(win.id));

  wireShellWindowVisibility(win);


  if (saved.isMaximized) {
    win.maximize();
  }

  if (!appId) {
    const persist = trackWindowState(win, () => deck?.savedView?.path ?? shellWindows.get(win.id)?.workspacePath ?? '', deck ? () => ({
      // A view is attached before the claim and navigation have succeeded.
      paths: deck.views.filter(view => !deck.opening.has(view)).map(view => view.path),
      restore: deck.restore, url: deck.savedView?.webContents.getURL() ?? '',
    }) : undefined, options.slot, options.temporaryGate);
    if (deck) deck.persist = persist;
  }
  wireShellWindowState(win);

  const showFallbackTimer = setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) {
      console.warn('[electron] Showing window after load timeout');
      win.show();
    }
  }, 15_000);

  win.once('show', () => clearTimeout(showFallbackTimer));
  win.once('ready-to-show', () => {
    clearTimeout(showFallbackTimer);
    win.show();
  });

  win.on('closed', () => {
    clearTimeout(showFallbackTimer);
    shellWindows.unregister(win.id);
    trayReadyByWindow.delete(win.id);
    rendererCrashTimestamps.delete(win.id);
    forceClosingWindowIds.delete(win.id);
    notifyWorkspaceWindowsChanged();
  });

  ensureTrayManager().wireWindowClose(win);
  if (deck) {
    let approved = false;
    let checking = false;
    win.on('close', event => {
      if (event.defaultPrevented || approved || quitInProgress) return;
      event.preventDefault();
      if (checking) return;
      checking = true;
      void prepareWindowClose(deck).then(saved => {
        if (!saved || win.isDestroyed()) return;
        approved = true;
        win.close();
      }).catch(console.error).finally(() => { checking = false; });
    });
  }
  return win;
}

function minnowHomeDir(): string {
  const override = process.env.MINNOW_HOME;
  if (typeof override === 'string' && override.trim()) return override.trim();
  const homedir = os.homedir();
  if (homedir) return path.join(homedir, '.minnow');
  return path.join(os.tmpdir(), '.minnow');
}

/** The per-boot credential the server writes at startup. */
function readServerSessionToken(): string {
  if (backendExited) return '';
  if (!isDev) return desktopBackend?.shellEndpoint()?.token ?? '';
  try {
    return fs.readFileSync(path.join(minnowHomeDir(), 'session-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

async function requestBackend(route: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  await shellLoadUrl();
  await desktopBackend?.ready;
  if (backendExited) throw new Error('Minnow backend is unavailable.');
  return fetchFromHost(route, init, timeoutMs);
}

async function fetchFromHost(route: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const endpoint = desktopBackend?.endpoint();
  const base = workspaceClaimHttpBase({
    isDev,
    backendUrl: endpoint?.url,
    devUrl,
  });
  if (!base) throw new Error('Minnow backend is unavailable.');
  const token = endpoint?.token ?? readServerSessionToken();
  const headers = new Headers(init.headers);
  if (token) headers.set('X-Minnow-Token', token);
  const response = await fetch(`${base}${route}`, {
    ...init,
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`${route} failed (${response.status})${detail ? `: ${detail}` : ''}`);
  }
  return response;
}

async function callBackend(route: string, init: RequestInit, timeoutMs = 5_000): Promise<void> {
  await (await requestBackend(route, init, timeoutMs)).body?.cancel();
}

async function fetchBackendJson<T>(route: string, timeoutMs: number): Promise<T> {
  return await (await requestBackend(route, {}, timeoutMs)).json() as T;
}

async function persistDesktopShell(patch: Record<string, unknown>): Promise<void> {
  await callBackend('/api/config/meta', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ desktopShell: patch }),
  });
}

async function callOpenWorkspaceApi(method: 'POST' | 'DELETE', workspacePath: string, request = requestBackend): Promise<void> {
  const response = await request('/api/workspace/open', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: workspacePath }),
  }, 5_000);
  await response.body?.cancel();
}

async function claimWorkspaceOnServer(workspacePath: string): Promise<void> {
  try {
    await callOpenWorkspaceApi('POST', workspacePath);
  } catch (err) {
    console.warn('[electron] could not register open workspace:', err);
    throw err;
  }
}

async function releaseWorkspaceOnServer(workspacePath: string): Promise<void> {
  try {
    await callOpenWorkspaceApi('DELETE', workspacePath);
  } catch {
    // The server may already be gone; the registry is in-memory anyway.
  }
}

/**
 * Use the server's own path normalizer so window keys and allowlist keys agree.
 * Writing a third normalizer here is how the duplicate-open rule would quietly
 * stop working on Windows and macOS.
 */
async function installWorkspaceKeyNormalizer(): Promise<void> {
  try {
    const mod = await importServerModule<{
      normalizeWorkspacePathKey: (absPath: string) => string;
    }>('workspace/safe-path.js');
    normalizeWorkspaceKey = mod.normalizeWorkspacePathKey;
  } catch (err) {
    console.warn('[electron] falling back to identity workspace keys:', err);
  }
}

/**
 * A fresh window at the folder gate. The user picks a folder there, and that
 * pick goes through `WINDOW_OPEN_WORKSPACE`, so the duplicate-open rule still
 * applies.
 */
async function openNewShellWindow(): Promise<
  { ok: true } | { ok: false; error: string }
> {
  try {
    await bootstrap();
    const win = await openShellWindow({});
    focusWindow(win);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Reuse an existing desktop workspace window when opening the same folder.
 * Other browser or LAN viewers may still share the workspace; per-chat
 * revisions reconcile their concurrent session writes.
 */
async function openOrFocusWorkspaceWindow(
  workspacePath: string,
): Promise<{ ok: true; focused: boolean } | { ok: false; error: string }> {
  const view = findView(workspacePath);
  if (view) {
    focusView(view);
    return { ok: true, focused: true };
  }
  const existing = shellWindows.findByWorkspace(workspacePath);
  if (existing) {
    const win = BrowserWindow.fromId(existing.windowId);
    if (win && !win.isDestroyed()) {
      focusWindow(win);
      return { ok: true, focused: true };
    }
    shellWindows.unregister(existing.windowId);
  }

  // A window still sitting at the folder gate adopts the folder rather than
  // spawning a second, empty window beside itself.
  const gateWindow = listShellWindows().find(
    (win) => !shellWindows.get(win.id)?.workspacePath,
  );
  if (gateWindow) {
    // The gate window is destroyed by the retarget, so focus whatever replaced
    // it rather than a handle that is already gone.
    const retargeted = await retargetShellWindow(gateWindow, workspacePath);
    if (!retargeted.ok) return retargeted;
    const adopted = shellWindows.findByWorkspace(workspacePath);
    focusWindow(adopted ? BrowserWindow.fromId(adopted.windowId) : null);
    return { ok: true, focused: false };
  }

  try {
    await openShellWindow({ workspacePath });
    return { ok: true, focused: false };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * One dedicated window per app. Opening again focuses the existing window.
 * App windows keep their own reference to the caller's folder until closed.
 */
async function openOrFocusAppWindow(
  appId: unknown,
  sender: BrowserWindow | null,
): Promise<{ ok: true; focused: boolean } | { ok: false; error: string }> {
  const denial = appWindowDenialReason(appId);
  if (denial) return { ok: false, error: denial };
  const id = appId as string;

  const existing = shellWindows.findAppWindow(id);
  if (existing) {
    const win = BrowserWindow.fromId(existing.windowId);
    if (win && !win.isDestroyed()) {
      focusWindow(win);
      return { ok: true, focused: true };
    }
    shellWindows.unregister(existing.windowId);
  }

  const senderRecord = sender && !sender.isDestroyed() ? shellWindows.get(sender.id) : undefined;
  const workspacePath =
    senderRecord?.workspacePath?.trim() ||
    shellWindows.list().find((record) => record.workspacePath && !record.appId)?.workspacePath ||
    '';
  if (!workspacePath) {
    return { ok: false, error: 'Open a workspace folder first' };
  }

  try {
    await bootstrap();
    await openShellWindow({ workspacePath, appId: id });
    return { ok: true, focused: false };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Switching folders inside a window is "tell main this view is now folder X,
 * then reload the renderer". Everything the old in-renderer teardown rebuilt is
 * persisted per workspace on disk, so a reload is strictly safer than a partial
 * reset.
 */
async function retargetShellWindow(
  win: BrowserWindow,
  workspacePath: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (shellWindows.get(win.id)?.appId) {
    return { ok: false, error: 'Cannot switch the folder of an app window' };
  }

  // Already this view: focusing is enough. Replacing the window made Open plan
  // (and any other launch that passed the same folder with different spelling)
  // look like the workspace opened a second time.
  if (shellWindows.isWindowOnWorkspace(win.id, workspacePath)) {
    focusWindow(win);
    return { ok: true };
  }

  const bound = findView(workspacePath);
  if (bound) {
    focusView(bound);
    return { ok: false, error: 'That folder is already open in another window' };
  }
  const clash = shellWindows.findByWorkspace(workspacePath);
  if (clash && clash.windowId !== win.id) {
    const other = BrowserWindow.fromId(clash.windowId);
    if (other && !other.isDestroyed()) {
      focusWindow(other);
      return { ok: false, error: 'That folder is already open in another window' };
    }
    shellWindows.unregister(clash.windowId);
  }

  const previous = shellWindows.get(win.id)?.workspacePath ?? '';

  // additionalArguments are fixed at window creation, so a retarget needs a new
  // window rather than a reload of this one.
  //
  // The replacement claims the folder itself in `createShellWindow`, and
  // `openShellWindow` unregisters the outgoing window before destroying it — so
  // its `closed` handler releases nothing. Claiming here as well left the new
  // folder on refcount 2 and pinned inside the filesystem allowlist forever;
  // releasing the old folder is this function's only registry work.
  try {
    await openShellWindow({ workspacePath, replacing: win });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (previous && previous !== workspacePath) {
    await releaseWorkspaceOnServer(previous);
  }
  return { ok: true };
}

// ── Bootstrap ────────────────────────────────────────────────────────────────

function resolveElectronAppRoot(): string {
  if (app.isPackaged) {
    return app.getAppPath();
  }
  return getProjectRoot();
}

function startDesktopBackend(recoveryPort?: string): DesktopBackend {
  const args = [resolveElectronAppRoot(), app.isPackaged ? 'packaged' : 'unpackaged'];
  if (recoveryPort) args.push(recoveryPort);
  const child = utilityProcess.fork(
    path.join(__dirname, 'backend-entry.js'),
    args,
    { serviceName: BACKEND_SERVICE_NAME },
  );
  let pid: number | undefined;
  child.once('spawn', () => {
    pid = child.pid;
    startupTimeline.mark('Backend started');
  });
  child.on('message', message => {
    startupTimeline.backendStage(message);
    const demand = readBackendPowerDemand(message);
    if (demand && !quitInProgress) backendPower.update(demand);
  });
  return superviseBackend(child, code => handleBackendExit(code, pid));
}

async function resolveLoadUrl(): Promise<string> {
  if (isDev) return devUrl;
  const backend = desktopBackend = startDesktopBackend();
  const shell = await backend.shell;
  startupTimeline.mark('Desktop page available');
  void backend.ready.then(() => {
    startupTimeline.mark('Backend ready');
    if (firstShellShown && !quitInProgress) backend.shellVisible();
  }).catch(failBootstrap);
  return shell.url;
}

function handleBackendExit(code: number, pid?: number): void {
  backendPower.release();
  const recovering = backendExited;
  backendExited = true;
  setTrustedShellUrl(null);
  crashLog.logCrash({
    source: 'child',
    kind: 'backend-exited',
    message: 'The Minnow backend exited unexpectedly.',
    exitCode: code,
    extra: { backendPid: pid },
  });
  crashLog.flushCrashLogSync();
  // An exit while restoring claims belongs to the recovery already in progress.
  if (recovering) return;
  void recoverDesktopBackend().catch(error => console.error('[electron] Backend recovery failed:', error));
}

const backendRestarts: number[] = [];

function retryDesktopBackend(): void {
  backendRetryAvailable = false;
  void recoverDesktopBackend(true).catch(error => console.error('[electron] Backend retry failed:', error));
}

async function recoverDesktopBackend(manual = false): Promise<void> {
  const finishRequests = blockBackendRequests(session.defaultSession, shellBaseUrl);
  try {
    destroyAllPreviewHosts();
    if (quitInProgress) return;
    if (manual || allowBackendRestart(backendRestarts)) {
      const backend = desktopBackend = startDesktopBackend(new URL(shellBaseUrl).port || '80');
      await restoreBackendClaims(backend, shellBaseUrl, claimedViews,
        (method, folder) => callOpenWorkspaceApi(method, folder, fetchFromHost));
      if (quitInProgress) return;
      backendExited = false;
      setTrustedShellUrl(shellBaseUrl);
      if (firstShellShown) backend.shellVisible();
      crashLog.logCrash({ source: 'child', kind: 'backend-recovered' });
    }
  } catch (error) {
    if (quitInProgress) return;
    crashLog.logCrash({ source: 'child', kind: 'backend-recovery-failed', message: formatUnknownError(error).message });
    await desktopBackend?.close();
    backendPower.release();
  } finally {
    finishRequests(!backendExited);
  }
  if (quitInProgress) return;
  if (!backendExited) {
    for (const view of listShellWindows().flatMap(renderers)) {
      if (view.isDestroyed()) continue;
      if (view.webContents.isCrashed()) recoverRenderer(view);
      else view.webContents.send(channels.WINDOW_HOST_RESTARTED);
    }
    return;
  }
  const options: Electron.MessageBoxOptions = {
    type: 'error',
    title: 'Minnow is offline',
    message: 'Minnow couldn’t reconnect automatically.',
    detail: 'Your windows are still open. You can copy unsaved work and press F5 to reconnect later.',
    buttons: ['Try again', 'Keep window open'],
    defaultId: 0,
    cancelId: 1,
  };
  const window = focusedShellWindow();
  const prompt = window?.isVisible() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
  const { response } = await prompt;
  if (quitInProgress) return;
  if (response === 0) retryDesktopBackend();
  else backendRetryAvailable = true;
}

/** Recover a staged restore before any store opens a potentially mixed home. */
async function applyStagedRestoreBeforeBoot(): Promise<void> {
  const { readLiveHost } = await importServerModule<{
    readLiveHost: () => { pid: number; ppid: number | null } | null;
  }>('runtime/host-lock.js');
  // Another Minnow owns this home; swapping folders under it would corrupt its
  // stores. The backend refuses to boot on it too, and says why.
  if (readLiveHost()) return;
  const { applyPendingRestore } = await importServerModule<{
    applyPendingRestore: () => { applied: boolean; kind?: string; error?: string };
  }>('backup/restore-apply.js');
  const result = applyPendingRestore();
  if (result.applied) {
    console.log(`[backup] ${result.kind === 'rollback' ? 'Restore undone' : 'Restore applied'}.`);
  } else if (result.error) {
    console.warn(`[backup] Pending ${result.kind ?? 'restore'} could not be applied: ${result.error}`);
  }
}

async function bootstrap(): Promise<void> {
  if (bootstrapPromise) return bootstrapPromise;
  bootstrapPromise = bootstrapInner();
  try {
    await bootstrapPromise;
  } catch (err) {
    bootstrapPromise = null;
    throw err;
  }
}

/**
 * Runtime init, exactly once. Split from `openShellWindow` because `bootstrap()`
 * memoizes its promise and only clears it on failure — so on macOS, after a real
 * close, `activate` resolved the cached promise and never recreated a window.
 */
async function bootstrapInner(): Promise<void> {
  // The packaged app is its own server: swap in a staged restore before any
  // preference below reads the home. In dev, server.js has already done it.
  if (!isDev) await applyStagedRestoreBeforeBoot();
  if (quitInProgress) return;
  registerIpcHandlers();
  wirePowerWakeNotifications();
  initUpdater({ prepareQuitForUpdate: prepareDesktopQuit, broadcastToShellWindows });

  closeToTrayEnabled = await readCloseToTrayPreference();
  windowCloseAction = await readWindowCloseAction();
  shellZoomPercent = await readShellZoomPercent();
  if (quitInProgress) return;
  if (process.platform === 'darwin') {
    // Traffic lights are native (screen points); keep them centered on the zoomed menubar.
    onShellZoomApplied((contents, factor) => {
      const win = hostForSender(contents);
      if (win && !win.isDestroyed()) win.setWindowButtonPosition(macTrafficLightPosition(factor));
    });
  }
  const tray = ensureTrayManager();
  tray.ensureTray();
  tray.updateStatus({ ...EMPTY_TRAY_STATUS });

  // The desktop listener serves the page before allowing any API traffic.
  shellLoadUrlPromise = resolveLoadUrl();
  shellBaseUrl = await shellLoadUrlPromise;
  if (backendExited || quitInProgress) return;
  configurePreviewSession(session.fromPartition(PREVIEW_SESSION_PARTITION), shellBaseUrl);
  setTrustedShellUrl(shellBaseUrl);
  // The server injects the session token only into page loads that already carry it.
  installShellTokenHeader(session.defaultSession, shellBaseUrl, readServerSessionToken);
  await installWorkspaceKeyNormalizer();
}

let shellLoadUrlPromise: Promise<string> | null = null;
let shellBaseUrl = '';

async function shellLoadUrl(): Promise<string> {
  if (backendExited) throw new Error('Minnow backend is unavailable.');
  if (!shellLoadUrlPromise) {
    shellLoadUrlPromise = resolveLoadUrl();
  }
  return shellLoadUrlPromise;
}

async function restoreDeck(deck: DesktopDeck, slot: WindowSlot, active: string): Promise<void> {
  const { win } = deck;
  const paths = deck.restore ? slot.state.workspacePaths ?? [] : [];
  for (const folder of new Set([active, ...paths])) {
    if (win.isDestroyed() || quitInProgress || (!deck.restore && folder !== active)) break;
    if (findView(folder)) continue;
    const stat = await fs.promises.stat(folder).catch(() => null);
    if (win.isDestroyed() || quitInProgress) break;
    if (!stat?.isDirectory() || !slot.pending.has(normalizeWorkspaceKey(folder))) continue;
    const first = !deck.active;
    let view: WorkspaceOwner;
    try {
      view = await deck.open(folder, folder === active ? slot.state.route : '');
    } catch (error) {
      console.warn('[electron] Could not restore workspace', error);
      continue;
    }
    // Insert in saved order, not claim order. Don't reset a user selection
    // or move made while another folder was opening.
    const order = slot.state.workspacePaths ?? [];
    const next = order.slice(order.indexOf(folder) + 1).map(p => deck.find(p)).find(Boolean);
    deck.move(view, next);
    if (first && !win.isVisible() && !win.isMinimized()) win.show();
    deck.publish(first);
  }
  if (!deck.active && !win.isDestroyed()) {
    retainFailedWindow(win.id);
    win.destroy();
  }
}

/** Create one shell window bound to a workspace (or to the folder gate). */
async function openShellWindow(options: ShellWindowOptions & { replacing?: BrowserWindow } = {}): Promise<BrowserWindow> {
  const replacing = options.replacing;
  const bounds =
    options.bounds ??
    (replacing && !replacing.isDestroyed()
      ? {
          ...replacing.getBounds(),
          isMaximized: replacing.isMaximized(),
        }
      : undefined);

  const baseUrl = await shellLoadUrl();
  const win = await createShellWindow({ ...options, bounds });
  const hash = options.appId ? `#/app/${options.appId}` : (bounds?.route ?? '');
  const deck = decks.get(win.id);
  if (deck && options.workspacePath) {
    deck.restore = bounds?.restoreWorkspaces !== false;
    try {
      if (options.slot) {
        await restoreDeck(deck, options.slot, options.workspacePath);
      } else {
        const first = await deck.open(options.workspacePath, hash);
        if (!win.isVisible() && !win.isMinimized()) win.show();
        deck.select(first);
      }
    } catch (error) {
      if (options.slot) retainFailedWindow(win.id);
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
  } else if (options.appId && options.workspacePath) {
    const folder = options.workspacePath;
    try {
      // A standalone app can outlive every Code view of this workspace.
      await claimWorkspaceOnServer(folder);
      if (win.isDestroyed()) {
        await releaseWorkspaceOnServer(folder);
        throw new Error('App window closed');
      }
      claimedViews.set(win, folder);
      win.once('closed', () => {
        if (claimedViews.delete(win)) void releaseWorkspaceOnServer(folder);
      });
      await win.loadURL(`${baseUrl}${hash}`);
    } catch (error) {
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
  } else {
    await win.loadURL(`${baseUrl}${hash}`);
  }
  if (replacing && !replacing.isDestroyed()) {
    // Drop the old view only once its replacement is live, so the user never
    // sees the app with no window.
    if (!options.workspacePath) replaceLastView(replacing.id, win.id);
    shellWindows.unregister(replacing.id);
    replacing.destroy();
  }
  return win;
}

/**
 * Restore the previous window set, skipping folders that no longer exist or
 * cannot be opened. Falls back to a single gate window.
 */
async function restoreShellWindows(): Promise<void> {
  if (restoringWindows || quitInProgress || backendExited) return;
  restoringWindows = true;
  try {
    await openRestoredWindows();
  } finally {
    restoringWindows = false;
  }
}

/** A window that fails to open closes again, and that is not the user closing the last one. */
let restoringWindows = false;

async function openRestoredWindows(): Promise<void> {
  const slots = await reserveWindowSet(normalizeWorkspaceKey);
  for (const slot of slots) {
    if (quitInProgress) return;
    const entry = slot.state;
    let folder = entry.workspacePath ?? '';
    // A v1 bounds-only file (or a fresh install) can adopt the default.
    // An explicit empty list is a deliberate return to the gate.
    if (!folder && slots.length === 1 && !entry.workspacePaths) {
      folder = readPersistedDefaultWorkspace(minnowHomeDir());
      if (folder) slot.pending.add(normalizeWorkspaceKey(folder));
    }
    try {
      await openShellWindow({ workspacePath: folder, bounds: entry, slot });
    } catch (error) {
      // One folder that will not open must not take the other windows, or the app, down.
      if (!folder) throw error;
      console.warn('[electron] Could not restore workspace window', error);
    }
  }
  if (!quitInProgress && shellWindows.size === 0) {
    // A recovery gate isn't an extra window to restore after a drive returns.
    await openShellWindow({ temporaryGate: slots.length > 0 });
  }
}

function failBootstrap(err: unknown): void {
  if (backendExited || quitInProgress) return;
  if ((err as { code?: string } | null)?.code === 'home_in_use') {
    dialog.showErrorBox('Minnow is already running', (err as Error).message);
    app.exit(1);
    return;
  }
  const formatted = formatUnknownError(err);
  crashLog.logCrash({
    source: 'main',
    kind: 'bootstrap-failed',
    message: formatted.message,
    stack: formatted.stack,
    extra: formatted.extra,
  });
  crashLog.flushCrashLogSync();
  console.error('[electron] bootstrap failed:', err);
  dialog.showErrorBox(
    'Minnow failed to start',
    `${formatted.message}\n\nDetails may be in ~/.minnow/logs/crash.jsonl`,
  );
  app.exit(1);
}

// ── App lifecycle ────────────────────────────────────────────────────────────

// Must run before Electron ready; disableHardwareAcceleration is a no-op after that.
if (!readHardwareAccelerationSync()) app.disableHardwareAcceleration();

// App identity, also before ready so every path below resolves under the final
// name. Windows attributes toasts by AppUserModelID, and the first notification
// makes Electron write a per-user Start Menu shortcut to hang that ID on, named
// after the running exe's version resource. A dev run's exe is the bare Electron
// binary with no app path attached, so that shortcut opens Electron's own
// welcome screen — and while it was branded `Minnow` it landed as a per-user
// `Minnow` entry that shadows the installer's all-users one, quietly taking over
// the Start Menu for an installed build. `scripts/brand-electron-win.mjs` keeps
// the dev binary named `Minnow Dev`; the id is split here to match, so dev toasts
// never bind to the shipped app's shortcut either.
app.setName(devUserData ? 'Minnow Dev' : 'Minnow');
if (devUserData) {
  fs.mkdirSync(devUserData, { recursive: true, mode: 0o700 });
  app.setPath('userData', devUserData);
  app.setPath('sessionData', devUserData);
  if (process.send) {
    if (!process.connected) app.exit(0);
    process.once('disconnect', () => app.quit());
    process.on('message', (message: { type?: string } | null) => {
      if (message?.type === 'minnow-dev-stop') app.quit();
    });
  }
}
if (process.platform === 'win32') {
  app.setAppUserModelId(app.isPackaged ? 'org.grimmedia.minnow' : 'org.grimmedia.minnow.dev');
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  crashReporter.start({ uploadToServer: false, compress: true });
  crashLog.installStdioErrorHandlers();

  process.on('uncaughtException', (err) => {
    crashLog.logCrash({
      source: 'main',
      kind: 'uncaughtException',
      message: err?.message ?? String(err),
      stack: err?.stack,
    });
    crashLog.flushCrashLogSync();
    console.error('[electron] uncaughtException:', err);
  });

  process.on('unhandledRejection', (reason) => {
    const message =
      reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : String(reason);
    const stack = reason instanceof Error ? reason.stack : undefined;
    crashLog.logCrash({
      source: 'main',
      kind: 'unhandledRejection',
      message,
      stack,
    });
    console.error('[electron] unhandledRejection:', reason);
  });

  app.on('child-process-gone', (_event, details) => {
    crashLog.logCrash({
      source: 'child',
      kind: 'child-process-gone',
      reason: details.reason,
      exitCode: details.exitCode,
      message: `Child process gone: ${details.type}`,
      extra: {
        type: details.type,
        name: details.name,
        serviceName: details.serviceName,
      },
    });
    console.error('[electron] child-process-gone:', details);
  });

  // `minnow <path>` focuses that folder's window if it is open, else opens one.
  // This used to drop argv entirely and just focus whatever was in front.
  app.on('second-instance', (_event, argv) => {
    const folder = argv
      .slice(1)
      .find((arg) => typeof arg === 'string' && arg.trim() && !arg.startsWith('-'));
    if (folder) {
      void bootstrap()
        .then(() => openOrFocusWorkspaceWindow(path.resolve(folder.trim())))
        .catch(failBootstrap);
      return;
    }
    focusWindow();
  });

  app.whenReady().then(() => {
    startupTimeline.mark('Electron ready');
    // BrowserWindow's icon does not set the macOS Dock icon, especially in dev.
    if (process.platform === 'darwin') app.dock?.setIcon(appIconPath());
    bootstrap()
      .then(() => restoreShellWindows())
      .catch(failBootstrap);
  });

  app.on('window-all-closed', () => {
    if (process.platform === 'darwin') return;
    if (quitInProgress) {
      app.quit();
      return;
    }
    if (restoringWindows) return;
    if (!shouldQuitOnWindowAllClosed(closeToTrayEnabled)) return;
    app.quit();
  });

  app.on('activate', () => {
    if (shellWindows.size === 0) {
      // Runtime init is memoized; window creation is not, so this really does
      // bring a window back after the last one was closed on macOS.
      bootstrap()
        .then(() => restoreShellWindows())
        .catch(failBootstrap);
    } else {
      focusWindow();
    }
  });

  app.on('before-quit', (event) => {
    if (quitReady) return;
    event.preventDefault();
    void prepareDesktopQuit().then(approved => {
      // app.exit skips the quit event used to run the downloaded installer.
      if (approved) app.quit();
    }).catch(console.error);
  });
}
