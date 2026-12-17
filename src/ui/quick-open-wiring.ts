import { setGlobalPaletteFiles } from './command-palette';
import { createQuickOpenSource } from './quick-open';
import { listRecentViewerFiles } from '../state/recent-viewer-files';
import { getFileTreeListingWorkspaceRoot } from './file-tree-listing-root';
import { getActiveViewerTabPath } from './file-viewer-tab-store';
import { getWorkspacePath } from '../state/workspace';

/** Give the global palette its Files tab (Go to file, Mod+P). */
export function initQuickOpen(): void {
  setGlobalPaletteFiles(createQuickOpenSource({
    indexKey: () => getFileTreeListingWorkspaceRoot() || getWorkspacePath(),
    loadIndex: async (signal) => (await import('./file-tree')).fetchWorkspaceFileList(signal),
    recent: () => listRecentViewerFiles(getFileTreeListingWorkspaceRoot()).map((entry) => entry.path),
    activePath: getActiveViewerTabPath,
    open: async (path, line) => {
      const { openFileInViewer } = await import('./file-viewer');
      await openFileInViewer(path, line ? { asCode: true, initialLineRange: { startLine: line, endLine: line } } : undefined);
    },
  }));
}
