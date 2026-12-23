import { getOpenViewerTabPaths } from './file-viewer-tab-store';
import { setWorkspacePath } from '../config/workspace-api';
import {
  getCurrentWorkspaceInfo,
  isCurrentWindowWorkspace,
} from '../state/workspace';

let retargetInProgress = false;

/**
 * Switch this window's workspace.
 *
 * In a bound desktop view, select or open another view without retargeting
 * this renderer. Only picker and legacy windows need to be replaced.
 *
 * The browser and any older shell still have a single global workspace, so they
 * keep the in-place refresh.
 *
 * `newChat` lands on the New chat screen instead of the workspace's last chat.
 */
export async function executeWorkspaceSwitch(
  absPath: string,
  options: { newChat?: boolean } = {},
): Promise<import('../config/workspace-api').WorkspaceInfo | null> {
  // Same folder, possibly different spelling — do not PUT or replace the view.
  if (isCurrentWindowWorkspace(absPath)) {
    return getCurrentWorkspaceInfo();
  }

  // Also taken by a window still at the folder gate: picking there has to bind
  // the view to the folder, not repoint a global.
  const retarget = window.minnow?.window?.switchWorkspace;
  if (retarget) {
    if (retargetInProgress) return null;
    if (window.minnow?.window?.workspaceDeck && window.minnow.viewContext?.workspacePath && !window.minnow.viewContext.appId) {
      retargetInProgress = true;
      try {
        const deck = await import('./workspace-deck');
        const info = deck.inWindow(absPath)
          ? { path: absPath, label: (await import('../state/workspace')).workspaceNameForPath(absPath), isDefault: false }
          : await setWorkspacePath(absPath);
        await window.minnow.window.workspaceDeck({ kind: 'open', path: info.path,
          ...(options.newChat ? { task: 'chat', app: 'code' } : { app: deck.currentApp() }) });
        return info;
      } finally { retargetInProgress = false; }
    }
    retargetInProgress = true;
    const wasInert = document.body.inert;
    try {
      if (getOpenViewerTabPaths().length) {
        const { confirmWorkspaceDrafts } = await import('./file-viewer');
        if (!(await confirmWorkspaceDrafts())) return null;
      }
      // Prevent another keystroke from creating a draft while the requests are in flight.
      document.body.inert = true;
      const info = await setWorkspacePath(absPath);
      const result = await retarget(absPath);
      if (!result.ok) {
        const { setStatus } = await import('./status');
        setStatus('err', result.error);
        return null;
      }
      return info;
    } finally {
      document.body.inert = wasInert;
      retargetInProgress = false;
    }
  }

  const info = await setWorkspacePath(absPath);
  const { applyWorkspaceSwitch } = await import('./workspace-button');
  await applyWorkspaceSwitch(info);
  if (options.newChat) await (await import('./sidebar')).createChat();
  return info;
}
