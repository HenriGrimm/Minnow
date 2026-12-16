import '../styles/file-panel.css';
/* Material Icon Theme (PKief) — colorful file/folder glyphs for Code tree + tabs */
import '../styles/file-type-icons.css';
import '../styles/git-commit-diff.css';

import {
  getFilePanelState,
  loadFilePanelPrefs,
  patchFilePanelState,
} from '../state/file-panel';
import {
  applyFileSidebarVisuals,
  clearMobileFileSidebarOverlay,
  closeMobileFileSidebar,
  collapseRightPane,
  isMobileLayout,
  toggleFileSidebarCollapsed,
  toggleFileSidebarLayout,
  toggleRightPaneFullWidth,
} from './file-layout';
import { initFileTreeDnD } from './file-tree-dnd';
import {
  initFileTreeCrud,
  initFileTreeIfNeeded,
  invalidateFileTreeCache,
  refreshDirectories,
  refreshFileTree,
  renderFileTree,
} from './file-tree';
import { initFileTreeAutoRefreshInteractionTracking } from './file-tree-auto-refresh';
import { registerFileTreeRefreshBridge } from './file-tree-refresh-bridge';
import { setFileTreeServerAvailable } from './file-tree-server';
import {
  initFileTreeSearch,
  onFileTreeSearchServerChanged,
  registerFileTreeFilterRender,
  registerFileTreeServerCheck,
} from './file-tree-search';
import {
  bindFileViewerControls,
  bindFileViewerContextMenu,
  getOpenViewerTabPaths,
  openFileInViewer,
  renderViewerEmptyState,
  restoreViewerTabsFromPrefs,
} from './file-viewer';
import { bindFileViewerTabs } from './file-viewer-tabs';
import { isLocalServerAvailable } from '../tools/config';
import { getLocalServerAvailable } from '../tools/client';
import { refreshWorkspaceUi } from './workspace-button';
import { initGitPanel, syncPanelFromActiveChat } from './git-panel';
import { syncComposerRunTargetFromActiveChat } from './composer-run-target';
import { initSourceControlCenter } from './source-control-center-entry';
import { initGitHelpLightbox } from './git-help-lightbox';
import { startFileTreeGitStatusPoll } from './file-tree';
import {
  isCodeAppForeground,
  shouldAutoRestoreViewerSplitOnBoot,
} from './preview-restore-policy';
import { bindWorkspaceSplitResizer } from './workspace-split-resize';
import { bindRightPaneSplitResizer } from './right-pane-split-resize';
import {
  closeRightPaneSplit,
  focusPaneSlot,
  splitRightPane,
} from './right-pane-split';
import type { PaneSlotId } from '../state/file-panel';
import { bindSecondaryPreviewControls } from './preview-secondary-slot';
import { bindSecondaryPreviewDesignControls } from './preview-secondary-design';
import { sessionState } from '../state/sessions';

let resizerBound = false;

function bindSplitResizer(): void {
  if (resizerBound) return;
  resizerBound = true;
  bindWorkspaceSplitResizer();
  bindRightPaneSplitResizer();
}

function bindFilePanelControls(): void {
  const refreshBtn = document.getElementById('btnFileTreeRefresh');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      void refreshFileTree();
    });
  }

  const closeBtn = document.getElementById('btnFileViewerClose');
  if (closeBtn) {
    // Collapses the whole right pane; tabs stay open (per-tab close lives in the tab strip).
    closeBtn.addEventListener('click', () => collapseRightPane());
  }

  const splitBtn = document.getElementById('btnRightPaneSplit');
  if (splitBtn) {
    splitBtn.addEventListener('click', () => splitRightPane());
  }

  const previewSplitBtn = document.getElementById('btnPreviewPaneSplit');
  if (previewSplitBtn) {
    previewSplitBtn.addEventListener('click', () => splitRightPane());
  }

  for (const id of ['btnPreviewFullWidth', 'btnPreviewFullWidthSecondary']) {
    document.getElementById(id)?.addEventListener('click', () => {
      toggleRightPaneFullWidth();
    });
  }

  document.getElementById('btnFileViewerCloseSecondary')?.addEventListener('click', () => {
    closeRightPaneSplit();
  });
  document.getElementById('btnPreviewCloseSecondary')?.addEventListener('click', () => {
    closeRightPaneSplit();
  });

  const toggleBtn = document.getElementById('btnFileSidebarCollapse');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      void initFileTreeIfNeeded();
    });
  }

  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.repeat || e.altKey || e.shiftKey || e.key !== '\\' || !(e.ctrlKey || e.metaKey)) return;
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;
    if (
      !target.closest(
        '#rightPaneSlotPrimary, #rightPaneSlotSecondary, .file-viewer-pane, .preview-pane',
      )
    ) {
      return;
    }
    e.preventDefault();
    splitRightPane();
  });

  bindPaneSlotFocusTracking();
}

/** Clicking or tabbing into a pane makes it the focused editor group, so the next file the user opens (and Ctrl+S / Ctrl+W) targets the pane they are looking at. */
function bindPaneSlotFocusTracking(): void {
  const slots: [string, PaneSlotId][] = [
    ['rightPaneSlotPrimary', 'primary'],
    ['rightPaneSlotSecondary', 'secondary'],
  ];
  for (const [id, slot] of slots) {
    const el = document.getElementById(id);
    if (!el) continue;
    const focus = (): void => {
      if (getFilePanelState().rightPaneSplit.focusedSlot === slot) return;
      focusPaneSlot(slot);
    };
    el.addEventListener('pointerdown', focus, true);
    el.addEventListener('focusin', focus);
  }
}

/** React to local server ping success/failure (after detectLocalServer). */
export function onFilePanelServerAvailabilityChanged(): void {
  setFileTreeServerAvailable(getLocalServerAvailable());
  onFileTreeSearchServerChanged();
  if (getLocalServerAvailable()) {
    if (typeof document !== 'undefined' && document.getElementById('fileTreeHost')) {
      void refreshFileTree();
    }
    if (!sessionState) return;
    void refreshWorkspaceUi();
    syncPanelFromActiveChat({ forceFileTree: true });
    syncComposerRunTargetFromActiveChat();
    startFileTreeGitStatusPoll();
  } else {
    renderFileTree();
  }
}

let coreControlsBound = false;
let previewInit: 'pending' | 'ready' | 'failed' = 'pending';

/**
 * Preview is the one optional part of the file panel: when it cannot start
 * (a preview module or its host fails), files, search, Git and the editor
 * still work, and the next Code foreground tries the preview again. Every
 * step of `initPreviewPanel` is safe to repeat (tab restore replaces the
 * strip; control binding is guarded).
 */
async function initPreviewSafely(): Promise<void> {
  if (previewInit === 'ready') return;
  try {
    const { initPreviewPanel } = await import('./preview-panel');
    await initPreviewPanel();
    previewInit = 'ready';
  } catch (err) {
    previewInit = 'failed';
    console.error('[file-panel] preview could not start; files, search and Git still work', err);
  }
}

/** Try the preview again if it failed to start (each Code foreground). */
export function retryPreviewPanelInitIfFailed(): Promise<void> {
  return previewInit === 'failed' ? initPreviewSafely() : Promise.resolve();
}

/** Bind the file tree, editor, search and Git controls. Runs once per window. */
function bindCoreFilePanelControls(): void {
  if (coreControlsBound) return;
  coreControlsBound = true;
  bindSplitResizer();
  bindFilePanelControls();
  bindSecondaryPreviewControls();
  bindSecondaryPreviewDesignControls();
  bindFileViewerControls();
  bindFileViewerTabs();
  bindFileViewerContextMenu();
  initFileTreeCrud();
  initFileTreeDnD();
  initFileTreeAutoRefreshInteractionTracking();
  registerFileTreeFilterRender(renderFileTree);
  registerFileTreeServerCheck(isLocalServerAvailable);
  initFileTreeSearch();

  initGitPanel();
  document.getElementById('btnIssuesPanelToggle')?.addEventListener('click', () => {
    void import('./issues-sidebar').then((m) => m.openIssuesSidebar()).catch((error) => {
      void import('./toast').then((m) => m.showToast(error instanceof Error ? error.message : 'Could not open issues', 'error'));
    });
  });
  initSourceControlCenter();
  initGitHelpLightbox();

  window.addEventListener('resize', () => {
    if (!isMobileLayout()) clearMobileFileSidebarOverlay();
    applyFileSidebarVisuals();
  });
}

/** Initialize file panel after detectLocalServer(). */
export async function initFilePanel(): Promise<void> {
  registerFileTreeRefreshBridge({
    refresh: refreshFileTree,
    refreshDirectories,
    render: renderFileTree,
    invalidateCache: invalidateFileTreeCache,
  });
  try {
    await initFilePanelState();
  } finally {
    // Whatever failed above, the tree, editor, search and Git controls wire.
    bindCoreFilePanelControls();
  }
  if (getLocalServerAvailable()) {
    startFileTreeGitStatusPoll();
  }
}

async function initFilePanelState(): Promise<void> {
  await loadFilePanelPrefs();
  if (isCodeAppForeground()) {
    const { hideAllRightSplitPanesDom } = await import('./file-layout');
    hideAllRightSplitPanesDom();
    patchFilePanelState({ rightPaneMode: null, viewerOpen: false, rightPaneCollapsed: false });
  }
  setFileTreeServerAvailable(getLocalServerAvailable());
  if (getLocalServerAvailable()) {
    void initFileTreeIfNeeded();
  }

  await initPreviewSafely();

  const state = getFilePanelState();
  if (shouldAutoRestoreViewerSplitOnBoot()) {
    // Persisted tabs are the one step here that reopens *files*, so it is the
    // one that can fail on paths this workspace does not have. Everything below
    // (viewer controls, tree CRUD, git panel, status poll) must still wire.
    try {
      if (state.openViewerTabs.length > 0) {
        await restoreViewerTabsFromPrefs(state.openViewerTabs, state.activeViewerTab);
      } else if (state.viewerOpen && state.selectedPath) {
        await openFileInViewer(state.selectedPath);
      }
    } catch (err) {
      console.error('[file-panel] could not restore persisted editor tabs', err);
    }
  }
  if (getOpenViewerTabPaths().length === 0) {
    renderViewerEmptyState();
  }

  applyFileSidebarVisuals();
}

/** Test hook: whether core controls are bound and how the preview started. */
export function filePanelInitStateForTests(): { coreControlsBound: boolean; previewInit: typeof previewInit } {
  return { coreControlsBound, previewInit };
}

export {
  applyFileSidebarVisuals,
  clearMobileFileSidebarOverlay,
  closeMobileFileSidebar,
  toggleFileSidebarCollapsed,
  toggleFileSidebarLayout,
};
