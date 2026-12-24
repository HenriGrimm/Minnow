import type { Chat } from '../../types';
import type { PaneSlotId } from '../../state/file-panel';
import type { IconName } from '../icon';
import type { ContentTabId, LauncherSurfaceId, SurfacePanel, ThreadSurfaceState } from './surface-state';

export interface SurfaceContext {
  chat: Chat;
  target: unknown;
  panel: SurfacePanel;
}

export interface SurfaceAvailability {
  available: boolean;
  reason?: string;
  hint?: string;
  diffStats?: { additions: number; deletions: number };
  tabCount?: number;
  /** Leave it out of the launcher: it can never apply to this chat. */
  hidden?: boolean;
}

export interface SurfaceRegistration {
  render(context: SurfaceContext): HTMLElement | null;
  availability?(context: SurfaceContext): SurfaceAvailability;
  /** Called on an explicit open, including navigation to a new target. */
  open?(context: SurfaceContext): void | Promise<void>;
  /** Called when this surface becomes visible or hidden. */
  setVisible?(visible: boolean, context: SurfaceContext): void;
  close?(): void;
}

export interface SurfaceDefinition {
  id: LauncherSurfaceId;
  label: string;
  description: string;
  icon: IconName;
  key: string;
  action?: { id: LauncherSurfaceId; label: string; icon: IconName; target?: unknown };
}

export interface ContentTabLabel {
  label: string;
  icon(): Element;
  title?: string;
  dirty?: boolean;
  loading?: boolean;
  /** The added workspace folder a file is in, to tell same-named tabs apart. */
  folder?: string;
}

export interface ContentTabPlacement extends SurfaceContext {
  id: ContentTabId;
}

/** The file and browser stores own content. The surface panels own tab placement. */
export interface SurfaceContent {
  describe(id: ContentTabId): ContentTabLabel | undefined;
  layout(visible: ContentTabPlacement[], focused: SurfacePanel): void;
  render(id: ContentTabId): HTMLElement | null;
  ready(id: ContentTabId, forceLoad?: boolean): Promise<void>;
  close(id: ContentTabId): Promise<void>;
  closeFiles(paths: string[]): Promise<void>;
  drag(id: ContentTabId, transfer: DataTransfer): void;
  previewSlot(tabId: string): PaneSlotId | undefined;
  openBrowser(context: SurfaceContext): void | Promise<void>;
  restore(state: ThreadSurfaceState, saved: boolean): void;
}

export const SURFACE_GROUPS: ReadonlyArray<{
  id: 'workspace' | 'thread';
  label: string;
  items: readonly SurfaceDefinition[];
}> = [
  {
    id: 'workspace', label: 'Workspace tools', items: [
      { id: 'changes', label: 'Diff', description: 'Inspect changes', icon: 'gitGraph', key: 'D',
        action: { id: 'changes', label: 'Open workspace diff', icon: 'gitWorktree', target: { kind: 'workspace' } } },
      { id: 'terminal', label: 'Terminal', description: 'Run commands', icon: 'terminal', key: 'T' },
      { id: 'files', label: 'Files', description: 'Browse project files', icon: 'fileText', key: 'F' },
      { id: 'preview', label: 'Browser', description: 'Preview a page', icon: 'browser', key: 'B' },
    ],
  },
  {
    id: 'thread', label: 'This chat', items: [
      { id: 'threads', label: 'Threads', description: 'Follow the Lead’s chats', icon: 'lead', key: 'L' },
      { id: 'agents', label: 'Agents', description: 'Track subagents', icon: 'appAgentActivity', key: 'A' },
      { id: 'pr', label: 'Pull request', description: 'Review the linked PR', icon: 'pullRequest', key: 'P' },
      { id: 'issue', label: 'Issue', description: 'View the linked issue', icon: 'appIssues', key: 'I',
        action: { id: 'issues', label: 'Open issues', icon: 'slashPlan' } },
      { id: 'side', label: 'Side chat', description: 'Ask a quick question', icon: 'comment', key: 'S' },
    ],
  },
];
export const SURFACES = SURFACE_GROUPS.flatMap(group => group.items);
export const SURFACE_TABS: ReadonlyArray<Pick<SurfaceDefinition, 'id' | 'label' | 'icon'> & { key?: string }> = [
  ...SURFACES,
  { id: 'issues', label: 'Issues', icon: 'appIssues' },
  { id: 'review', label: 'Review', icon: 'gitGraph' },
];
