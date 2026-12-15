/**
 * Headless CLI / Scheduler tool approval. Same level and classifier as the
 * desktop gate; there is no one to ask, so an "ask" verdict is a denial the
 * agent can read. Legacy automation flags never override the global level.
 */

import os from 'node:os';
import { getToolSecurityMetaCached } from '../config/tool-security-meta';
import {
  classifyToolCall,
  decidePermission,
  minPermissionLevel,
  type PermissionLevel,
} from '../lib/permissions.mjs';
import type { ToolApprovalContext } from '../tools/permission-gate';
import { getHeadlessBaseUrl, resolveMinnowHome } from './server-context';

/** The port of the server this run talks to: a shell `curl` of it reaches Minnow itself. */
function headlessServerPorts(): number[] | undefined {
  try {
    const url = new URL(getHeadlessBaseUrl());
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    return [port];
  } catch {
    return undefined;
  }
}
import type { ToolExecutionResult } from '../types';

export interface HeadlessApprovalOptions {
  /** @deprecated Accepted for CLI compatibility; never raises the global level. */
  noApproval: boolean;
  /** Optional captured caller ceiling; cannot raise the saved global level. */
  permissionLevel?: PermissionLevel;
}

/** Captured callers may narrow the current global level, never widen it. */
export function resolveHeadlessPermissionLevel(options: HeadlessApprovalOptions): PermissionLevel {
  return minPermissionLevel(options.permissionLevel ?? 'full', getToolSecurityMetaCached().permissionLevel);
}

const approvedExternalCalls = new WeakSet<object>();

export function isHeadlessExternalCallApproved(args: object): boolean {
  return approvedExternalCalls.has(args);
}

const approvedNetworkCalls = new WeakMap<object, { origin: string; category: string }>();

/** A non-public fetch target this gate allowed (Full access, or a literal address the level allows). */
export function headlessApprovedNetworkFor(args: object): { origin: string; category: string } | undefined {
  return approvedNetworkCalls.get(args);
}

/**
 * Returns a tool result to short-circuit execution, or null to proceed.
 */
export function maybeBlockHeadlessToolApproval(
  permissionToolId: string,
  args: Record<string, unknown>,
  context: ToolApprovalContext,
  options: HeadlessApprovalOptions,
  displayToolName?: string,
): ToolExecutionResult | null {
  const execName = displayToolName ?? permissionToolId;
  const level = resolveHeadlessPermissionLevel(options);
  const action = classifyToolCall(execName, args, {
    workspaceRoots: context.workspaceRoot?.trim() ? [context.workspaceRoot] : [],
    // The floor (encryption key, secret stores) is matched against the real homes.
    homeDir: os.homedir(),
    minnowHome: resolveMinnowHome(),
    ownPorts: headlessServerPorts(),
  });
  const verdict = decidePermission(level, action, { clamp: context.turnClamp ?? null });
  if (verdict.decision === 'allow') {
    if (action.external) approvedExternalCalls.add(args);
    if (action.network && action.network.category !== 'public') {
      approvedNetworkCalls.set(args, { origin: action.network.origin, category: action.network.category });
    }
    return null;
  }
  if (verdict.decision === 'deny') return { content: `Error: ${verdict.reason}` };
  return {
    content:
      `Error: "${action.title}" needs approval, and this non-interactive run cannot ask. ` +
      'Change the global permission level in Settings → Data and privacy → Access before running unattended work.',
  };
}
