/** Immutable issue details carried across the Electron IPC boundary. */
export interface CodeWindowIssueSnapshot {
  workspacePath?: string;
  id: string;
  type: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  labels: string[];
}

/** Commands delivered only to the shell window owning a workspace. */
export interface CodeWindowCommand {
  /** Assigned by main so workflow links return to the originating issue store. */
  requestId?: string;
  kind: 'seed' | 'file' | 'chat' | 'board' | 'activity';
  workspacePath: string;
  issueId?: string;
  /** Snapshot rendered as a ticket in the seeded user message. */
  issue?: CodeWindowIssueSnapshot;
  modeId?: string;
  seed?: string;
  path?: string;
  /** File checkout inside the owning project's scope. Window routing uses workspacePath. */
  checkoutPath?: string;
  chatId?: string;
  /** Integrated sidebar position shared between views in one window. */
  sidebarScrollTop?: number;
  boardGroupId?: string;
  runId?: string;
  codeRefs?: Array<{ path: string; startLine?: number; endLine?: number; text?: string }>;
  /** Apply after the seeded chat is created, before auto-send. */
  runTarget?:
    | { kind: 'automatic' }
    | { kind: 'local' }
    | { kind: 'attach'; path: string; branch?: string }
    | { kind: 'create'; name: string; startPoint: string; checkoutExisting: boolean };
}
