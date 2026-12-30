import './styles/theme-transitions.css';
import './styles/global.css';
import './styles/icons.css';
import './styles/motion.css';
import './styles/topbar.css';
import './styles/model-select.css';
import './styles/shell-keyboard-help.css';
import './styles/command-palette.css';
import './styles/context-menu.css';
import './styles/issue-capture.css';
import './styles/sidebar.css';
import './styles/code-chrome.css';
import './styles/chat-search.css';
import './styles/messages.css';
import './styles/context-notice.css';
import './styles/compaction-divider.css';
import './styles/message-actions.css';
import './styles/voice.css';
import './styles/branch-picker.css';
import './styles/thoughts.css';
import './styles/code-change-strip.css';
import './styles/tool-call-detail.css';
import './styles/input.css';
import './styles/code-ref-link.css';
import './styles/chat-link-chips.css';
import './styles/context-usage.css';
import './styles/settings.css';
import './styles/stats.css';
import './styles/agent-activity-panel.css';
import './styles/responsive.css';
import './styles/mode-selector.css';
import './styles/mode-icons.css';
import './styles/composer-controls.css';
import './styles/composer-expand.css';
import './styles/composer-followup-suggestion.css';
import './styles/composer-message-queue.css';
import './styles/editor-quick-edit.css';
import './styles/editor-intent-mode.css';
import './styles/preview-panel.css';
import './styles/design-mode.css';
import './styles/skill-picker.css';
import './styles/skill-chip.css';
import './styles/composer-overflow.css';
import './styles/workspace-menu.css';
import './styles/workspace-folder-picker.css';
import './styles/git-help-lightbox.css';
import './styles/tool-approval.css';
import './styles/permissions.css';
import './styles/question-cards.css';
import './styles/transcript-view.css';
import './styles/sub-agent-drawer.css';
import './styles/lead.css';
import './styles/agent-model-mark.css';
import './styles/composer-pinned-skill.css';
import './styles/composer-model-trigger.css';
import './styles/toast.css';
import './styles/git-activity-overlay.css';
import './styles/minnowos-shell.css';
import './styles/minnowos-responsive.css';
import './styles/chat-app.css';
import './styles/app-dialog.css';
import './styles/mobile.css';
import './styles/dropdowns.css';

import 'highlight.js/styles/github.min.css';

import { installFetchAuth } from './api/install-fetch-auth';
import {
  logBootPhaseTableIfDebug,
  markBootPhase,
  measureBootPhase,
} from './boot/boot-metrics';
import { initTheme } from './ui/theme';
import { initRenderIdleTracking, isRenderIdle, subscribeRenderIdle } from './boot/render-idle';
import { installNativeSelectPreviewGuard } from './ui/native-select-preview-guard';
import { installThemedSelects } from './ui/themed-selects';
import { initMobileLayout } from './ui/mobile-layout';
import { initAttachments } from './attachments/store';
import { initShellHandlers } from './ui/shell-handlers';
import { installInputBindings } from './ui/input-bindings';
import { installFocusInputTracking } from './ui/focus-input';
import { installRegionCycling } from './ui/region-cycle';
import { installScopedSelectAllHandler } from './ui/scoped-select-all';
import { initComposerDrop } from './ui/composer-drop';
import { initComposerPaste } from './ui/composer-paste';
import { initContextUsageRing, refreshContextUsageRing } from './ui/context-usage-ring';
import { closeContextUsageBreakdown } from './ui/context-usage-breakdown';
import {
  fetchModels,
  toggleSelectedModelLoad,
  updateModelLoadUnloadButtons,
} from './api/models';
import { initWorkAgentSystem } from './agents/init-work-agents';
import { initPromptSystem } from './chat/prompts/init-prompts';
import { detectConfigServer, isServerStorageMode, refreshConfigStorageBanner } from './config/storage-mode';
import { runMigrationIfNeeded } from './config/migrate';
import { detectLocalServer } from './tools/client';
import { startSchedulerNotificationPoll } from './scheduler/notifications-poll';
import { initNotificationProducers } from './notifications/producers';
import { initNotificationCards } from './notifications/cards';
import { refreshSkillCatalog } from './skills/client';
import { loadSkillConfigFromStorage } from './skills/config';
import { initAllComposerSlashPickers } from './ui/skill-picker';
import { loadToolConfigFromStorage } from './tools/config';
import { loadToolSecurityMeta } from './config/tool-security-meta';
import { loadBrowserMeta } from './config/browser-meta';
import { loadChatMeta } from './config/chat-meta';
import { loadLibraryInferencePrefs } from './config/library-inference-meta';
import { loadLibraryLaunchPrefs } from './config/library-launch-meta';
import { applySamplerMetaToDrawer, loadSamplerMeta } from './config/sampler-meta';
import { loadAutopilotMeta } from './config/autopilot-meta';
import {
  getActiveChat,
  loadSessionsFromStorage,
  registerSessionPersistenceShutdownHandler,
  sessionState,
} from './state/sessions';
import { initChatScroll } from './ui/chat-scroll';
import { observeComposerNotices } from './ui/composer-notices';
import { startSessionLiveSync } from './state/session-live-sync';
import { syncComposerFromStreamingState } from './ui/composer-send';
import { isPairedDevice } from './api/session-token';
import { initMinnowBrowserLinkRouting } from './ui/minnow-browser-links';
import { initMarkdownLinkRouting } from './markdown/links';
import { renderChatFromHistory, renderStatsForChat } from './ui/messages';
import { refreshHubLiveData } from './ui/hub';
import { notifyAskQuestionDisplayContextChanged } from './chat/ask-question-display';
import { subscribeInstances } from './os/instances';
import { initComposerInput } from './ui/input';
import {
  applySidebarVisuals,
  closeMobileSidebar,
  isMobileLayout,
} from './ui/layout';
import { initAppSidebarResizers } from './ui/sidebar-resize';
import {
} from './ui/settings';
import { loadToolConfigIntoDrawer, syncWebSearchProviderFromSearchConfig, registerWebSearchSettingsHandlers } from './tools/config';
import {
  initModelSelectPicker,
  syncModelSelectPicker,
} from './ui/model-select-picker';
import {
  initComposerModelTriggers,
  syncComposerModelTriggers,
} from './ui/composer-model-trigger';
import {
  renderSidebar,
  scheduleRenderSidebar,
  subscribeSidebarRender,
  syncModelSelectForActiveChat,
} from './ui/sidebar';
import { bootstrapActiveChatOpenedTimestamp } from './ui/chat-item-dot';
import { initStatsStrip, updateStatsExpandPreview } from './ui/stats';
import { syncComposerPinnedSkillFromActiveChat } from './ui/composer-pinned-skill';
import { syncChatLinkChipsFromActiveChat } from './ui/chat-link-chips';
import { syncGoalActiveHint } from './ui/goal-active-hint';
import { syncLoopActiveHint } from './ui/loop-active-hint';
import { syncFollowupActiveHint } from './ui/followup-active-hint';
import { syncTodoPanel } from './ui/todo-panel';
import { initModeSelector, syncModeSelectorFromActiveChat } from './ui/mode-selector';
import { initComposerPermissionPill } from './ui/permission-level';
import { registerSlashMenuCommands } from './ui/slash-menu-commands';
import { initComposerCompact } from './ui/composer-compact';
import { initThinkingControl } from './ui/composer-thinking';
import { initCodeMapInjectionControl } from './ui/composer-code-map';
import { initContextDocumentsInjectionControl } from './ui/composer-context-documents';
import {
  initComposerReasoningEffort,
  syncComposerReasoningEffortFromActiveChat,
} from './ui/composer-reasoning-effort';
import { loadThinkingMeta } from './config/thinking-meta';
import { initWorkAgentDevUi, syncWorkAgentDevFromActiveChat } from './ui/work-agent-dev';
import { initSubAgentUi } from './ui/sub-agent-cards';
import { initGoalEvalUi } from './ui/goal-eval-status';
import { initLoopStatusUi } from './ui/loop-active-hint';
import { initAgentActivityPanel } from './ui/agent-activity-panel';
import { initComposerVoice } from './ui/composer-voice';
import { initComposerExpand } from './ui/composer-expand';
import { initVoiceStatus } from './ui/voice-controls';
import { dismissOpenLayers } from './ui/status';
import { clearMobileFileSidebarOverlay, closeMobileFileSidebar } from './ui/file-layout';
import { initWorkspaceButton, refreshWorkspaceUi } from './ui/workspace-button';
import {
  initWelcomePage,
  markWelcomePendingIfNeeded,
  onWelcomeServerAvailabilityChanged,
  openWelcome,
  shouldShowWelcomeOnBoot,
} from './ui/welcome-page';
import { getWorkspacePath } from './state/workspace.ts';
import { bindWorkspacePathForToolCache } from './tools/result-cache.ts';
import { isPageReload } from './boot/page-navigation';
import { holdAppReveal, markChromeReady, scheduleMarkAppReady } from './boot/app-ready';
import { showStartupProgress } from './boot/startup-progress';
import { holdNoticesForSetup } from './onboarding/notice-hold';
import { installRendererDiagnostics } from './boot/diagnostics';
import { installLongTaskObserver } from './boot/long-task-observer';
import { initNotificationAudioUnlock } from './notifications/sound';
import { initOsPageBridge, isOsShellEnabled } from './os/page-bridge';
import { initOsShell } from './os/shell';
import { hasViewWorkspace } from './state/view-workspace';
import { applyAppWindowBoot, isAppWindowRenderer } from './os/app-window';
import { initElectronTrayBridge } from './electron-tray-bridge';
import { installAppDialogs } from './ui/app-dialog';
import { createPaintThrottle } from './ui/paint-throttle';
import { initializeCompanionAccess } from './companion/bootstrap';
import { finishComputerLaunch, hasComputerLaunch } from './companion/computer-launch';
import { applyMobileShellRootClass, isMobileShell } from './mobile/mode';
import { registerShellServiceWorker } from './boot/service-worker';

// ── Init app ─────────────────────────────────────────────────────────────────

let bootPrerequisitesLoaded = false;

/**
 * Taken before the shell can raise background notices (the update pill polls
 * two seconds after it mounts); initApp lets go once onboarding is settled.
 */
let bootSetupNoticeHold: (() => void) | null = null;

function takeBootSetupNoticeHold(): () => void {
  const release = bootSetupNoticeHold ?? holdNoticesForSetup();
  bootSetupNoticeHold = null;
  return release;
}

/** Boot app: sessions, settings, sidebar, models, first paint. */
export async function initApp(): Promise<void> {
  // Issues windows also host the shared chat composer; other app windows only share data/config.
  const hasChatSurface = !isAppWindowRenderer();
  const hasComposerSurface = hasChatSurface || window.minnow?.viewContext?.appId === 'issues';
  const releaseFirstRunReveal = hasChatSurface ? holdAppReveal() : () => {};
  // Background notices wait until boot knows whether first-run setup shows.
  const releaseSetupNotices = hasChatSurface ? takeBootSetupNoticeHold() : () => {};
  let workspaceGatePending: Promise<void> | null = null;
  let workspaceGateModule: typeof import('./os/workspace-gate') | null = null;
  if (isOsShellEnabled()) {
    workspaceGateModule = await import('./os/workspace-gate');
    const gateHandle = await workspaceGateModule.beginWorkspaceGateForBoot();
    workspaceGatePending = gateHandle?.whenChosen ?? null;
  }

  markBootPhase('ui-init');
  installAppDialogs();
  subscribeInstances(() => {
    notifyAskQuestionDisplayContextChanged();
  });
  // startApp normally primes these before routing. Keep initApp independently
  // callable without paying for the same probes and session read twice on boot.
  if (!bootPrerequisitesLoaded) {
    await Promise.all([
      detectConfigServer(),
      loadSessionsFromStorage(),
      detectLocalServer({ refreshTools: false }),
    ]);
    bootPrerequisitesLoaded = true;
  }
  refreshConfigStorageBanner();
  const migrated = await runMigrationIfNeeded();

  markBootPhase('config');
  const configReady = Promise.all([
    loadSkillConfigFromStorage(),
    loadToolSecurityMeta().catch(() => undefined),
    loadBrowserMeta().catch(() => undefined),
    loadChatMeta().catch(() => undefined),
    loadSamplerMeta().then(applySamplerMetaToDrawer).catch(() => undefined),
    loadLibraryInferencePrefs().catch(() => undefined),
    loadLibraryLaunchPrefs().catch(() => undefined),
    loadAutopilotMeta().catch(() => undefined),
    loadThinkingMeta().catch(() => undefined),
  ]).then(() => {
    try {
      performance.mark('minnow:boot:config-done');
      performance.measure('minnow:phase:config-cluster', 'minnow:boot:config', 'minnow:boot:config-done');
    } catch {}
  });
  const issuesReady = (async () => {
    const { loadIssuesTaxonomyFromStorage } = await import('./state/issues-taxonomy-store.ts');
    await loadIssuesTaxonomyFromStorage();
    const issuesStore = await import('./state/issues-store.ts');
    await issuesStore.loadIssuesFromStorage();
    if (hasChatSurface && !isPairedDevice() && issuesStore.listIssues().some(issue => issue.agent?.home)) {
      void import('./home/flow-actions').then(({ initHomeFlow }) => initHomeFlow());
    }
    const { startGithubAutoSyncLoop } = await import('./state/issues-github-auto.ts');
    startGithubAutoSyncLoop();
    return issuesStore;
  })();
  const prReviewsReady = (async () => {
    const { loadPrReviewsFromStorage } = await import('./state/pr-review-store.ts');
    await loadPrReviewsFromStorage();
  })();

  await Promise.all([
    configReady,
    loadToolConfigFromStorage(),
    initPromptSystem(),
    initWorkAgentSystem(),
    migrated ? loadSessionsFromStorage({ force: true }) : Promise.resolve(),
    issuesReady,
    prReviewsReady,
  ]);
  registerSessionPersistenceShutdownHandler();
  const { migrateLegacyBugBoardsFromChats } = await issuesReady;
  if (sessionState) {
    const chatsChanged = await migrateLegacyBugBoardsFromChats(sessionState.chats);
    if (chatsChanged) {
      const { scheduleSaveSessions } = await import('./state/sessions.ts');
      scheduleSaveSessions();
    }
  }

  if (hasComposerSurface) {
    initSubAgentUi();
    initGoalEvalUi();
    initLoopStatusUi();
    initAgentActivityPanel();

    initComposerVoice();
    initComposerExpand();
    const { initCodeChangeStripActions } = await import('./ui/code-change-strip-actions');
    initCodeChangeStripActions();
    void initVoiceStatus();
    initAttachments();
    initContextUsageRing();
    initModeSelector();
    initComposerPermissionPill();
    registerSlashMenuCommands();
    initThinkingControl();
    initCodeMapInjectionControl();
    initContextDocumentsInjectionControl();
    initComposerReasoningEffort();
    const { initComposerRunTarget } = await import('./ui/composer-run-target');
    initComposerRunTarget();
    const { initRunOn } = await import('./ui/computers/run-on');
    initRunOn(subscribeSidebarRender);
    initWorkAgentDevUi();
    // Model chip lives in the trail; mount before compact parks Tools out of that row.
    initComposerModelTriggers();
    initComposerCompact();
  }
  startSchedulerNotificationPoll();
  initNotificationProducers();
  initNotificationCards();
  if (hasChatSurface) {
    onWelcomeServerAvailabilityChanged();
  }
  const { notifyCodeWorkspaceServerAvailability, ensureCodeWorkspaceModules } = await import(
    './boot/code-workspace-modules'
  );
  await notifyCodeWorkspaceServerAvailability();
  bindWorkspacePathForToolCache(getWorkspacePath);
  if (hasChatSurface) {
    initWorkspaceButton();
    await refreshWorkspaceUi();
    markWelcomePendingIfNeeded();
    initWelcomePage();
    if (shouldShowWelcomeOnBoot() && !isMobileShell()) {
      openWelcome();
    } else {
      document.documentElement.classList.remove('welcome-pending');
    }
  }
  // A streaming chat sends a frame every 40 ms. The sidebar and hub only show its
  // state and re-sync every row, so they follow at most five times a second: the
  // first change paints at once, later ones land together at the end of the interval.
  // Chat switches and sends repaint the sidebar themselves.
  const CHROME_INTERVAL_MS = 200;
  const paintChrome = createPaintThrottle(CHROME_INTERVAL_MS, () => {
    if (isRenderIdle()) return;
    scheduleRenderSidebar();
    requestAnimationFrame(() => { if (!isRenderIdle()) refreshHubLiveData(); });
  });
  const scheduleChrome = () => { if (!isRenderIdle()) paintChrome(); };
  subscribeRenderIdle(idle => { if (!idle) scheduleChrome(); });
  const renderSharedSessionChanges = (activeChanged: boolean) => {
    scheduleChrome();
    if (isRenderIdle()) return;
    if (activeChanged && hasComposerSurface) {
      renderChatFromHistory(getActiveChat());
      renderStatsForChat(getActiveChat());
      syncModelSelectForActiveChat();
      syncModeSelectorFromActiveChat();
      syncComposerReasoningEffortFromActiveChat();
      syncComposerPinnedSkillFromActiveChat();
      syncChatLinkChipsFromActiveChat();
      syncGoalActiveHint();
      syncLoopActiveHint();
      syncFollowupActiveHint();
      syncTodoPanel();
      refreshContextUsageRing();
      syncComposerFromStreamingState();
    }
  };
  // Subscribe before the composer can send. Onboarding and workspace setup can
  // remain pending while a visible chat already accepts its first message.
  if (hasChatSurface) {
    const { startSharedChatBridge } = await import('./chat/shared-chat-bridge');
    startSharedChatBridge(renderSharedSessionChanges);
  }

  if (hasComposerSurface) {
    initModelSelectPicker();
    initComposerModelTriggers();
    const msgInput = document.getElementById('msgInput') as HTMLTextAreaElement | null;
    if (msgInput) {
      initComposerInput(msgInput);
    }
    initAllComposerSlashPickers();
    initComposerDrop();
    initComposerPaste();
    initAppSidebarResizers();
  }
  observeComposerNotices(document.querySelector('.composer-notices'));
  if (hasComposerSurface) {
    initStatsStrip();
    initChatScroll();
  }
  initMinnowBrowserLinkRouting();
  initMarkdownLinkRouting();
  registerWebSearchSettingsHandlers();
  loadToolConfigIntoDrawer();
  void syncWebSearchProviderFromSearchConfig();

  // The workspace picker is ready underneath setup. Phones use the host's setup.
  try {
    if (hasChatSurface && !isMobileShell()) {
      const { mountOnboarding } = await import('./onboarding');
      await mountOnboarding();
    }
  } finally {
    releaseFirstRunReveal();
    releaseSetupNotices();
  }

  if (!isAppWindowRenderer()) {
    void import('./boot/legacy-brain-upgrade').then(({ offerLegacyBrainUpgrade }) => offerLegacyBrainUpgrade())
      .catch(error => console.error('[brain] Could not show the upgrade notice:', error));
  }
  if (!isAppWindowRenderer() && !isPairedDevice() && isServerStorageMode()) {
    // Not held for setup: losing chats is news the user needs either way.
    void import('./config/sessions-recovery-notice').then(({ showSessionsRecoveryNoticeIfNeeded }) => showSessionsRecoveryNoticeIfNeeded())
      .catch(error => console.error('[sessions] Could not show the recovery notice:', error));
  }

  if (workspaceGatePending) {
    await workspaceGatePending;
  }

  if (!hasChatSurface || workspaceGatePending) {
    await refreshWorkspaceUi();
  }
  if (workspaceGatePending) {
    await notifyCodeWorkspaceServerAvailability();
  }
  if (
    workspaceGateModule?.isHoldingWorkspaceGateForAppReady() ||
    window.location.hash.startsWith('#/app/code')
  ) {
    await ensureCodeWorkspaceModules();
  } else {
    const { ensureCodeWorkspaceModulesForBoot } = await import('./boot/code-workspace-modules');
    await ensureCodeWorkspaceModulesForBoot();
  }

  if (hasChatSurface) {
    applySidebarVisuals();
    const { initChatSidebarInteractions } = await import('./ui/sidebar');
    initChatSidebarInteractions();
  }
  const { ensureBootAppsInitialized, warmIssuesAppInBackground } = await import(
    './os/app-modules'
  );
  await ensureBootAppsInitialized();
  if (hasComposerSurface) {
    syncModelSelectForActiveChat();
    syncModelSelectPicker();
    syncComposerModelTriggers();
    updateModelLoadUnloadButtons();
    renderChatFromHistory(getActiveChat());
    const { applyComposerDraftForChat } = await import('./ui/composer-draft');
    applyComposerDraftForChat(getActiveChat());
    renderStatsForChat(getActiveChat());
    refreshContextUsageRing();
    syncModeSelectorFromActiveChat();
    syncComposerReasoningEffortFromActiveChat();
    syncWorkAgentDevFromActiveChat();
    syncComposerPinnedSkillFromActiveChat();
    syncChatLinkChipsFromActiveChat();
    syncGoalActiveHint();
    syncLoopActiveHint();
    syncFollowupActiveHint();
    syncTodoPanel();
    renderSidebar();
    bootstrapActiveChatOpenedTimestamp();
  }
  markBootPhase('first-paint');
  measureBootPhase('minnow:phase:to-first-paint', 'ui-init', 'first-paint');

  if (workspaceGateModule?.isHoldingWorkspaceGateForAppReady()) {
    await workspaceGateModule.revealAppAfterWorkspaceGate();
  }
  if (isMobileShell() && hasChatSurface) {
    const { mountMobileShell } = await import('./mobile/shell');
    mountMobileShell();
  }
  markChromeReady();
  if (hasChatSurface && !isPairedDevice()) {
    void import('./notifications/subscription-sign-out').then(({ startSubscriptionSignOutPoll }) => startSubscriptionSignOutPoll());
    void import('./ui/linked-chats').then(({ startLinkedChats }) => startLinkedChats());
  }
  if (hasComposerSurface) void refreshSkillCatalog();
  window.addEventListener('minnow-host-reconnected', () => { void fetchModels(); });
  startSessionLiveSync(renderSharedSessionChanges);
  if (hasComposerSurface) {
    const { startChatSurfaceWake } = await import('./ui/chat-surface-wake');
    startChatSurfaceWake(() => renderSharedSessionChanges(true));
  }
  // Dedicated windows still expose the shared default-model chip in the menubar.
  void fetchModels().then(() => {
    syncModelSelectForActiveChat();
    syncModelSelectPicker();
    syncComposerModelTriggers();
    updateModelLoadUnloadButtons();
  });
  if (hasChatSurface) {
    void import('./ui/terminal-panel').then((m) => m.refreshTerminalHistoryForActiveChat());
    warmIssuesAppInBackground();

    if (!isPairedDevice()) {
      const { startLoopTicker } = await import('./chat/loop/ticker');
      const { sendProgrammaticChatText } = await import('./chat/messaging');
      startLoopTicker({
        send: (chat, text) => sendProgrammaticChatText(chat, text),
      });

      const { initFollowupRunner } = await import('./chat/followup/runner');
      initFollowupRunner();
    }
  }
  window.addEventListener('resize', () => {
    if (!isMobileLayout()) {
      closeMobileSidebar();
      clearMobileFileSidebarOverlay();
    }
    applySidebarVisuals();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {

      closeContextUsageBreakdown();
      dismissOpenLayers();
    }
  });

  const drawerOverlay = document.getElementById('drawerOverlay');
  const sidebarBackdrop = document.getElementById('sidebarBackdrop');
  const fileSidebarBackdrop = document.getElementById('fileSidebarBackdrop');
  if (drawerOverlay) drawerOverlay.tabIndex = -1;
  if (sidebarBackdrop) sidebarBackdrop.tabIndex = -1;
  if (fileSidebarBackdrop) fileSidebarBackdrop.tabIndex = -1;
  updateStatsExpandPreview();
  markBootPhase('interactive');
  measureBootPhase('minnow:phase:init-app', 'ui-init', 'interactive');
  logBootPhaseTableIfDebug();
}

// ── Start app ────────────────────────────────────────────────────────────────

/** Start init once the document is ready (module scripts often run after `load`). */
async function startApp(): Promise<void> {
  // In desktop startup only the page and assets are available at first.
  // Do not probe storage early: that would select the offline fallback.
  const startup = showStartupProgress();
  const desktop = window.minnow?.window;
  // The notification carries no credential. Ask main from this document so
  // it can check the frame and origin again before handing over a new token.
  desktop?.onHostRestarted?.(async () => {
    try {
      const token = await desktop.waitForHost?.();
      if (!token) return;
      window.__MINNOW_SESSION_TOKEN__ = token;
      window.dispatchEvent(new Event('minnow-host-reconnected'));
    } catch (error) {
      console.warn('[desktop] Could not reconnect to the host', error);
    }
  });
  const token = await desktop?.waitForHost?.();
  if (token) window.__MINNOW_SESSION_TOKEN__ = token;
  startup?.hostReady();
  installFocusInputTracking();
  installRegionCycling();
  if (!isAppWindowRenderer()) {
    bootSetupNoticeHold ??= holdNoticesForSetup();
  }
  if (!(await initializeCompanionAccess())) return;
  installInputBindings();
  initShellHandlers();
  // Fetch independent startup modules together, then initialize them in order.
  const [
    { initShellKeyboardHelp },
    { initShellCommands },
    { initCommandPalette },
    { initQuickOpen },
    { initCaptureDragLayer },
    { initIssueCaptureMenus },
    { wireCaptureAccessors },
    { initCaptureSurfaceMenus },
    { installAppearancePersistence, hydrateAppearanceFromServer },
  ] = await Promise.all([
    import('./ui/shell-keyboard-help'),
    import('./ui/shell-commands'),
    import('./ui/command-palette'),
    import('./ui/quick-open-wiring'),
    import('./ui/capture-drag'),
    import('./ui/issue-capture'),
    import('./ui/issue-capture-wiring'),
    import('./ui/capture-surface-menus'),
    import('./appearance/persist'),
    detectConfigServer(),
  ]);
  initShellKeyboardHelp();
  initShellCommands();
  initQuickOpen();
  initCommandPalette();
  initCaptureDragLayer();
  initIssueCaptureMenus();
  initCaptureSurfaceMenus();
  wireCaptureAccessors();
  installScopedSelectAllHandler();
  applyAppWindowBoot();
  if (isOsShellEnabled()) {
    initOsPageBridge();
    initOsShell();
  }
  installRendererDiagnostics();
  installLongTaskObserver();
  initNotificationAudioUnlock();
  installAppearancePersistence();
  const appearanceChanged = await hydrateAppearanceFromServer();
  if (appearanceChanged) {
    const { applyResolvedTheme } = await import('./ui/theme');
    const { getStoredTheme } = await import('./theme');
    applyResolvedTheme(getStoredTheme());
  }
  if (isOsShellEnabled() && !isPageReload()) {
    const hash = window.location.hash;
    const appWindowId = window.minnow?.viewContext?.appId?.trim();
    const bootToWorkspacePicker =
      !appWindowId &&
      !(hasViewWorkspace() && hash === '#/app/source-control') &&
      (hash === '' ||
        hash === '#' ||
        hash === '#/' ||
        hash === '#/desktop' ||
        hash.startsWith('#/app/'));
    if (bootToWorkspacePicker && !hasComputerLaunch()) {
      // Phones follow the computer's current workspace instead of picking one.
      window.location.replace(isMobileShell() ? '#/app/code/chat' : '#/workspaces');
    }
  }
  // Chat send refreshes tool catalogs. MCP discovery can wait on remote services
  // for minutes, so only the local health probe belongs on the reveal path.
  await Promise.all([loadSessionsFromStorage(), detectLocalServer({ refreshTools: false })]);
  bootPrerequisitesLoaded = true;
  startup?.sessionsReady();
  markBootPhase('sessions');
  const { initPluginUi } = await import('./plugins/ui-runtime');
  await initPluginUi();
  const { initWindowClosePromptBridge } = await import('./ui/window-close-prompt');
  initWindowClosePromptBridge();
  initElectronTrayBridge();
  await initApp();
  await finishComputerLaunch();
  // A newly hosted view must finish booting its own workspace before an
  // incoming app or Lead selection can safely override the startup route.
  if (hasViewWorkspace() && !isAppWindowRenderer()) {
    await window.minnow?.window?.workspaceDeck?.({ kind: 'ready' });
  }
  // Devices asking to connect get an approval card in the main host window.
  if (!isAppWindowRenderer()) {
    void import('./ui/device-request-prompt').then(({ initDeviceRequestPrompt }) => initDeviceRequestPrompt());
  }
}

function startAppWithRecovery(): void {
  void startApp().catch((error) => {
    bootSetupNoticeHold?.();
    bootSetupNoticeHold = null;
    console.error('[boot] Minnow startup failed', error);
    window.dispatchEvent(new Event('minnow-boot-failed'));
  });
}

installFetchAuth();
installThemedSelects();
installNativeSelectPreviewGuard();

registerShellServiceWorker();

initTheme();
initRenderIdleTracking();
initMobileLayout();
applyMobileShellRootClass();
scheduleMarkAppReady();

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', startAppWithRecovery, { once: true });
} else {
  startAppWithRecovery();
}
