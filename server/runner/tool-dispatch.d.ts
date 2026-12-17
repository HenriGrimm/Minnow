import type { RunHeadlessToolBatch } from './adapters';
import type { ToolCallOutcome } from './tool-batch';
import type { PermissionFolder } from '../../src/lib/permissions.mjs';

export interface ExecuteInProcessToolOptions {
  /** Attempt root. Required — never defaults to the Code workspace. */
  cwd: string;
  /** Added workspace folders this attempt may use; defaults to the record for `cwd`. A function is read on every call. */
  workspaceFolders?: PermissionFolder[] | (() => PermissionFolder[]);
  /** Forwarded to the HTTP-layer plan-write guard. */
  modeId?: string | null;
  /** When set, names outside this set are rejected before the registry. */
  allowedToolNames?: Iterable<string> | Set<string> | null;
  toolCallId?: string;
  runtimeOwner?: { chatId: string; runId: string; agentId: string };
  /** The real chat that made the edits; runtimeOwner.chatId is only a runtime key (a board id for board runs). */
  activityChatId?: string;
  /** Turn stop signal, forwarded so a tool owning a child process can kill it. */
  signal?: AbortSignal;
  filesystemAccessCeiling?: 'workspace' | 'full';
  shellSandboxMode?: 'off' | 'prefer' | 'require';
  /** Granted by the durable interactive host for this exact invocation only. */
  interactiveApproval?: boolean;
  permissionLevel?: 'manual' | 'auto' | 'full';
  turnClamp?: 'read-only' | 'plans' | 'lead' | null;
}

export interface InProcessToolResult {
  content: string;
  attachments?: unknown;
  codeChange?: unknown;
}

/**
 * Execute one tool against the server registry in-process.
 * Same handlers and HTTP-layer guards as POST `/api/tools`.
 */
export function executeInProcessTool(
  name: string,
  args: Record<string, unknown> | undefined,
  options: ExecuteInProcessToolOptions,
): Promise<InProcessToolResult>;

export interface CreateInProcessToolDispatchOptions {
  cwd: string;
  workspaceFolders?: PermissionFolder[] | (() => PermissionFolder[]);
  modeId?: string | null;
  allowedToolNames?: Iterable<string> | Set<string> | null;
  runtimeOwner?: { chatId: string; runId: string; agentId: string };
  /** The real chat that made the edits; runtimeOwner.chatId is only a runtime key (a board id for board runs). */
  activityChatId?: string;
  filesystemAccessCeiling?: 'workspace' | 'full';
  shellSandboxMode?: 'off' | 'prefer' | 'require';
  interactiveApproval?: boolean;
  permissionLevel?: 'manual' | 'auto' | 'full';
  turnClamp?: 'read-only' | 'plans' | 'lead' | null;
}

export interface InProcessToolDispatch {
  execute: (
    name: string,
    args: unknown,
    ctx?: { toolCallId?: string; signal?: AbortSignal; approvalGranted?: boolean },
  ) => Promise<InProcessToolResult>;
  runHeadlessToolBatch: RunHeadlessToolBatch;
  cwd: string;
}

/**
 * Close over attempt `cwd` so `runTurn` can inject `execute` + `runHeadlessToolBatch`.
 * Throws if `cwd` is missing or blank.
 */
export function createInProcessToolDispatch(
  options: CreateInProcessToolDispatchOptions,
): InProcessToolDispatch;
