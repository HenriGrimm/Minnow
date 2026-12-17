import type { NetworkCategory } from './network-target.mjs';
export type PermissionLevel = 'manual' | 'auto' | 'full';
export type TurnClamp = 'read-only' | 'plans' | 'lead';
export type ActionKind =
  | 'none' | 'read' | 'edit' | 'shell' | 'git' | 'app' | 'network' | 'browser'
  | 'integration' | 'settings' | 'unknown';
export type ActionRisk = 'low' | 'elevated' | 'high';

export interface ActionGrant { key: string; label: string; /** A batch's step grants; holding all of them covers it. */ keys?: string[] }

export interface ClassifiedAction {
  tool: string;
  kind: ActionKind;
  mutates: boolean;
  external: boolean;
  risk: ActionRisk;
  reasons: string[];
  resources: string[];
  planScoped?: boolean;
  clampedShellRead?: boolean;
  floor: boolean;
  /** First path outside the workspace, for tools that name one. */
  outsidePath?: string;
  title: string;
  detail: string;
  grant: ActionGrant | null;
  /** Where a URL fetched from this computer leads (fetch_web_content, rag_web_content). */
  network?: { origin: string; hostname: string; category: NetworkCategory };
}

export interface PermissionDecision { decision: 'allow' | 'ask' | 'deny'; reason: string }

export const PERMISSION_LEVELS: readonly PermissionLevel[];
export const DEFAULT_PERMISSION_LEVEL: PermissionLevel;
export const PERMISSION_LEVEL_META: Readonly<Record<PermissionLevel, { label: string; description: string; icon: string }>>;
export const TURN_CLAMPS: readonly TurnClamp[];

export function isPermissionLevel(value: unknown): value is PermissionLevel;
export function grantKeysFor(action: ClassifiedAction | null | undefined): string[];
export function normalizePermissionLevel(value: unknown, fallback?: PermissionLevel): PermissionLevel;
export function minPermissionLevel(...levels: unknown[]): PermissionLevel;
export function normalizeTurnClamp(value: unknown): TurnClamp | null;
export function permissionLevelPromptLine(level: unknown): string;
export function turnClampPromptLine(clamp: unknown): string;
export function permissionPromptBlock(level: unknown, clamp: unknown): string;
/** A folder added to the workspace. `shared`: a worktree chat edits its live copy. */
export interface PermissionFolder { id: string; path: string; name?: string; shared?: boolean }
export const SHARED_FOLDER_REASON: string;
export function resolveActionPath(
  userPath: string, workspaceRoot: string, homeDir?: string, folders?: readonly PermissionFolder[],
): string;
export function splitShellSegments(command: string): Array<{ text: string; pipe: boolean }>;
export function classifyShellCommand(
  command: string,
  options?: { workspaceRoot?: string; workspaceRoots?: string[]; sharedRoots?: string[]; cwd?: string; homeDir?: string; minnowHome?: string; envDirs?: Record<string, string>; ownPorts?: number[] },
): { readOnly: boolean; risk: ActionRisk; reasons: string[]; external: boolean; floor: boolean; prefix: string };
export function classifyToolCall(
  name: string,
  args?: Record<string, unknown>,
  options?: { workspaceRoots?: string[]; workspaceFolders?: readonly PermissionFolder[]; homeDir?: string; minnowHome?: string; envDirs?: Record<string, string>; ownPorts?: number[]; networkTargets?: Record<string, NetworkCategory>; toolHint?: 'read' | 'write' | 'destructive' | null },
): ClassifiedAction;
export function isFloorFilePath(absPath: string, homes?: { homeDir?: string; minnowHome?: string }): boolean;
export function decidePermission(
  level: PermissionLevel,
  action: ClassifiedAction,
  context?: { grants?: Array<string | { key: string }>; clamp?: TurnClamp | null },
): PermissionDecision;
