/**
 * Renderer typings for window.minnow exposed by electron/preload.ts.
 */

export interface MinnowPreviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MinnowPreviewLoadFailedDetail {
  errorCode: number;
  errorDescription: string;
  url?: string;
}

export interface MinnowPreviewGuestCrashedDetail {
  reason: string;
  exitCode: number;
}

export interface MinnowPreviewLoadSourcePayload {
  kind: 'workspace' | 'url';
  path?: string;
  url?: string;
  cacheBust?: number;
}

export interface MinnowPreviewNavigateAwaitResult {
  ok: boolean;
  url: string;
  title: string;
  errorCode?: number;
  errorDescription?: string;
}

export interface MinnowPreviewGuestInfo {
  url: string;
  title: string;
  loading: boolean;
}

export interface MinnowPreviewBrowserActionResult {
  ok: boolean;
  error?: string;
}

export interface MinnowPreviewBrowserMenuApi {
  hardReload(tabId?: string, instanceId?: string): Promise<MinnowPreviewBrowserActionResult>;
  copyUrl(
    address: string,
    tabId?: string,
    instanceId?: string,
  ): Promise<MinnowPreviewBrowserActionResult>;
  copyScreenshot(tabId?: string, instanceId?: string): Promise<MinnowPreviewBrowserActionResult>;
  getZoom(tabId?: string, instanceId?: string): Promise<number>;
  setZoom(percent: number, tabId?: string, instanceId?: string): Promise<number>;
  clearHistory(): Promise<MinnowPreviewBrowserActionResult>;
  clearCookies(): Promise<MinnowPreviewBrowserActionResult>;
  clearCache(): Promise<MinnowPreviewBrowserActionResult>;
}

export interface MinnowPreviewTabInfo {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  active: boolean;
}

export interface MinnowPreviewTabsApi {
  create(tabId?: string, instanceId?: string): Promise<string>;
  close(id: string, instanceId?: string): Promise<void>;
  activate(id: string, instanceId?: string): Promise<void>;
  list(instanceId?: string): Promise<MinnowPreviewTabInfo[]>;
}

/**
 * Named preview instance lifecycle (MIN-364). Instances are parallel WebContentsView-backed
 * surfaces (workspace right pane, Design surface, future Studio live-component frames), each
 * with its own tab set. See electron/preview-instance-registry.ts for the default instance id
 * ('workspace-preview') and reserved id conventions.
 */
export interface MinnowPreviewInstancesApi {
  create(instanceId?: string): Promise<string>;
  destroy(instanceId: string): Promise<void>;
  list(): Promise<string[]>;
}

/**
 * CDP-adapted pick — structurally identical to `PickedElement` in
 * `src/design/element-picker.ts` (kept as a separate type here since electron.d.ts can't import
 * from src/design without creating a renderer↔main type coupling across build boundaries).
 */
export interface MinnowCdpPickedElement {
  uid: number | null;
  cssSelector: string;
  tagName: string;
  classList: string[];
  outerHTMLPreview: string;
  boundingRect: { x: number; y: number; width: number; height: number };
  devicePixelRatio: number;
  stylesDigest: string;
  shiftKey: boolean;
  accessibleName: string;
  contrastRatio: number | null;
  domPath: string;
  attributes: Record<string, string>;
  computedStyles: Record<string, string>;
}

/** Docked Chromium DevTools for the preview guest (MIN-177). Electron only. */
export interface MinnowPreviewDevToolsApi {
  toggle(tabId?: string, instanceId?: string): Promise<{ open: boolean }>;
  isOpen(tabId?: string, instanceId?: string): Promise<boolean>;
  setDock(dock: 'bottom' | 'side' | 'popout'): Promise<{ dock: 'bottom' | 'side' | 'popout' }>;
  getDock(): Promise<'bottom' | 'side' | 'popout'>;
  onState(
    callback: (open: boolean, tabId?: string, instanceId?: string) => void,
  ): () => void;
}

/** Native (script-free) element picking over CDP for cross-origin preview guests (MIN-370). */
export interface MinnowCdpPickerApi {
  enable(tabId?: string, instanceId?: string): Promise<{ ok: boolean; error?: string }>;
  disable(tabId?: string, instanceId?: string): Promise<void>;
  onPick(
    callback: (picked: MinnowCdpPickedElement, tabId?: string, instanceId?: string) => void,
  ): () => void;
  onError(callback: (message: string, tabId?: string, instanceId?: string) => void): () => void;
}

export type MinnowPreviewContextMenuRole =
  | 'goBack'
  | 'goForward'
  | 'reload'
  | 'openLinkInNewTab'
  | 'copyLink'
  | 'openExternal'
  | 'copyImage'
  | 'copyImageAddress'
  | 'saveImage'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'selectAll'
  | 'replaceMisspelling'
  | 'addToDictionary'
  | 'inspect'
  | 'sendToChat';

export type MinnowPreviewContextMenuItem =
  | { type: 'separator' }
  | {
      type: 'item';
      role: MinnowPreviewContextMenuRole;
      label: string;
      enabled: boolean;
      suggestion?: string;
    };

export interface MinnowPreviewContextMenuParams {
  linkURL?: string;
  srcURL?: string;
  mediaType?: string;
  isEditable?: boolean;
  selectionText?: string;
  misspelledWord?: string;
  dictionarySuggestions?: string[];
  editFlags?: {
    canCut?: boolean;
    canCopy?: boolean;
    canPaste?: boolean;
    canSelectAll?: boolean;
  };
}

export interface MinnowPreviewContextMenuOpenPayload {
  tabId: string;
  instanceId: string;
  x: number;
  y: number;
  params: MinnowPreviewContextMenuParams;
  items: MinnowPreviewContextMenuItem[];
  canGoBack: boolean;
  canGoForward: boolean;
  pageUrl: string;
}

/** Right-click context menu for the Electron preview guest. */
export interface MinnowPreviewContextMenuApi {
  /** Legacy DOM menu path — main process uses native Menu.popup instead. */
  onOpen(callback: (payload: MinnowPreviewContextMenuOpenPayload) => void): () => void;
  /** Renderer-owned actions after the user picks Send to chat / Open in new tab. */
  onSelect(
    callback: (
      payload: MinnowPreviewContextMenuOpenPayload & {
        role: MinnowPreviewContextMenuRole;
        suggestion?: string;
      },
    ) => void,
  ): () => void;
  inspect(
    tabId: string,
    x: number,
    y: number,
    instanceId?: string,
  ): Promise<{ ok: boolean; error?: string }>;
  resolveElement(
    tabId: string,
    x: number,
    y: number,
    instanceId?: string,
  ): Promise<{
    ok: boolean;
    picked?: MinnowCdpPickedElement;
    pageUrl?: string;
    error?: string;
  }>;
  action(
    tabId: string,
    role: MinnowPreviewContextMenuRole,
    payload?: {
      x?: number;
      y?: number;
      linkURL?: string;
      srcURL?: string;
      suggestion?: string;
      misspelledWord?: string;
    },
    instanceId?: string,
  ): Promise<{ ok: boolean; error?: string }>;
}

export interface MinnowPreviewApi {
  setScrollbarAccent?(color: string): Promise<void>;
  show(bounds?: MinnowPreviewBounds, tabId?: string, instanceId?: string): Promise<void>;
  hide(tabId?: string, instanceId?: string): Promise<void>;
  clear(tabId?: string, instanceId?: string): Promise<void>;
  loadURL(url: string, tabId?: string, instanceId?: string): Promise<void>;
  loadSource(
    payload: MinnowPreviewLoadSourcePayload,
    tabId?: string,
    instanceId?: string,
  ): Promise<void>;
  reload(tabId?: string, instanceId?: string): Promise<void>;
  /** Optional: packaged shells older than the browser-menu bridge lack these actions. */
  browserMenu?: MinnowPreviewBrowserMenuApi;
  stop(tabId?: string, instanceId?: string): Promise<void>;
  goBack(tabId?: string, instanceId?: string): Promise<void>;
  goForward(tabId?: string, instanceId?: string): Promise<void>;
  setBounds(bounds: MinnowPreviewBounds, tabId?: string, instanceId?: string): Promise<void>;
  execJs(code: string, tabId?: string, instanceId?: string): Promise<unknown>;
  /** immediate captures the painted frame without waiting for page load. */
  capturePage(tabId?: string, instanceId?: string, immediate?: boolean): Promise<string>;
  /**
   * JPEG of the painted frame for the occlusion placeholder; '' while the guest is hidden.
   * Optional: packaged shells older than the frame cache lack it.
   */
  capturePlaceholder?(tabId?: string, instanceId?: string): Promise<string>;
  getInfo(tabId?: string, instanceId?: string): Promise<MinnowPreviewGuestInfo>;
  navigateAndWait(
    url: string,
    tabId?: string,
    instanceId?: string,
  ): Promise<MinnowPreviewNavigateAwaitResult>;
  tabs: MinnowPreviewTabsApi;
  instances: MinnowPreviewInstancesApi;
  /** Optional: packaged shells older than MIN-177 lack the devtools bridge. */
  devtools?: MinnowPreviewDevToolsApi;
  cdpPicker: MinnowCdpPickerApi;
  /** Optional: packaged shells older than the context-menu bridge lack this. */
  contextMenu?: MinnowPreviewContextMenuApi;
  onNavigation(callback: (url: string, tabId?: string, instanceId?: string) => void): () => void;
  onLoading(callback: (loading: boolean, tabId?: string, instanceId?: string) => void): () => void;
  onPageTitle(callback: (title: string, tabId?: string, instanceId?: string) => void): () => void;
  onLoadFailed(
    callback: (detail: MinnowPreviewLoadFailedDetail, tabId?: string, instanceId?: string) => void,
  ): () => void;
  onGuestCrashed?(
    callback: (
      detail: MinnowPreviewGuestCrashedDetail,
      tabId?: string,
      instanceId?: string,
    ) => void,
  ): () => void;
}

export interface MinnowAppApi {
  platform: NodeJS.Platform;
  /** OS version string, e.g. "26.1.0" on macOS. Absent on a preload from an older build. */
  osVersion?: string;
  /** Live page zoom factor. Absent on a preload from an older build. */
  getZoomFactor?(): number;
  isElectron: true;
  openExternal(url: string): Promise<void>;
  /** Optional: absent on a preload from an older build until the shell restarts. */
  getHardwareAcceleration?(): Promise<boolean>;
  /** Persisted immediately; takes effect on the next launch. */
  setHardwareAcceleration?(enabled: boolean): Promise<boolean>;
  /** Clean teardown, then relaunch the shell. */
  restart?(): Promise<void>;
}

/** OS file manager integration (Explorer / Finder). */
export interface MinnowShellApi {
  /** Native desktop delivery; absent until an older shell is restarted. */
  showNotification?(
    input: { title: string; body: string; tag?: string; icon?: string },
    onClick?: () => void,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  revealInExplorer(
    absolutePath: string,
    kind: 'file' | 'dir',
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * Start a native OS drag of workspace paths (relative to `root`). Returns false
   * when a path is missing, so the caller keeps its in-app HTML5 drag.
   * Optional: absent on a preload from an older build.
   */
  startFileDrag?(root: string, paths: string[]): boolean;
  /** Where a dropped file or folder is on disk; empty when it has no path. Absent on an older build's preload. */
  pathForFile?(file: File): string;
  /** Fires when Windows/Linux finish a native file drag (macOS never sends it). */
  onFileDragEnded?(callback: () => void): () => void;
}

export interface MinnowWindowApi {
  waitForHost?(): Promise<string | undefined>;
  onHostRestarted?(callback: () => void): () => void;
  reportCodeIssueLink?: (requestId: string, chatId: string) => Promise<void>;
  onCodeIssueLink?: (callback: (issueId: string, chatId: string) => void) => () => void;
  sendCodeCommand?: (command: import('../electron/code-window-command').CodeWindowCommand) => Promise<{ ok: boolean; error?: string }>;
  onCodeCommand?: (callback: (command: import('../electron/code-window-command').CodeWindowCommand) => void) => () => void;
  minimize(): Promise<void>;
  maximize(): Promise<void>;
  close(): Promise<void>;
  isMaximized(): Promise<boolean>;
  isFullScreen?(): Promise<boolean>;
  /** Restore shell and renderer focus after a blocking native dialog. */
  restoreFocus?(): Promise<void>;
  onMaximizedChanged(callback: (maximized: boolean) => void): () => void;
  onFullScreenChanged?(callback: (fullScreen: boolean) => void): () => void;
  /** Optional: absent on a preload from an older build until the shell restarts. */
  onVisibilityChanged?(callback: (visible: boolean) => void): () => void;
  /** Open a fresh window at the folder gate. */
  newWindow?: () => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Open a folder in a window, or focus the window already on it. */
  openWorkspace?: (
    workspacePath: string,
  ) => Promise<{ ok: true; focused: boolean } | { ok: false; error: string }>;
  beginProjectDrag?: (paths: string[], root?: string) => void;
  finishProjectDrag?: (destination: string, chatId?: string) => Promise<import('../electron/project-file-gesture').ProjectFileResult>;
  onProjectFiles?: (fn: (delivery: import('../electron/project-file-gesture').ProjectFileDelivery) => void) => () => void;
  workspaceDeck?: (action: import('../electron/workspace-deck').WorkspaceAction) =>
    Promise<import('../electron/workspace-deck').WorkspaceSnapshot>;
  onWorkspaceDeck?: (fn: (state: import('../electron/workspace-deck').WorkspaceSnapshot) => void) => () => void;
  onWorkspaceNavigate?: (fn: (action: import('../electron/workspace-deck').WorkspaceAction) => void) => () => void;
  /** Folders currently open in some window. */
  listWorkspaces?: () => Promise<string[]>;
  /** The same list with window ids and whether each window is on screen. */
  listWorkspaceWindows?: () => Promise<MinnowWorkspaceWindow[]>;
  /** Close the window on a folder for real — never hide it to the tray. */
  closeWorkspace?: (
    workspacePath: string,
  ) => Promise<{ ok: true; closed: boolean } | { ok: false; error: string }>;
  /** Fires whenever a workspace window opens, closes, or is backgrounded. */
  onWorkspacesChanged?: (
    callback: (windows: MinnowWorkspaceWindow[]) => void,
  ) => () => void;
  /** Point this window at a different folder. */
  switchWorkspace?: (
    workspacePath: string,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Open or focus a dedicated window for one released app (not Code). */
  openAppWindow?: (
    appId: string,
  ) => Promise<{ ok: true; focused: boolean } | { ok: false; error: string }>;
  /** Whether that app already has a dedicated window. */
  hasAppWindow?: (appId: string) => Promise<{ open: boolean }>;
}

/** One open shell window, as the workspace pickers see it. */
export interface MinnowWorkspaceWindow {
  windowId: number;
  /** Absolute folder, or `''` for a window still at the folder gate. */
  workspacePath: string;
  /** False while the window is hidden in the system tray. */
  visible: boolean;
}

export interface MinnowLastCrashMarker {
  kind: string;
  reason?: string;
  exitCode?: number;
  message?: string;
  ts: string;
}

export interface MinnowDiagnosticsApi {
  getStartupTimings?(): Promise<{ label: string; elapsedMs: number }[]>;
  reportError(payload: { kind: string; message: string; stack?: string }): void;
  getLastCrash(): Promise<MinnowLastCrashMarker | null>;
  getOomPause(): Promise<MinnowLastCrashMarker | null>;
  clearOomPause(): Promise<void>;
}

export type MinnowUpdaterChannel = 'stable' | 'beta';

export type MinnowUpdaterState =
  | 'unsupported'
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'ready'
  | 'error';

/**
 * Renderer copy of electron/updater-core.ts UpdaterStatus (same cross-boundary type
 * convention as MinnowCdpPickedElement above).
 */
export interface MinnowUpdaterStatus {
  state: MinnowUpdaterState;
  supported: boolean;
  unsupportedReason: 'dev' | 'macos-signing' | null;
  installedVersion: string;
  channel: MinnowUpdaterChannel;
  pendingVersion: string | null;
  releaseNotes: string | null;
  progressPercent: number | null;
  lastCheckedAt: number | null;
  nextCheckAt: number | null;
  errorMessage: string | null;
}

/** Auto-update controls (MIN-384). Only present on shells built with the updater bridge. */
export interface MinnowUpdaterApi {
  getStatus(): Promise<MinnowUpdaterStatus | null>;
  checkNow(): Promise<MinnowUpdaterStatus | null>;
  restart(): Promise<boolean>;
  setChannel(channel: MinnowUpdaterChannel): Promise<MinnowUpdaterStatus | null>;
  onStatusChanged(callback: (status: MinnowUpdaterStatus) => void): () => void;
}

export interface MinnowTrayStatusSnapshot {
  agentCount: number;
  localModelCount: number;
  localModelNames: string[];
}

export type MinnowTrayCommand =
  | { type: 'new_chat' }
  | { type: 'open_settings' }
  | { type: 'unload_local_models' };

/** Preference for closing one of several open windows. */
export type MinnowWindowCloseAction = 'ask' | 'close' | 'background';

/** Copy for the in-app close-workspace dialog (mirrors electron/window-close-prompt.ts). */
export interface MinnowWindowClosePrompt {
  requestId: string;
  title: string;
  heading: string;
  folder: string;
  detail: string;
  checkboxLabel: string;
}

export interface MinnowWindowClosePromptReply {
  action: 'close' | 'background' | 'cancel';
  remember: boolean;
}

export interface MinnowLoginItemSnapshot {
  openAtLogin: boolean;
  supported: boolean;
}

/** System tray integration (close-to-tray, status, native commands). */
export interface MinnowTrayApi {
  publishStatus(snapshot: MinnowTrayStatusSnapshot): void;
  notifyReady(): void;
  getCloseToTray(): Promise<boolean>;
  setCloseToTray(enabled: boolean): Promise<boolean>;
  /** What closing one of several windows does. Absent on an older preload. */
  getWindowCloseAction?(): Promise<MinnowWindowCloseAction>;
  setWindowCloseAction?(
    action: MinnowWindowCloseAction,
  ): Promise<MinnowWindowCloseAction>;
  getLoginItem(): Promise<MinnowLoginItemSnapshot>;
  setLoginItem(enabled: boolean): Promise<MinnowLoginItemSnapshot>;
  onCommand(callback: (command: MinnowTrayCommand) => void): () => void;
  onCloseToTrayChanged(callback: (enabled: boolean) => void): () => void;
  /** In-app close-workspace dialog. Absent on an older preload. */
  onWindowClosePrompt?(
    callback: (payload: MinnowWindowClosePrompt) => void,
  ): () => void;
  replyWindowClosePrompt?(
    requestId: string,
    result: MinnowWindowClosePromptReply,
  ): void;
  getZoomPercent(): Promise<number>;
  setZoomPercent(percent: number): Promise<number>;
  onZoomPercentChanged(callback: (percent: number) => void): () => void;
}

/** Desktop idle sleep protection and system resume hooks. */
export interface MinnowPowerApi {
  setChatActive(active: boolean): void;
  onScreenUnlocked(callback: () => void): () => void;
}

/** Orchestrate board lifecycle hooks from the main process. */
export interface MinnowBoardApi {
  onPauseForShutdown(callback: () => void): () => void;
}

/** Which workspace (and view) this renderer is bound to. */
export interface MinnowViewContext {
  /** Absolute workspace folder, or `''` when the window booted with no folder. */
  workspacePath: string;
  /** Stable id for this view, for main-process window/tab lookup. */
  viewId: string;
  /** True when the SPA runs inside a tab view under host chrome. */
  hosted: boolean;
  /** Bound app when this renderer is an app-only window. */
  appId?: string;
}

// ── Fluid (screen recordings for the composer) ───────────────────────────────

/** What a recording points at. Desktop ids are not stable across restarts. */
export type MinnowFluidSourceRef =
  | { kind: 'preview'; instanceId: string; tabId: string }
  | { kind: 'window'; id: string; name: string }
  | { kind: 'screen'; id: string; displayId: string }
  | { kind: 'region'; screenId: string; displayId: string; rect: { x: number; y: number; width: number; height: number } };

export interface MinnowFluidSource {
  ref: MinnowFluidSourceRef;
  /** "Preview", the window's title, "Display 1". */
  label: string;
  /** Page URL without its query string, or the owning app's name. */
  detail?: string;
  thumbnailDataUrl?: string;
  iconDataUrl?: string;
}

export interface MinnowFluidSourceList {
  minnow: MinnowFluidSource[];
  windows: MinnowFluidSource[];
  screens: MinnowFluidSource[];
  /** macOS screen recording permission; `granted` elsewhere. */
  screenPermission: 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';
}

export type MinnowFluidArmResult =
  | {
    ok: true;
    /** Source size in pixels (DIP × scale factor for screens and regions). */
    width: number;
    height: number;
    /** For a region: the crop in captured-frame pixels the renderer applies. */
    crop?: { x: number; y: number; width: number; height: number };
  }
  | { ok: false; reason: 'missing' | 'denied' | 'unsupported'; message: string };

/** Context events, times in epoch milliseconds (`Date.now()` in main). */
export type MinnowFluidContextEvent =
  | { at: number; kind: 'click'; x: number; y: number; button: 'left' | 'right' | 'middle'; target?: { role?: string; name?: string; text?: string; selector?: string; tag?: string } }
  | { at: number; kind: 'console'; level: 'error' | 'warning'; text: string; source?: string }
  | { at: number; kind: 'exception'; text: string; source?: string }
  | { at: number; kind: 'network'; method: string; url: string; status: number; error?: string }
  | { at: number; kind: 'navigate'; url: string; title?: string }
  /** Pointer position, 0–1 in source coordinates. Sampled, batched. */
  | { at: number; kind: 'pointer'; x: number; y: number };

export interface MinnowFluidSessionOptions {
  /** Record clicks, console, network and navigation (preview sources). */
  events: boolean;
  /** Track the pointer (preview, screen and region sources). */
  pointer: boolean;
  /** Show the floating pill (window, screen and region sources). */
  pill: boolean;
  /** Accelerator registered globally while recording; it only stops. */
  stopAccelerator?: string;
  /** Pill colours read from the app's `--mn-*` tokens. */
  theme?: { bg: string; fg: string; muted: string; accent: string; danger: string; border: string; font: string; mono: string };
}

export type MinnowFluidCommand = 'stop' | 'stop-send' | 'pause' | 'resume' | 'discard';

export interface MinnowFluidApi {
  listSources: (options?: { thumbnails?: boolean }) => Promise<MinnowFluidSourceList>;
  /** Live thumbnail of one source (popover tiles, strip). */
  thumbnail: (ref: MinnowFluidSourceRef, size?: { width: number; height: number }) => Promise<string | null>;
  /** Drag a box on a display; null when cancelled. */
  pickRegion: () => Promise<Extract<MinnowFluidSourceRef, { kind: 'region' }> | null>;
  /**
   * One-shot grant for this window's next getDisplayMedia call (expires in 5 s).
   * Without it the shell denies every display-media request.
   */
  arm: (ref: MinnowFluidSourceRef, options?: { systemAudio?: boolean }) => Promise<MinnowFluidArmResult>;
  startSession: (sessionId: string, ref: MinnowFluidSourceRef, options: MinnowFluidSessionOptions) => Promise<void>;
  /** Feeds the pill and outline: elapsed time, paused, mic level 0–1. */
  updateSession: (sessionId: string, state: { elapsedMs: number; paused: boolean; level?: number }) => void;
  stopSession: (sessionId: string) => Promise<void>;
  onEvents: (callback: (sessionId: string, events: MinnowFluidContextEvent[]) => void) => () => void;
  /** Pill buttons and the global stop shortcut. */
  onCommand: (callback: (sessionId: string, command: MinnowFluidCommand) => void) => () => void;
  /** Open System Settings at Screen Recording (macOS). */
  openScreenPermissionSettings: () => Promise<void>;
}

export interface MinnowElectronBridge {
  /** Optional: shells built before multi-workspace do not set it. */
  viewContext?: MinnowViewContext;
  /** Optional: shells built before Fluid lack screen recording. */
  fluid?: MinnowFluidApi;
  preview: MinnowPreviewApi;
  /** Optional: shells built before MIN-543 lack host reveal. */
  shell?: MinnowShellApi;
  app: MinnowAppApi;
  window?: MinnowWindowApi;
  /** Optional: shells built before connected computers open them in a browser tab instead. */
  computers?: {
    open: (request: { id: string; name: string; url: string; hash?: string }) => Promise<{ ok: true } | { ok: false; error: string }>;
    close: (id: string) => Promise<void>;
  };
  diagnostics?: MinnowDiagnosticsApi;
  updater?: MinnowUpdaterApi;
  tray?: MinnowTrayApi;
  power?: MinnowPowerApi;
  board?: MinnowBoardApi;
}

declare global {
  interface Window {
    minnow?: MinnowElectronBridge;
  }

  /** Electron frameless shell uses -webkit-app-region for draggable title bars. */
  interface CSSStyleDeclaration {
    webkitAppRegion: 'drag' | 'no-drag' | string;
  }
}

export {};
