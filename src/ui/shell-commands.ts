import { isAppAvailable, listAvailableApps } from '../os/app-preferences';
import { getAppWindowId } from '../os/app-window';
import { getForegroundAppId, getOsView } from '../os/instances';
import { isMobileShell } from '../mobile/mode';
import { isPairedDevice } from '../api/session-token';
import { appIconName } from '../os/icons';
import { isOsShellEnabled } from '../os/page-bridge';
import type { AppId } from '../os/types';
import { MODELS_SECTIONS, MODELS_SECTION_LABELS } from './models-section-ids';
import { fieldsForArea, SETTINGS_SECTIONS, SETTINGS_SECTION_LABELS } from './settings-page-types';
import { registerCommandSource, type Command } from './command-registry';
import { showShellKeyboardHelp } from './shell-keyboard-help';
import { sessionState, getSidebarListedChatsForWorkspace, getUnassignedChats } from '../state/sessions';
import { getWorkspacePath } from '../state/workspace';
import { buildRecentChatCommands } from './recent-chat-commands';
import { SURFACES } from './surfaces/surface-registry';

function recentChatCommands(): Command[] {
  if (!sessionState) return [];
  const workspace = getWorkspacePath();
  const chats = workspace
    ? getSidebarListedChatsForWorkspace(workspace, sessionState)
    : getUnassignedChats(sessionState);
  return buildRecentChatCommands(chats, (chatId) => {
    void import('../os/router').then((m) => m.launchApp('code', { chatId }));
  });
}

/** Apps that know better than `launchApp` how to open themselves. */
const APP_LAUNCH_OVERRIDES: Partial<Record<AppId, () => void>> = {
  issues: () => {
    void import('./issues-page').then((m) => m.openIssuesFromSidebar());
  },
};

/** "Go to Code", "Go to Issues", … for every app the user has enabled. */
function appCommands(): Command[] {
  if (!isOsShellEnabled()) return [];
  return listAvailableApps().map((app) => ({
    id: `app.${app.id}`,
    title: `Go to ${app.name}`,
    group: 'Apps',
    icon: appIconName(app.icon),
    keywords: `${app.name} ${app.id} open switch`,
    run: () => {
      const override = APP_LAUNCH_OVERRIDES[app.id];
      if (override) {
        override();
        return;
      }
      void import('../os/router').then((m) => m.launchApp(app.id));
    },
  }));
}

/** Use the shipped navigation catalogs so retired settings never become commands. */
export function destinationCommands(): Command[] {
  if (!isOsShellEnabled()) return [];
  return [
    ...SETTINGS_SECTIONS.map((section): Command => ({
      id: `settings.${section}`,
      title: `Open ${SETTINGS_SECTION_LABELS[section]} settings`,
      group: 'Settings',
      keywords: [section, 'configure preferences', ...fieldsForArea(section).flatMap((field) => [field.label, ...(field.keywords ?? [])])].join(' '),
      available: () => isAppAvailable('settings'),
      run: async () => (await import('./settings-page')).openSettings(section),
    })),
    ...MODELS_SECTIONS.map((section): Command => ({
      id: `models.${section}`,
      title: `Open ${MODELS_SECTION_LABELS[section]}`,
      group: 'Models',
      keywords: `${section} model provider inference`,
      available: () => isAppAvailable('models'),
      run: async () => (await import('../os/router')).launchApp('models', { modelsSection: section }),
    })),
    {
      id: 'workspace.switch',
      title: 'Switch project',
      group: 'Workspace',
      keywords: 'workspace folder open recent',
      // An app window stays on its folder, and the folder gate is already the switcher.
      available: () => getOsView() !== 'workspaces' && !getAppWindowId(),
      run: async () => {
        if (isMobileShell()) await (await import('../mobile/workspace-switch')).switchWorkspaceFromSheet();
        else (await import('../os/workspace-gate')).openWorkspaceGate({ switch: true });
      },
    },
    {
      id: 'workspace.add-folder',
      title: 'Add folder to workspace',
      group: 'Workspace',
      keywords: 'project multi root repository directory',
      available: () => Boolean(getWorkspacePath()) && !isPairedDevice(),
      run: async () => { await (await import('./workspace-folder-actions')).addFoldersToWorkspace(); },
    },
    {
      id: 'workspace.rename',
      title: 'Rename workspace',
      group: 'Workspace',
      keywords: 'project name label',
      available: () => Boolean(getWorkspacePath()) && !isPairedDevice(),
      run: async () => (await import('./workspace-folder-actions')).renameCurrentWorkspace(),
    },
    {
      id: 'chat.import',
      title: 'Import chats',
      group: 'Workspace',
      keywords: 'claude code codex claude.ai project transfer move bring conversation history',
      available: () => Boolean(getWorkspacePath()) && !isPairedDevice(),
      run: async () => (await import('./chat-import')).openChatImport(),
    },
    {
      id: 'issues.projects',
      title: 'Browse issue projects',
      group: 'Workspace',
      keywords: 'issues projects manage archive',
      available: () => isAppAvailable('issues'),
      run: () => { window.location.hash = '#/app/issues/projects'; },
    },
    ...([
      ['dev-server', 'Open dev servers', 'start stop development preview'],
      ['map', 'Open code map', 'brain repository symbols index'],
    ] as const).map(([section, title, keywords]): Command => ({
      id: `code.${section}`,
      title,
      group: 'Workspace',
      keywords,
      available: () => isAppAvailable('code'),
      run: async () => (await import('../os/router')).launchApp('code', { codeSection: section }),
    })),
  ];
}

/** Code controls act on the current workspace, never a hidden background pane. */
export function codeCommands(inCode = getForegroundAppId() === 'code'): Command[] {
  if (!inCode) return [];
  return [
    ...(['general', 'build', 'plan', 'debug'] as const).map((modeId): Command => ({
      id: `chat.new.${modeId}`,
      title: `New ${modeId[0].toUpperCase()}${modeId.slice(1)} chat`,
      group: 'Chat',
      keywords: `${modeId} conversation create session`,
      run: async () => {
        await (await import('./sidebar')).createChatWithMode({ modeId, forceNewChat: true });
      },
    })),
    {
      id: 'chat.group.new', title: 'New chat group', group: 'Chat', keywords: 'new group folder organize threads',
      run: async () => (await import('./sidebar')).createSidebarChatGroup(),
    },
    {
      id: 'chat.search', title: 'Search chats', group: 'Chat', keywords: 'find history conversation messages',
      available: () => Boolean(document.querySelector('#graphiteThreadHeader:not([hidden]), .mn-os-mb-search')),
      run: async () => (await import('./chat-search-popover')).openChatSearchPopover(),
    },
    {
      id: 'code.sidebar', title: 'Toggle chat sidebar', group: 'Code', keywords: 'sessions layout collapse',
      run: async () => (await import('./layout')).toggleSidebarLayout(),
    },
    {
      id: 'code.files', title: 'Toggle files pane', group: 'Code', keywords: 'explorer tree sidebar layout',
      run: async () => (await import('./file-layout')).toggleFileSidebarLayout(),
    },
    {
      id: 'code.terminal', title: 'Toggle terminal', group: 'Code', keywords: 'shell command console', shortcut: 'Ctrl+`',
      run: async () => (await import('./terminal-panel')).toggleTerminalPanel(),
    },
    {
      id: 'code.preview', title: 'Toggle preview', group: 'Code', keywords: 'browser website panel',
      run: async () => (await import('./preview-panel')).togglePreviewPanel(),
    },
    ...SURFACES.map(({ id, label }): Command => ({
      id: `code.surface.${id}`,
      title: `Open ${label}`,
      group: 'Code',
      keywords: `surface panel inspector ${id}`,
      available: () => Boolean(document.getElementById('graphiteThreadHeader')),
      run: async () => {
        const { openSurface } = await import('./surfaces/surfaces-column');
        if (!openSurface(id, id === 'changes' ? { force: true } : undefined)) {
          (await import('./toast')).showToast(`${label} is unavailable for this chat`);
        }
      },
    })),
    ...(['side', 'bottom'] as const).map((panel): Command => ({
      id: `code.surface.toggle.${panel}`,
      title: `Toggle ${panel} panel`,
      group: 'Code',
      keywords: 'panel dock inspector right pane',
      run: async () => (await import('./surfaces/surfaces-column')).toggleSurfacePanel(panel),
    })),
    {
      id: 'code.surface.move', title: 'Move tab to other panel', group: 'Code', keywords: 'surface dock move',
      run: async () => (await import('./surfaces/surfaces-column')).moveActiveSurface(),
    },
    {
      id: 'code.surface.maximize', title: 'Maximize or restore panel', group: 'Code', keywords: 'surface dock expand full screen',
      run: async () => (await import('./surfaces/surfaces-column')).toggleSurfaceMaximize(),
    },
    {
      id: 'chat.thread-card', title: 'Chat card', group: 'Chat', keywords: 'thread branch worktree model changes',
      shortcut: 'Ctrl/Cmd+.',
      run: async () => (await import('./thread-card')).toggleThreadCard(),
    },
    {
      id: 'code.save', title: 'Save current file', group: 'Code', keywords: 'editor write document',
      available: () => Boolean(document.querySelector('.cm-editor, .file-viewer-markdown-preview--editable')),
      run: async () => { await (await import('./file-viewer')).saveFocusedViewerTab(); },
    },
  ];
}

function shellCommands(): Command[] {
  return [
    {
      id: 'shell.capture-issue',
      title: 'New issue from here',
      group: 'Shell',
      keywords: 'issue capture file bug report quick',
      shortcut: 'Ctrl/Cmd+I',
      run: () => {
        void import('./issue-capture').then((m) => m.openQuickCapture());
      },
    },
    {
      id: 'shell.keyboard-help',
      title: 'Keyboard shortcuts',
      group: 'Shell',
      keywords: 'keys bindings help cheat sheet',
      shortcut: '?',
      run: () => showShellKeyboardHelp(),
    },
  ];
}

let registered = false;

/** Register the shell's own command sources. Safe to call on every boot. */
export function initShellCommands(): void {
  if (registered) return;
  registered = true;
  registerCommandSource('shell.recent-chats', recentChatCommands, { order: 0 });
  registerCommandSource('shell.apps', appCommands, { order: 10 });
  registerCommandSource('shell.code', codeCommands, { order: 15 });
  registerCommandSource('shell.destinations', destinationCommands, { order: 800 });
  registerCommandSource('shell', shellCommands, { order: 900 });
}

/** Reset module state (tests). */
export function resetShellCommandsForTests(): void {
  registered = false;
}
