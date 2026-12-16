import { executeServerTool } from '../runtime/tools-middleware.js';
import { networkApprovalFor } from '../network/egress.js';
import { captureAgentPermissionLevel, checkAgentToolPermission } from '../tools/permission-gate.js';
import { validateAllowedWorkspaceRoot } from '../chats-workspace/paths.js';
import {
  blockPlanModeWrite,
  normalizeModeId,
} from '../tools/plan-write-guard.js';
import { guardCdOutsideWorktree } from '../tools/cwd-guard.js';
import { isPluginToolName } from '../tools/loader.js';
import { validatePluginId } from '../tools/validate.js';
import { parsePluginNamespacedName } from '../tools/bridge.js';
import { foldersForRoot } from '../workspace/checkout-folders.js';
import { executeToolCallBatch } from './tool-batch.js';

const PLAN_SETTINGS_BLOCK =
  'Error: Plan mode does not allow update_settings. Use launch_minnow_app to open Settings.';

const CWD_REQUIRED = 'Error: cwd is required';

/**
 * @param {unknown} raw
 * @returns {string}
 */
function requireCwd(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('cwd is required');
  }
  return raw.trim();
}

/**
 * @param {unknown} raw
 * @returns {Set<string> | null}
 */
function normalizeAllowed(raw) {
  if (raw == null) return null;
  if (raw instanceof Set) return raw;
  if (Array.isArray(raw)) return new Set(raw.map(String));
  throw new Error('allowedToolNames must be an array or Set of tool names');
}

/**
 * @param {string} name
 * @returns {string | null}
 */
function pluginNameError(name) {
  if (!isPluginToolName(name)) return null;
  const parsed = parsePluginNamespacedName(name);
  if (!parsed) {
    return `Error: invalid plugin tool name ${name}`;
  }
  try {
    validatePluginId(parsed.pluginId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Error: ${message}`;
  }
  return null;
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {string | undefined} modeId
 * @returns {string | null}
 */
function httpLayerGuardResult(name, args, modeId) {
  const planWriteBlock = blockPlanModeWrite(modeId, name, args);
  if (planWriteBlock) return planWriteBlock;
  const normalized = normalizeModeId(modeId);
  if (normalized === 'plan' && name === 'update_settings') {
    return PLAN_SETTINGS_BLOCK;
  }
  return null;
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {string[]} roots the attempt root first, then the folders it may use
 * @returns {Record<string, unknown>}
 */
function applyCwdGuard(name, args, roots) {
  if (name !== 'execute_command') return args;
  if (typeof args.command !== 'string') return args;
  const guarded = guardCdOutsideWorktree(args.command, roots);
  if (!guarded.redirected) return args;
  return { ...args, command: guarded.command };
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @param {{
 *   cwd: string,
 *   workspaceFolders?: import('../workspace/folders.js').WorkspaceFolder[] | (() => import('../workspace/folders.js').WorkspaceFolder[]),
 *   modeId?: string | null,
 *   allowedToolNames?: Iterable<string> | Set<string> | null,
 *   toolCallId?: string,
 *   runtimeOwner?: { chatId: string, runId: string, agentId: string },
 *   activityChatId?: string,
 *   signal?: AbortSignal,
 *   filesystemAccessCeiling?: 'workspace'|'full',
 *   shellSandboxMode?: 'off'|'prefer'|'require',
 *   permissionLevel?: 'manual'|'auto'|'full',
 *   turnClamp?: 'read-only'|'plans'|'lead'|null,
 *   interactiveApproval?: boolean,
 * }} options
 * @returns {Promise<{ content: string, attachments?: unknown, codeChange?: unknown }>}
 */
export async function executeInProcessTool(name, args = {}, options) {
  if (!options || typeof options !== 'object') {
    return { content: CWD_REQUIRED };
  }

  let cwd;
  try {
    cwd = requireCwd(options.cwd);
  } catch {
    return { content: CWD_REQUIRED };
  }

  if (typeof name !== 'string' || !name.trim()) {
    return { content: 'Error: Missing or invalid "name"' };
  }
  const toolName = name.trim();
  const toolArgs =
    args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};

  const allowed = normalizeAllowed(options.allowedToolNames);
  if (allowed && !allowed.has(toolName) && !toolName.startsWith('mcp__') && !toolName.startsWith('plugin__')) {
    return { content: `Error: tool "${toolName}" is not in the allowed set` };
  }

  const pluginErr = pluginNameError(toolName);
  if (pluginErr) return { content: pluginErr };

  const modeId =
    typeof options.modeId === 'string' && options.modeId.trim()
      ? options.modeId.trim()
      : undefined;
  const layer = httpLayerGuardResult(toolName, toolArgs, modeId);
  if (layer) return { content: layer };

  let workspaceRoot;
  try {
    workspaceRoot = await validateAllowedWorkspaceRoot(cwd);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { content: `Error: ${message}` };
  }

  const turnClamp = options.turnClamp ?? (normalizeModeId(modeId) === 'plan' ? 'plans' : null);
  // Folders beside `cwd` that this attempt may use. An ordinary checkout reads
  // them from the workspace record; a worktree chat passes its own mapping.
  const workspaceFolders = typeof options.workspaceFolders === 'function' ? options.workspaceFolders()
    : options.workspaceFolders ?? foldersForRoot(workspaceRoot);
  const { level, action, verdict } = await checkAgentToolPermission(toolName, toolArgs, {
    workspaceRoot,
    workspaceFolders,
    permissionLevel: options.permissionLevel,
    chatId: options.activityChatId ?? options.runtimeOwner?.chatId,
    clamp: turnClamp,
  });
  if (verdict.decision === 'deny') return { content: `Error: ${verdict.reason}` };
  if (verdict.decision === 'ask' && options.interactiveApproval !== true) {
    return { content: `Error: "${action.title}" needs approval, and this non-interactive run cannot ask. Change the global permission level in Settings → Data and privacy → Access or approve this action in its chat.` };
  }

  const guardedArgs = applyCwdGuard(toolName, toolArgs, [workspaceRoot, ...workspaceFolders.map((folder) => folder.path)]);
  if (
    toolName === 'execute_command' &&
    typeof options.toolCallId === 'string' &&
    options.toolCallId.trim() &&
    typeof guardedArgs.toolCallId !== 'string'
  ) {
    guardedArgs.toolCallId = options.toolCallId.trim();
  }

  const out = await executeServerTool(toolName, guardedArgs, {
    modeId,
    turnClamp,
    agentActivity: true,
    workspaceRoot,
    workspaceFolders,
    runtimeOwner: options.runtimeOwner,
    activityChatId: options.activityChatId,
    // Lets a tool that spawns a child process kill it on stop, instead of the batch
    // abandoning the call and leaving the process running.
    abortSignal: options.signal,
    // An approved outside call may widen this call only. Explicit caller
    // workspace ceilings still win, including isolated delegated checkouts.
    filesystemAccessCeiling: level === 'full' || action.external ? options.filesystemAccessCeiling : 'workspace',
    approvedOutsideWorkspace: action.external,
    approvedNetwork: networkApprovalFor(action),
    shellSandboxMode: options.shellSandboxMode,
  });
  /** @type {{ content: string, attachments?: unknown, codeChange?: unknown }} */
  const result = { content: String(out.result ?? '') };
  if (Array.isArray(out.attachments) && out.attachments.length > 0) {
    result.attachments = out.attachments;
  }
  if (out.codeChange && typeof out.codeChange === 'object') {
    result.codeChange = out.codeChange;
  }
  return result;
}

/**
 * @param {{
 *   cwd: string,
 *   workspaceFolders?: import('../workspace/folders.js').WorkspaceFolder[] | (() => import('../workspace/folders.js').WorkspaceFolder[]),
 *   modeId?: string | null,
 *   allowedToolNames?: Iterable<string> | Set<string> | null,
 *   runtimeOwner?: { chatId: string, runId: string, agentId: string },
 *   activityChatId?: string,
 *   filesystemAccessCeiling?: 'workspace'|'full',
 *   shellSandboxMode?: 'off'|'prefer'|'require',
 *   permissionLevel?: 'manual'|'auto'|'full',
 *   turnClamp?: 'read-only'|'plans'|'lead'|null,
 *   interactiveApproval?: boolean,
 * }} options
 * @returns {{
 *   execute: (name: string, args: unknown, ctx?: { toolCallId?: string }) => Promise<{ content: string }>,
 *   runHeadlessToolBatch: (batchOptions: object) => Promise<object[]>,
 *   cwd: string,
 * }}
 */
export function createInProcessToolDispatch(options) {
  const cwd = requireCwd(options?.cwd);
  const modeId = options?.modeId;
  const allowedToolNames = options?.allowedToolNames ?? null;
  const runtimeOwner = options?.runtimeOwner;
  const activityChatId = options?.activityChatId;
  // Capture the attempt ceiling once; live changes may only narrow authority.
  const capturedLevel = captureAgentPermissionLevel(options.permissionLevel);

  async function execute(name, args, ctx) {
    return executeInProcessTool(
      name,
      args && typeof args === 'object' ? args : {},
      {
        cwd,
        workspaceFolders: options.workspaceFolders,
        modeId,
        allowedToolNames,
        toolCallId: ctx?.toolCallId,
        runtimeOwner,
        activityChatId,
        signal: ctx?.signal,
        filesystemAccessCeiling: options.filesystemAccessCeiling,
        shellSandboxMode: options.shellSandboxMode,
        permissionLevel: await capturedLevel,
        turnClamp: options.turnClamp,
        interactiveApproval: options.interactiveApproval === true || ctx?.approvalGranted === true,
      },
    );
  }

  async function runHeadlessToolBatch(batchOptions = {}) {
    return executeToolCallBatch({
      toolCalls: batchOptions.toolCalls ?? [],
      constrained: batchOptions.constrained,
      signal: batchOptions.signal,
      toolTimeoutMs: batchOptions.toolTimeoutMs,
      pauseGate: batchOptions.pauseGate,
      execute: batchOptions.execute ?? execute,
      onToolStart: batchOptions.onToolStart,
      onToolDone: batchOptions.onToolDone,
      onParallelSegmentStart: batchOptions.onParallelSegmentStart,
    });
  }

  return { execute, runHeadlessToolBatch, cwd };
}
