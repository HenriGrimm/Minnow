import { homedir } from 'node:os';
import { getMinnowHome } from '../config/home.js';
import { ownListeningPorts, shellEnvDirs } from '../security/permission-env.js';
import { blockPlanModeWrite } from '../tools/plan-write-guard.js';
import { isParallelSafeTool } from '../runner/parallel-tool-policy.js';
import { leadNames } from './lead-catalog.js';
import { ChatContractError } from './contracts.js';
import {
  classifyToolCall,
  decidePermission,
  minPermissionLevel,
  normalizePermissionLevel,
  normalizeTurnClamp,
} from '../../src/lib/permissions.mjs';

export const CHAT_POLICY_VERSION = 1;

const policies = new WeakSet();
const MODES = new Set(['general', 'build', 'plan', 'debug', 'orchestrate', 'onboarding']);
const PERMISSIONS = ['off', 'ask', 'full'];
const WRITE_SCOPES = ['none', 'plans', 'workspace', 'full'];
const SHELL_SCOPES = ['off', 'prefer', 'require'];
const EFFECTS = new Set(['read', 'file-write', 'git-write', 'shell', 'external-write', 'unknown']);
const CAPABILITIES = new Set(['chat.read', 'chat.send', 'chat.stop', 'agent.spawn', 'request.respond', 'execution.host']);
const POLICY_KEYS = new Set(['version', 'modeId', 'permissionLevel', 'turnClamp', 'toolPermissions', 'toolEffects', 'workspaceIds', 'filesystemAccess', 'fileWriteScope', 'shellSandboxMode', 'capabilities']);
// Narrowest last: a Lead may also coordinate chats, /plan only writes plans, /ask changes nothing.
const CLAMP_RANK = [null, 'lead', 'plans', 'read-only'];
const FILE_WRITES = new Set(['save_file', 'make_directory', 'append_file', 'insert_at_line', 'replace_text_in_file', 'apply_patch', 'delete_path', 'move_file', 'copy_file', 'create_pdf', 'create_spreadsheet', 'create_word_document']);
const GIT_WRITES = new Set(['git_commit', 'git_add', 'git_checkout', 'git_switch', 'git_reset', 'git_restore', 'git_clean', 'git_merge', 'git_rebase', 'git_cherry_pick', 'git_stash', 'git_push', 'git_tag']);
const SHELL_TOOLS = new Set(['execute_command', 'execute_code']);
const ERROR_CODES = Object.freeze({
  invalid_policy: 'invalid_request', invalid_caller: 'invalid_request',
  untrusted_caller: 'caller_denied', execution_caller_required: 'caller_not_active',
  project_scope_denied: 'workspace_denied', cross_project_denied: 'cross_project_denied',
  capability_denied: 'policy_denied', broader_target_denied: 'policy_denied',
  tool_denied: 'policy_denied', plan_write_denied: 'policy_denied',
  approval_required: 'capability_unavailable', self_target_denied: 'invalid_request',
});

export class ChatPolicyError extends ChatContractError {
  constructor(reason, message, details = {}) {
    const code = ERROR_CODES[reason];
    if (!code) throw new TypeError('Unknown chat policy error reason');
    super(code, message);
    this.name = 'ChatPolicyError';
    this.reason = reason;
    this.details = Object.freeze({ ...details });
  }
}

export function isChatToolDenial(error) {
  return error instanceof ChatPolicyError && (error.reason === 'tool_denied' || error.reason === 'plan_write_denied');
}

function invalid(message) {
  throw new ChatPolicyError('invalid_policy', message);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function identifier(value, field) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(value)) invalid(`${field} must be a stable identifier`);
  return value;
}

function toolName(value) {
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.:-]{0,255}$/.test(value) || ['__proto__', 'prototype', 'constructor'].includes(value)) {
    invalid('Tool permissions require exact tool names, without wildcards');
  }
  return value;
}

function stringSet(value, field, validate) {
  if (!Array.isArray(value)) invalid(`${field} must be an array`);
  return Object.freeze([...new Set(value.map((entry) => validate(entry, field)))].sort());
}

function permissionRecord(value) {
  if (!isRecord(value)) invalid('toolPermissions must be a record');
  const result = Object.create(null);
  for (const [name, permission] of Object.entries(value)) {
    toolName(name);
    if (!PERMISSIONS.includes(permission)) invalid(`Unknown permission for ${name}`);
    result[name] = permission === 'off' ? 'off' : 'full';
  }
  return Object.freeze(result);
}

function effectRecord(value) {
  if (!isRecord(value)) invalid('toolEffects must be a record');
  const result = Object.create(null);
  for (const [name, effect] of Object.entries(value)) {
    toolName(name);
    if (!EFFECTS.has(effect)) invalid(`Unknown tool effect for ${name}`);
    result[name] = effect;
  }
  return Object.freeze(result);
}

function normalizeMode(value) {
  if (value === 'super-plan') return 'plan';
  if (value === 'desktop' || value === 'email') return 'general';
  if (!MODES.has(value)) invalid('A known effective mode is required');
  return value;
}

/**
 * Server adapters construct this from settings and the tool catalog, never tool
 * arguments. `toolPermissions` is availability only ('off' = unavailable); the
 * system-wide `permissionLevel` decides per call whether the user is asked.
 */
export function createChatPolicy(input) {
  if (!isRecord(input)) invalid('A policy snapshot is required');
  for (const key of Object.keys(input)) if (!POLICY_KEYS.has(key)) invalid(`Unknown policy field: ${key}`);
  if (input.version !== undefined && input.version !== CHAT_POLICY_VERSION) invalid('Unsupported chat policy version');
  const modeId = normalizeMode(input.modeId);
  const filesystemAccess = input.filesystemAccess ?? 'workspace';
  if (!['workspace', 'full'].includes(filesystemAccess)) invalid('Unknown filesystem access');
  const shellSandboxMode = input.shellSandboxMode ?? 'off';
  if (!SHELL_SCOPES.includes(shellSandboxMode)) invalid('Unknown shell sandbox mode');
  let fileWriteScope = input.fileWriteScope ?? 'none';
  if (!WRITE_SCOPES.includes(fileWriteScope)) invalid('Unknown file write scope');
  if (modeId === 'plan' && WRITE_SCOPES.indexOf(fileWriteScope) > WRITE_SCOPES.indexOf('plans')) fileWriteScope = 'plans';
  if (fileWriteScope === 'full' && filesystemAccess !== 'full') invalid('Full file writes require full filesystem access');
  if (input.permissionLevel !== undefined && !['manual', 'auto', 'full'].includes(input.permissionLevel)) invalid('Unknown permission level');
  if (input.turnClamp != null && normalizeTurnClamp(input.turnClamp) === null) invalid('Unknown turn clamp');
  const permissionLevel = normalizePermissionLevel(input.permissionLevel);
  const turnClamp = normalizeTurnClamp(input.turnClamp) ?? (modeId === 'plan' ? 'plans' : null);
  const result = Object.freeze({
    version: CHAT_POLICY_VERSION,
    modeId,
    permissionLevel,
    turnClamp,
    toolPermissions: permissionRecord(input.toolPermissions ?? {}),
    toolEffects: effectRecord(input.toolEffects ?? {}),
    workspaceIds: stringSet(input.workspaceIds ?? [], 'workspaceIds', identifier),
    filesystemAccess,
    fileWriteScope,
    shellSandboxMode,
    capabilities: stringSet(input.capabilities ?? [], 'capabilities', (value) => {
      if (!CAPABILITIES.has(value)) invalid(`Unknown chat capability: ${value}`);
      return value;
    }),
  });
  policies.add(result);
  return result;
}

export function assertChatPolicy(policy) {
  if (!policy || typeof policy !== 'object' || !policies.has(policy)) invalid('Use a server-validated chat policy snapshot');
  return policy;
}

function permission(policy, name) {
  return policy.toolPermissions[name] ?? 'off';
}

/** Existing ordinary profiles captured chat_send before setup retry split out.
 * Honor an explicit saved denial and require the live catalog to offer retry. */
export function withOrdinaryWorktreeRetry(saved, live) {
  const name = 'chat_retry_worktree';
  if (Object.hasOwn(saved.toolPermissions ?? {}, name) ||
      (saved.toolPermissions?.chat_send ?? 'off') === 'off' || permission(live, name) === 'off') return saved;
  return { ...saved, toolPermissions: { ...saved.toolPermissions, [name]: live.toolPermissions[name] },
    toolEffects: { ...saved.toolEffects, [name]: live.toolEffects[name] } };
}

function effect(policy, name) {
  // Built-in effects cannot be weakened by a supplied metadata row.
  if (leadNames.has(name)) return name === 'lead_inspect' ? 'read' : 'git-write';
  if (FILE_WRITES.has(name)) return 'file-write';
  if (GIT_WRITES.has(name)) return 'git-write';
  if (SHELL_TOOLS.has(name)) return 'shell';
  if (isParallelSafeTool(name)) return 'read';
  return policy.toolEffects[name] ?? 'unknown';
}

function intersectionEffect(values) {
  if (values.includes('unknown')) return 'unknown';
  if (values.includes('git-write')) return 'git-write';
  if (values.includes('file-write')) return 'file-write';
  if (values.includes('external-write')) return 'external-write';
  if (values.includes('shell')) return 'shell';
  return 'read';
}

/** Current permission changes can only narrow a captured execution snapshot. */
export function intersectChatPolicies(...inputs) {
  if (!inputs.length) invalid('At least one policy is required');
  const snapshots = inputs.map(assertChatPolicy);
  const first = snapshots[0];
  const toolPermissions = Object.create(null);
  const toolEffects = Object.create(null);
  for (const name of Object.keys(first.toolPermissions)) {
    if (snapshots.some(policy => permission(policy, name) === 'off')) continue;
    toolPermissions[name] = 'full';
    toolEffects[name] = intersectionEffect(snapshots.map((policy) => effect(policy, name)));
  }
  return createChatPolicy({
    modeId: snapshots.some((policy) => policy.modeId === 'plan') ? 'plan' : first.modeId,
    permissionLevel: minPermissionLevel(...snapshots.map((policy) => policy.permissionLevel)),
    turnClamp: CLAMP_RANK[Math.max(...snapshots.map((policy) => CLAMP_RANK.indexOf(policy.turnClamp ?? null)))],
    toolPermissions,
    toolEffects,
    workspaceIds: first.workspaceIds.filter((id) => snapshots.every((policy) => policy.workspaceIds.includes(id))),
    filesystemAccess: snapshots.every((policy) => policy.filesystemAccess === 'full') ? 'full' : 'workspace',
    fileWriteScope: WRITE_SCOPES[Math.min(...snapshots.map((policy) => WRITE_SCOPES.indexOf(policy.fileWriteScope)))],
    shellSandboxMode: SHELL_SCOPES[Math.max(...snapshots.map((policy) => SHELL_SCOPES.indexOf(policy.shellSandboxMode)))],
    capabilities: first.capabilities.filter((name) => snapshots.every((policy) => policy.capabilities.includes(name))),
  });
}

/** Compare actual grants, not a ranking of General/Build/Debug mode labels. */
export function compareChatPolicies(ceiling, target) {
  assertChatPolicy(ceiling);
  assertChatPolicy(target);
  const violations = [];
  for (const name of Object.keys(target.toolPermissions)) {
    if (permission(target, name) === 'off') continue;
    if (permission(ceiling, name) === 'off') violations.push(`tool:${name}`);
    const targetEffect = effect(target, name);
    const ceilingEffect = effect(ceiling, name);
    // Saved integrations may predate read-only annotations. Unknown effects
    // keep the mutating classification and stricter approval/clamp checks.
    const conservativeIntegration = targetEffect === 'unknown' && ceilingEffect === 'read' && /^(?:mcp__|plugin__)/.test(name);
    if (targetEffect !== ceilingEffect && !conservativeIntegration) violations.push(`tool_effect:${name}`);
  }
  for (const id of target.workspaceIds) if (!ceiling.workspaceIds.includes(id)) violations.push(`workspace:${id}`);
  for (const name of target.capabilities) if (!ceiling.capabilities.includes(name)) violations.push(`capability:${name}`);
  if (target.filesystemAccess === 'full' && ceiling.filesystemAccess !== 'full') violations.push('filesystem_access');
  if (minPermissionLevel(target.permissionLevel, ceiling.permissionLevel) !== target.permissionLevel) violations.push('permission_level');
  if (CLAMP_RANK.indexOf(target.turnClamp ?? null) < CLAMP_RANK.indexOf(ceiling.turnClamp ?? null)) violations.push('turn_clamp');
  if (WRITE_SCOPES.indexOf(target.fileWriteScope) > WRITE_SCOPES.indexOf(ceiling.fileWriteScope)) violations.push('file_write_scope');
  if (SHELL_SCOPES.indexOf(target.shellSandboxMode) < SHELL_SCOPES.indexOf(ceiling.shellSandboxMode)) violations.push('shell_sandbox');
  return Object.freeze({ allowed: violations.length === 0, violations: Object.freeze(violations) });
}

/** The same policy for a sender with a lower permission level. */
export function capChatPermissionLevel(policy, permissionLevel) {
  if (permissionLevel === 'full') return policy;
  return intersectChatPolicies(policy, createChatPolicy({ ...policy, permissionLevel, filesystemAccess: 'workspace',
    fileWriteScope: policy.fileWriteScope === 'full' ? 'workspace' : policy.fileWriteScope }));
}

export function assertChatPolicyWithinCeiling(target, ceiling) {
  const result = compareChatPolicies(ceiling, target);
  if (!result.allowed) throw new ChatPolicyError('broader_target_denied', 'The target execution has broader permissions than its caller', { violations: result.violations });
  return target;
}

/**
 * The hard filesystem limit for a turn's tool dispatcher, or undefined when an
 * approved call may reach outside the project. Below Full access the policy's
 * `workspace` value only means "ask first": treating it as a hard limit made the
 * approval card's answer useless. It stays hard where asking can't lift it: a
 * delegated chat in its own checkout, and a policy narrowed under Full access.
 */
export function chatFilesystemCeiling(policy, { isolated = false } = {}) {
  if (policy.filesystemAccess === 'full') return 'full';
  return isolated || policy.permissionLevel === 'full' ? 'workspace' : undefined;
}

/** MCP/plugin annotation hint derived from the catalog effect row. */
function toolHint(policy, name) {
  const value = policy.toolEffects[name];
  if (value === 'read') return 'read';
  if (value === 'external-write') return 'write';
  return null;
}

/**
 * Classify one call against the effective policy (exported for approval
 * presentation, so the card shows the same headline the gate decided on).
 */
export function classifyChatToolCall(policy, name, args = {}, options = {}) {
  assertChatPolicy(policy);
  const roots = [options.workspaceRoot].filter((r) => typeof r === 'string' && r);
  return classifyToolCall(name, args, {
    workspaceRoots: roots,
    workspaceFolders: options.workspaceFolders,
    // The floor (encryption key, secret stores) is matched against the real homes.
    homeDir: options.homeDir ?? homedir(),
    minnowHome: options.minnowHome ?? getMinnowHome(),
    envDirs: options.envDirs ?? shellEnvDirs(),
    ownPorts: options.ownPorts ?? ownListeningPorts(),
    networkTargets: options.networkTargets,
    toolHint: toolHint(policy, name),
  });
}

/**
 * Check immediately before dispatch. Filesystem canonicalization and ownership
 * fencing remain the execution host's responsibilities. An absent current
 * policy is an error, so a saved grant cannot silently bypass revocation.
 *
 * options.grants are the chat's "Allow for this chat" keys; options.workspaceRoot
 * and options.workspaceFolders let the classifier tell in-project from outside-project paths.
 */
export function assertChatToolAllowed(capturedPolicy, name, args = {}, options = {}) {
  toolName(name);
  if (!isRecord(args)) invalid('Tool arguments must be a record');
  const policy = intersectChatPolicies(capturedPolicy, options.currentPolicy);
  const available = permission(policy, name);
  if (available === 'off') throw new ChatPolicyError('tool_denied', `Tool ${name} is not allowed by the effective chat policy`, { toolName: name });
  const toolEffect = effect(policy, name);
  if (leadNames.has(name) && (policy.turnClamp !== 'lead' || permission(policy, 'git_status') === 'off'
      || name !== 'lead_inspect' && permission(policy, 'git_commit') === 'off'
      || name === 'lead_pr' && permission(policy, 'execute_command') === 'off')) {
    throw new ChatPolicyError('tool_denied', 'Repository management requires the current workspace Lead and Git access');
  }
  if (policy.fileWriteScope === 'none' && ['file-write', 'git-write', 'unknown'].includes(toolEffect)) {
    throw new ChatPolicyError('tool_denied', `Tool ${name} exceeds this chat's file write scope`, { toolName: name });
  }
  if (policy.fileWriteScope === 'plans') {
    if (toolEffect === 'git-write' || (toolEffect === 'unknown' && /^(?:mcp__|plugin__)/.test(name)) ||
        (toolEffect === 'file-write' && !FILE_WRITES.has(name))) {
      throw new ChatPolicyError('tool_denied', `Tool ${name} cannot be constrained to the chat's plan write scope`, { toolName: name });
    }
    const blocked = blockPlanModeWrite('plan', name, args);
    if (blocked) throw new ChatPolicyError('plan_write_denied', blocked, { toolName: name });
  }
  const action = classifyChatToolCall(policy, name, args, options);
  const verdict = decidePermission(policy.permissionLevel, action, { grants: options.grants ?? [], clamp: policy.turnClamp });
  if (verdict.decision === 'deny') {
    throw new ChatPolicyError('tool_denied', verdict.reason, { toolName: name });
  }
  // A watch authorizes coordination, not integration. Even in Full, only
  // the host's exact approval for this invocation can release a wake write.
  const ask = verdict.decision === 'ask' || (options.leadUpdate === true && leadNames.has(name) && action.mutates);
  if (ask && options.approvalGranted !== true) {
    throw new ChatPolicyError('approval_required', `${action.title} needs approval`, { toolName: name, title: action.title });
  }
  return Object.freeze({ toolName: name, permission: ask ? 'ask' : 'full', action, policy });
}
