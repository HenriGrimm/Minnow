import { fetchWorkspace } from '../config/workspace-api';
import { normalizeWorkspacePath, workspacePathsEqual } from '../lib/normalize-workspace-path';
import { readOpenWorkspaceWindows } from '../lib/open-workspace-windows';
import { isMobileShell } from '../mobile/mode';
import { getWorkspacePath, getWorkspaceRecentItems, workspaceNameForPath } from '../state/workspace';
import { closeContextMenu, openContextMenu, type MenuActionItem, type MenuItem } from './context-menu';
import { showToast } from './toast';
import { activate, inWindow, windowPaths } from './workspace-deck';
import { rememberFavicon, workspaceGlyph } from './workspace-icon';
import { executeWorkspaceSwitch } from './workspace-switch-guard';

const MAX_RECENT = 5;

/** Go to a workspace and land on its New chat screen, since that is where the choice was made. */
async function startChatIn(path: string): Promise<void> {
  if (inWindow(path)) {
    activate(path, 'chat');
    return;
  }
  const openWorkspace = window.minnow?.window?.openWorkspace;
  if (openWorkspace && (await readOpenWorkspaceWindows()).has(normalizeWorkspacePath(path))) {
    // One view per folder: go to the window that has it.
    const result = await openWorkspace(path);
    if (!result.ok) showToast(result.error, 'error');
    return;
  }
  await executeWorkspaceSwitch(path, { newChat: true });
}

function workspaceRow(path: string, name: string, hint?: string, checked?: boolean): MenuActionItem {
  return {
    id: path,
    label: name,
    hint,
    checked,
    glyph: workspaceGlyph(path, name),
    onSelect: async () => {
      if (workspacePathsEqual(path, getWorkspacePath())) return;
      try {
        await startChatIn(path);
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error), 'error');
      }
    },
  };
}

async function menuItems(opener: HTMLElement): Promise<MenuItem[]> {
  const [info, windows] = await Promise.all([fetchWorkspace({ includeIcons: true }), readOpenWorkspaceWindows()]);
  const recent = info?.recent ?? [...getWorkspaceRecentItems()];
  for (const item of recent) if (item.iconDataUrl) rememberFavicon(item.path, item.iconDataUrl);

  const here = windowPaths().length ? [...windowPaths()] : [getWorkspacePath()].filter(Boolean);
  const listed = new Set(here.map(normalizeWorkspacePath));
  const elsewhere = [...windows].filter(([key]) => !listed.has(key)).map(([key, win]) => {
    listed.add(key);
    return win.workspacePath;
  });
  const others = recent
    .filter((item) => item.exists && !listed.has(normalizeWorkspacePath(item.path)))
    .slice(0, MAX_RECENT)
    .map((item) => item.path);

  const nameOf = (path: string) =>
    recent.find((item) => workspacePathsEqual(item.path, path))?.label || workspaceNameForPath(path);
  const names = [...here, ...elsewhere, ...others].map(nameOf);
  const row = (path: string, note?: string, open = false) => {
    const name = nameOf(path);
    const shared = names.filter((other) => other === name).length > 1;
    const hint = [shared ? path : '', note].filter(Boolean).join(' · ') || undefined;
    return workspaceRow(path, name, hint, open ? workspacePathsEqual(path, getWorkspacePath()) : undefined);
  };

  const items: MenuItem[] = [
    { kind: 'heading', label: 'Open' },
    ...here.map((path) => row(path, undefined, true)),
    ...elsewhere.map((path) => row(path, 'In another window', true)),
  ];
  if (others.length) items.push({ kind: 'heading', label: 'Recent' }, ...others.map((path) => row(path)));
  items.push({ kind: 'separator' }, {
    id: 'open-workspace',
    label: 'Open workspace…',
    iconClass: 'fi-rr-folder-open',
    onSelect: async () => (await import('../os/workspace-gate')).openWorkspaceGate({ switch: true, opener }),
  });
  return items;
}

/** The workspace name on the New chat screen: switch to another open project or open one. */
export function createNewChatWorkspaceButton(content: Node[]): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'graphite-new-thread__workspace';
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  button.append(...content);

  let opening = false;
  button.addEventListener('click', async () => {
    if (button.getAttribute('aria-expanded') === 'true') {
      closeContextMenu();
      return;
    }
    if (opening) return;
    opening = true;
    try {
      if (isMobileShell()) {
        await (await import('../mobile/workspace-switch')).switchWorkspaceFromSheet();
        return;
      }
      const items = await menuItems(button);
      // The screen may have changed while the list loaded.
      if (!button.isConnected || button.closest('[hidden]')) return;
      const menu = openContextMenu({
        items,
        anchor: button,
        restoreFocus: button,
        label: 'Switch workspace',
        anchorToggles: true,
        onClose: () => button.setAttribute('aria-expanded', 'false'),
      });
      menu.root.classList.add('graphite-new-thread__workspace-menu');
      button.setAttribute('aria-expanded', 'true');
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      opening = false;
    }
  });
  return button;
}
