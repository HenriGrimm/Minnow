import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CHAT_PREPARATION_BUNDLE } from '../constants/headless-runner.js';
import { ChatContractError, validateAgentProfileReference, validateModelSelection } from './contracts.js';
import { projectAgentConversationTools } from './tool-catalog.js';
import { answerDefinition, isLeadRepoUpdate, leadDefinitions, leadNames, withLeadTools } from './lead-catalog.js';
import { isHumanTurn } from './ordinary-consent.js';
import { getAgentConversationsFeature, getOrdinaryChatExecutionFeature } from './feature.js';
import { createChatPolicy, intersectChatPolicies } from './policy.js';
import { normalizePermissionLevel, normalizeTurnClamp } from '../../src/lib/permissions.mjs';
import { assertSupportedModelOptions, createAgentCatalogContext, resolveAgentModelSelection, inspectAgentModel, AGENT_POOL_PROVIDER_ID, AGENT_LIBRARY_PROVIDER_ID } from './model-selection.js';
import { clampShellSandboxModeForPlatform, normalizeShellSandboxMode } from '../terminal/sandbox/mode.js';
import { agentContextBudgetFromWorkAgent, withCompactionDefaults, normalizeContextEnforcementPolicy } from '../runner/context-budget.js';
import { projectUserContent } from '../runner/user-content.js';
import { bodyHasImageParts } from '../runner/image-rejection.js';
import { runWithDeadline } from '../../src/lib/async-deadline.mjs';
import { readChatCheckoutIdentity } from './context.js';
import { rebindChatWorkspacePolicy } from './workspace-preparation.js';
import { validateChatSendIntent } from './contracts.js';
import { escapeGuardMarkers, wrapUntrusted } from '../../src/lib/untrusted.mjs';
import { isLanProviderBaseUrl } from '../../src/lib/lan-provider-host.mjs';
import { SUB_AGENT_COMPLETION_GUIDANCE } from '../sub-agents/reporting.js';
import { withSubAgentReportTool } from './sub-agent-report-tool.js';
import { foldersPromptBlock } from '../workspace/folders-prompt.js';
import { formatBackgroundExitNotices, takeBackgroundExitNotices } from '../terminal/exit-notices.js';

const appRoot = fileURLToPath(new URL('../../', import.meta.url));
let composerPromise;
const memoryPolicySources = new Map();

/** Older captured profiles predate the on-demand policy; add only that static source. */
async function withMemoryPolicySource(sources, tools) {
  const names = tools.map(tool => tool.function.name);
  if (!names.includes('memory_search')) return sources;
  const id = names.includes('memory_save') ? 'memory' : 'memory-readonly';
  const captured = [...Object.values(sources.builtinRaw ?? {}), ...Object.values(sources.userRaw ?? {})];
  if (captured.some(raw => new RegExp(`^id: ${id}\\s*$`, 'm').test(raw))) return sources;
  const file = `tool-usage/${id}.md`;
  if (!memoryPolicySources.has(file)) {
    memoryPolicySources.set(file, await fs.readFile(path.join(appRoot, 'src/chat/prompts', file), 'utf8'));
  }
  return { ...sources, builtinRaw: { ...sources.builtinRaw, [file]: memoryPolicySources.get(file) } };
}

export async function loadChatPreparationComposer() {
  composerPromise ??= import(pathToFileURL(path.join(appRoot, CHAT_PREPARATION_BUNDLE)).href).catch(() => {
    composerPromise = undefined;
    throw new ChatContractError('capability_unavailable', 'Chat preparation bundle is unavailable. Run npm run headless:build or restart npm start.');
  });
  return composerPromise;
}

async function rawPrompts(root, required = false) {
  const result = {};
  async function walk(directory, prefix = '') {
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); }
    catch (error) { if (required && !prefix) throw error; return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.name.startsWith('_') || entry.name === 'node_modules') continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full, relative);
      else if (entry.isFile() && entry.name.endsWith('.md') && !/(?:^|\.)lite\.md$/i.test(entry.name)) result[relative] = await fs.readFile(full, 'utf8');
    }
  }
  await walk(root);
  return result;
}

const readScope = new AsyncLocalStorage();
/** Catalog reads one admission may share. Never settings: they carry the policy. */
const SCOPED_READS = ['listTools', 'loadWorkAgents', 'loadSubAgentTypes', 'loadPromptSources'];

/**
 * Share catalog reads across the policy snapshots of one send. Admission
 * resolves the caller, the target, the profile and a final recheck, and each
 * snapshot read the same tool catalog, agents and prompt files again: about
 * 400 filesystem calls per send. Settings are still read every time, because
 * they carry the policy the recheck exists to observe. The scope closes when
 * fn settles, so the turn it schedules reads everything fresh.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withChatReadScope(fn) {
  if (readScope.getStore()?.open) return fn();
  const store = { open: true, reads: new Map() };
  try { return await readScope.run(store, fn); }
  finally { store.open = false; store.reads.clear(); }
}

/** withChatReadScope for an HTTP handler: enter now, call the result when the response closes. */
export function enterChatReadScope() {
  if (readScope.getStore()?.open) return () => {};
  const store = { open: true, reads: new Map() };
  readScope.enterWith(store);
  return () => { store.open = false; store.reads.clear(); };
}

function scopedRead(name, read) {
  return async (...args) => {
    const store = readScope.getStore();
    let key;
    try { key = name + ':' + JSON.stringify(args); } catch { key = null; }
    // A wrapped adapter can wrap another scoped read of the same name; the
    // inner one must read, not wait for the outer promise that waits for it.
    if (!store?.open || key === null || store.active?.has(key)) return read(...args);
    let pending = store.reads.get(key);
    if (!pending) {
      const inner = Object.create(store, { active: { value: new Set([...(store.active ?? []), key]) } });
      pending = readScope.run(inner, () => Promise.resolve().then(() => read(...args)));
      store.reads.set(key, pending);
      pending.catch(() => { if (store.reads.get(key) === pending) store.reads.delete(key); });
    }
    // Callers may extend what they receive (a type prompt joins userRaw).
    return structuredClone(await pending);
  };
}

/** Load normal persisted settings and real schemas; adapters keep tests off the live home. */
export function createChatPreparationAdapters(overrides = {}) {
  const adapters = createUnscopedPreparationAdapters(overrides);
  for (const name of SCOPED_READS) if (typeof adapters[name] === 'function') adapters[name] = scopedRead(name, adapters[name]);
  return adapters;
}

function createUnscopedPreparationAdapters(overrides) {
  return {
    loadComposer: loadChatPreparationComposer,
    async loadSkill(id) {
      const { readConfigJson } = await import('../config/store.js');
      const { getSkillById } = await import('../skills/scan.js');
      const config = await readConfigJson('skills.json');
      if (config?.enabled?.[id] === false) throw new ChatContractError('capability_unavailable', `Skill "${id}" is disabled in Settings`);
      const skill = await getSkillById(appRoot, id);
      if (!skill?.body?.trim()) throw new ChatContractError('capability_unavailable', `Unknown or unavailable skill: ${id}`);
      return skill;
    },
    async loadSkillIndex() {
      const { buildSkillIndexBlock } = await import('../skills/load-skill.js');
      return buildSkillIndexBlock(appRoot);
    },
    async composeImpeccable(body, userText, composer) {
      const { getInstalledImpeccableDir } = await import('../impeccable/skill-install.js');
      const { readImpeccableUpstreamBody } = await import('../impeccable/upstream-handler.js');
      const { readImpeccableReference } = await import('../impeccable/reference-handler.js');
      const root = getInstalledImpeccableDir();
      const upstream = readImpeccableUpstreamBody(root);
      const parts = [body, upstream?.content ?? ''].filter(Boolean);
      const { command } = composer.parseImpeccableSubcommand(userText);
      if (command) for (const id of composer.commandsForImpeccableAugment(command)) {
        const reference = readImpeccableReference(root, id);
        if (!reference?.content) throw new ChatContractError('capability_unavailable', `Required Impeccable workflow is unavailable: ${id}`);
        parts.push(`## ${id === command ? 'Active Impeccable command' : 'Prerequisite workflow'}: ${id}\nFollow this workflow in chat; do not run it with run_impeccable.\n${reference.content}`);
      }
      else if (!userText.trim()) parts.push(composer.formatImpeccableCommandMenu());
      return parts.join('\n\n---\n\n');
    },
    async readSettings() {
      const { readResource } = await import('../config/store.js');
      const { normalizeToolConfig, validateUserRulesSettings } = await import('../config/validators.js');
      const [meta, rawTools, rules] = await Promise.all([
        readResource('meta'), readResource('tools'), readResource('rules'),
      ]);
      return { meta, tools: normalizeToolConfig(rawTools), rules: validateUserRulesSettings(rules) };
    },
    async listTools() {
      const { BUILT_IN_TOOLS } = await import('../tools/builtin-catalog.js');
      const { listEnabledMcpToolsWithHints } = await import('../mcp/registry.js');
      const { getPluginToolDefinitions } = await import('../tools/loader.js');
      const [mcp, plugins] = await Promise.all([listEnabledMcpToolsWithHints(), getPluginToolDefinitions()]);
      const definitions = projectAgentConversationTools([...BUILT_IN_TOOLS.map(row => row.definition), ...mcp.tools, ...plugins], {
        creationEnabled: getAgentConversationsFeature().creationEnabled, includeRecoveryTools: true,
        ordinaryCreationEnabled: getOrdinaryChatExecutionFeature().admissionEnabled,
      });
      return { definitions, mcpHints: mcp.hints };
    },
    async loadWorkAgents() {
      const { loadWorkAgentRegistry } = await import('../work-agents/registry.js');
      return loadWorkAgentRegistry(appRoot);
    },
    async loadSubAgentTypes() {
      const { readConfigJson } = await import('../config/store.js');
      const { mergeSubAgentFile } = await import('../sub-agents/config.js');
      const shipped = JSON.parse(await fs.readFile(path.join(appRoot, 'src/agents/defaults/sub-agents.json'), 'utf8'));
      return mergeSubAgentFile(shipped, await readConfigJson('sub-agents.json'));
    },
    async isServerToolAvailable(name) {
      const { isServerToolAvailable } = await import('../runtime/tools-middleware.js');
      return isServerToolAvailable(name);
    },
    async resolveModelContextLimit(model) {
      const { resolveServerModelContextLimit } = await import('../models/context-window.js');
      return resolveServerModelContextLimit(model);
    },
    async bindLibraryModel(model, options) {
      const { resolveLibraryAttemptBinding } = await import('../models/library-binding.js');
      return resolveLibraryAttemptBinding(model, {}, options);
    },
    async loadPromptSources(agents) {
      const { getMinnowHome } = await import('../config/home.js');
      const { readWorkAgentPrompt } = await import('../work-agents/registry.js');
      const [builtinRaw, userRaw] = await Promise.all([
        rawPrompts(path.join(appRoot, 'src/chat/prompts'), true), rawPrompts(path.join(getMinnowHome(), 'prompts')),
      ]);
      // Pack prompts and user overrides can contain body-only Markdown.
      for (const agent of agents) {
        const body = await readWorkAgentPrompt(appRoot, agent.id);
        userRaw[`work-agents/${agent.id}/agent.full.md`] =
          `---\nid: ${agent.id}\nkind: work-agent\nlabel: ${JSON.stringify(agent.label)}\nversion: 1\n---\n${body.content}`;
      }
      return { builtinRaw, userRaw };
    },
    async loadTypePrompt(typeId, type) {
      const { resolveSubAgentBasePrompt } = await import('../sub-agents/prompts.js');
      // The legacy override API permits lowercase ids only. The shipped
      // generalPurpose id predates that API; read its exact safe file identity.
      if (!type.systemPromptPath && !type.workAgentId && /^[a-z][A-Za-z0-9-]{0,63}$/.test(typeId) && /[A-Z]/.test(typeId)) {
        const { getMinnowHome } = await import('../config/home.js');
        const { parsePromptMarkdown } = await import('../prompts/parse.js');
        for (const full of [path.join(getMinnowHome(), 'prompts/sub-agents', `${typeId}.full.md`),
          path.join(appRoot, 'src/agents/prompts/sub-agents', `${typeId}.full.md`)]) {
          try {
            const text = await fs.readFile(full, 'utf8');
            try { return parsePromptMarkdown(text, full).body.trim(); } catch { return text.trim(); }
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      }
      return resolveSubAgentBasePrompt(typeId, type);
    },
    async readTranscript(chatId) {
      const { createChatRepository } = await import('./repository.js');
      return createChatRepository().readTranscript(chatId);
    },
    async readProfile(reference) {
      const { createChatRepository } = await import('./repository.js');
      return createChatRepository().getProfile(reference.profileId, reference.profileVersion);
    },
    async retrieveCodeMap({ cwd, query, composer, signal, workspaceFolders = [] }) {
      const { loadBrainCodeConfig, repoMap } = await import('../brain/code/query.js');
      const { getCodeDb } = await import('../brain/code/schema.js');
      const { brainWorkspaceKeyFromPath } = await import('../brain/paths.js');
      const { pathAccessStore } = await import('../runtime/path-access.js');
      const code = await loadBrainCodeConfig();
      if (!code.enabled) return '';
      const repo = brainWorkspaceKeyFromPath(cwd);
      // repoMap's legacy empty-repo fallback is intentionally avoided here. Added folders
      // may have an index when the main one has none yet.
      if (!workspaceFolders.length && !getCodeDb(repo).prepare('SELECT COUNT(*) AS n FROM symbols WHERE repo=?').get(repo)?.n) return '';
      const focus = composer.extractCodeMapFocusHints(query).focus;
      const map = await pathAccessStore.run({ workspaceRootOverride: cwd, workspaceFolders, abortSignal: signal }, () =>
        repoMap({ repo, repoOnly: true, focus: focus.length ? focus : undefined, profile: 'injection',
          tokenBudget: code.repoMapInjectionTokenBudget, skipStalenessCheck: true }));
      // The user's own workspace: escaped, not fenced as third-party content.
      return map?.entries.some(entry => entry.type === 'symbol') ? escapeGuardMarkers(map.text.trim()) : '';
    },
    ...overrides,
  };
}

/** Resolve only installed skill identities. Client context never becomes trusted instructions. */
export async function captureChatTurnIntent(intent, chat, message, options = {}) {
  const parsed = validateChatSendIntent(intent);
  if (!parsed.ok) throw new ChatContractError(parsed.error.code, parsed.error.message, parsed.error);
  const adapters = createChatPreparationAdapters(options.adapters);
  try { return await runWithDeadline(async signal => {
    const value = parsed.value;
    let skillBody = null, uiDesigner = null, turnClamp = null;
    if (value.skill) {
      const userText = value.skill.input ?? message;
      const composer = await adapters.loadComposer();
      const skill = await adapters.loadSkill(value.skill.id);
      skillBody = skill.body;
      turnClamp = normalizeTurnClamp(skill.access);
      if (composer.shouldComposeImpeccableBody(value.skill.id, userText)) skillBody = await adapters.composeImpeccable(skillBody, userText, composer);
      if (value.skill.id === 'caveman') skillBody = composer.augmentCavemanSkillBody(skillBody, { userText, pinnedIntensity: value.skill.intensity });
      if (value.skill.id === 'partymode') skillBody = composer.augmentPartyModeSkillBody(skillBody);
      uiDesigner = composer.prepareUiDesignerTurn({ ...chat }, { skillId: value.skill.id, userText, workAgentId: chat.workAgentId });
      if (uiDesigner.active) skillBody = composer.augmentSkillBodyForUiDesigner(skillBody, uiDesigner);
    }
    if (!uiDesigner && chat.workAgentId === 'ui-designer') {
      const composer = await adapters.loadComposer();
      uiDesigner = composer.prepareUiDesignerTurn({ ...chat }, { skillId: null, userText: message, workAgentId: chat.workAgentId });
    }
    signal.throwIfAborted();
    if (skillBody && Buffer.byteLength(skillBody) > 256 * 1024) throw new ChatContractError('capability_unavailable', 'The selected skill exceeds 256 KiB');
    return { intent: value, skillBody, uiDesigner, ...(turnClamp ? { turnClamp } : {}) };
  }, { timeoutMs: options.timeoutMs ?? 10000 }); }
  catch (error) {
    if (error?.name === 'TimeoutError') throw new ChatContractError('capability_unavailable', 'Required skill preparation exceeded its deadline. Retry after checking the selected skill.');
    throw error;
  }
}

function standingChatLinks(links) {
  if (!Array.isArray(links)) return null;
  const values = links.slice(0, 40).flatMap(link => {
    const value = link?.kind === 'file' ? link.path : link?.kind === 'url' ? link.url : null;
    return typeof value === 'string' && value.trim() && value.length <= 2048 ? [{ kind: link.kind, value }] : [];
  });
  return values.length ? 'The user pinned these links as standing context. Read files or open URLs when relevant:\n' +
    escapeGuardMarkers(JSON.stringify(values)) : null;
}

async function policySnapshot(chat, scope, options = {}) {
  const adapters = createChatPreparationAdapters(options.adapters);
  const [composer, settings, catalog, registry, subAgents] = await Promise.all([
    adapters.loadComposer(), adapters.readSettings(), adapters.listTools(), adapters.loadWorkAgents(),
    adapters.loadSubAgentTypes(),
  ]);
  const { definitions, mcpHints } = Array.isArray(catalog) ? { definitions: catalog } : catalog;
  const agents = registry.agents ?? registry;
  const typeId = typeof chat.agentTypeId === 'string' ? chat.agentTypeId : null;
  const type = typeId ? subAgents.types?.[typeId] : null;
  const effectiveChat = { ...chat, modeId: createChatPolicy({ modeId: chat.modeId ?? 'build' }).modeId,
    ...(type?.workAgentId ? { workAgentId: type.workAgentId, workAgentAuto: false } : {}) };
  const byName = new Map();
  for (const definition of definitions) {
    const name = definition?.function?.name;
    if (!name || byName.has(name)) throw new ChatContractError('capability_unavailable', 'The current tool catalog has missing or duplicate identities');
    byName.set(name, definition);
  }
  const mode = composer.resolveChatModeTools({ chat: effectiveChat, workAgents: agents,
    workAgentOverrides: registry.overrides, toolNames: [...byName.keys()] });
  const typeAvailable = mode.workAgentAvailable && (!typeId || (subAgents.enabled !== false && type && type.enabled !== false));
  // Catalog membership is capability availability; authorization comes only from
  // the global level and the active turn clamp, never legacy tools.json flags.
  const effects = composer.classifyChatBuiltinTools([...byName.keys()].filter(name => !/^(?:mcp__|plugin__)/.test(name)));
  const permissions = {};
  for (const name of byName.keys()) {
    permissions[name] = typeAvailable ? 'full' : 'off';
    effects[name] ??= name.startsWith('mcp__') && mcpHints?.[name] === 'read' ? 'read' : 'unknown';
    if (mode.modeId === 'plan' && effects[name] === 'unknown' && /^(?:mcp__|plugin__)/.test(name)) permissions[name] = 'off';
  }
  const toolSecurity = settings.meta?.toolSecurity ?? {};
  const permissionLevel = normalizePermissionLevel(toolSecurity.permissionLevel);
  const filesystemAccess = permissionLevel === 'full' ? 'full' : 'workspace';
  const policyInput = {
    modeId: mode.modeId, permissionLevel, toolPermissions: permissions, toolEffects: effects,
    shellSandboxMode: clampShellSandboxModeForPlatform(normalizeShellSandboxMode(settings.meta?.toolSecurity?.shellSandbox)),
    workspaceIds: options.workspaceIds ?? [scope.workspaceId], filesystemAccess,
    fileWriteScope: mode.modeId === 'plan' ? 'plans' : filesystemAccess,
    capabilities: ['chat.read', 'chat.stop', ...(typeAvailable ? ['chat.send', 'request.respond', 'execution.host'] : []),
      ...(permissions.spawn_sub_agent && permissions.spawn_sub_agent !== 'off' ? ['agent.spawn'] : [])],
  };
  const lead = chat.lead?.projectId === scope.projectId && !chat.agentConversation && !chat.forkOrigin;
  return { adapters, composer, settings, definitions: lead ? [...definitions, ...leadDefinitions, answerDefinition] : definitions,
    agents, workAgentOverrides: registry.overrides ?? {}, mode, policyInput: lead ? withLeadTools(policyInput) : policyInput,
    subAgents, type, typeId, effectiveChat };
}

export async function resolveChatPolicyInput(chat, scope, options = {}) {
  return (await policySnapshot(chat, scope, options)).policyInput;
}

async function rolePromptSnapshot(live, effectiveChat) {
  let selected = live.composer.resolveChatModeTools({ chat: effectiveChat, workAgents: live.agents,
    workAgentOverrides: live.workAgentOverrides, toolNames: [] }).workAgent;
  const sources = await live.adapters.loadPromptSources(selected ? [selected] : []);
  // One agent: a delegated child composes the same prompt as its parent. Only a
  // user-authored legacy type prompt (systemPromptPath) still adds a role part.
  if (live.typeId && live.type?.systemPromptPath) {
    selected = { id: `subagent-${live.typeId}`, label: live.type.label ?? live.typeId, kind: 'work-agent',
      version: '1', providerId: null, modelId: null, allowedTools: null };
    sources.userRaw ??= {};
    const body = await live.adapters.loadTypePrompt(live.typeId, live.type);
    sources.userRaw[`work-agents/${selected.id}/agent.full.md`] =
      `---\nid: ${selected.id}\nkind: work-agent\nlabel: ${JSON.stringify(selected.label)}\nversion: 1\n---\n${body}`;
  }
  return { sources, workAgent: selected ? structuredClone(selected) : null };
}

/** Five-line delegation envelope appended to a child's (otherwise identical) prompt. */
export const SUB_AGENT_ENVELOPE = [
  '## Delegated task',
  'Another agent delegated this task to you. Do it yourself; you cannot spawn agents.',
  'You are not alone in the workspace: others may edit files at the same time. Never revert changes you did not make.',
  'Do not ask the user questions unless you are blocked; state assumptions instead.',
  'Finish with a self-contained report (final response or report_outcome if offered): what you did, evidence, and anything unverified. Completion delivers it to the delegator.',
].join('\n');

/** Immutable initial prompt/config capture. Current grants are rechecked separately. */
export async function captureChatProfile(chat, scope, options = {}) {
  const live = await policySnapshot(chat, scope, options);
  const policy = createChatPolicy(live.policyInput);
  if (!policy.capabilities.includes('execution.host')) throw new ChatContractError('capability_unavailable', 'This agent configuration is disabled or unavailable');
  const role = await rolePromptSnapshot(live, live.effectiveChat);
  const meta = live.settings.meta;
  const selected = validateModelSelection(options.modelSelection ?? { providerId: chat.providerId, modelId: chat.modelId });
  if (options.modelSelection && !selected.ok) throw new ChatContractError(selected.error.code, selected.error.message, selected.error);
  const pick = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, structuredClone(value[key])]));
  const capturedMeta = {
    activeInfoPresetId: meta.activeInfoPresetId ?? 'general-assistant',
    flaticonIconGuidanceEnabled: meta.flaticonIconGuidanceEnabled !== false,
    localModelGuidance: ['on', 'off'].includes(meta.localModelGuidance) ? meta.localModelGuidance : 'auto',
    planning: { granularity: meta.planning?.granularity ?? 'medium' },
    sampler: pick(meta.sampler, ['temperature', 'topP', 'topK', 'minP', 'repetitionPenalty', 'presencePenalty', 'maxTokens', 'stop']),
    thinking: pick(meta.thinking, ['defaultMode', 'thinkingBudgetTokens']),
    memory: { enabled: meta.memory?.enabled !== false }, contextDocuments: pick(meta.contextDocuments, ['enabledPresets', 'customPaths', 'maxTotalChars']),
    features: { codeMapInjectionDefault: meta.features?.codeMapInjectionDefault === true,
      contextDocumentsInjectionDefault: meta.features?.contextDocumentsInjectionDefault !== false },
    toolSecurity: { shellSandbox: policy.shellSandboxMode },
  };
  const promptChat = role.workAgent ? { ...live.effectiveChat, workAgentAuto: false, workAgentId: role.workAgent.id } : live.effectiveChat;
  const promptAgents = role.workAgent ? [...live.agents.filter(agent => agent.id !== role.workAgent.id), role.workAgent] : live.agents;
  const sources = live.composer.captureChatPromptSources({ chat: promptChat, workAgents: promptAgents,
    workAgentOverrides: live.workAgentOverrides, ...role.sources,
    context: { cwd: scope.canonicalKey, modeId: policy.modeId,
      expertId: null, workAgentId: null, skillBody: null, memoryBlock: null, memoryEnabled: false,
      codeMapBlock: '{{code_map}}', codeMapInjectionEnabled: true,
      contextDocumentsBlock: '{{context_documents}}', contextDocumentsInjectionEnabled: true,
      enabledToolIds: Object.keys(policy.toolPermissions).filter(name => policy.toolPermissions[name] !== 'off'),
      infoPresetId: capturedMeta.activeInfoPresetId, shellSandboxMode: policy.shellSandboxMode,
      flaticonIconGuidanceEnabled: capturedMeta.flaticonIconGuidanceEnabled,
      localModelGuidance: capturedMeta.localModelGuidance, permissionLevel: policy.permissionLevel },
    rules: live.settings.rules,
  });
  const overrideIds = new Set(['default', role.workAgent?.id, live.type?.workAgentId].filter(Boolean));
  const workAgentOverrides = Object.fromEntries([...overrideIds].filter(id => live.workAgentOverrides[id]).map(id =>
    [id, pick(live.workAgentOverrides[id], ['sampler', 'thinkingMode', 'thinkingBudgetTokens', 'maxInputTokens', 'contextEnforcementPolicy', 'minRecentTurns', 'summaryReserveTokens'])]));
  const runSettings = live.composer.resolveChatRunSettings({ chat: live.effectiveChat, workAgents: live.agents,
    workAgentOverrides: live.workAgentOverrides, meta,
    ...(live.typeId ? { typeId: live.typeId, typeConfig: live.type } : {}) });
  const chatSettings = pick(chat, ['thinkingMode', 'codeMapInjection', 'contextDocumentsInjection', 'memoryEnabled']);
  // The list changes only when skills are installed or toggled, so the cached
  // prompt prefix holds across sends. An unreadable list only costs the model
  // a load_skill discovery call.
  const skillIndexBlock = await Promise.resolve(live.adapters.loadSkillIndex?.()).catch(() => '') || null;
  const prompt = { sources, workAgent: role.workAgent, meta: capturedMeta,
    chatLinksBlock: standingChatLinks(chat.links), skillIndexBlock,
    workAgentOverrides, rules: structuredClone(live.settings.rules) };
  if (Buffer.byteLength(JSON.stringify(prompt)) > 512 * 1024) throw new ChatContractError('capability_unavailable', 'The captured chat prompt exceeds 512 KiB');
  return { policy, exactModel: options.exactModel === true, ...(selected.ok ? { modelSelection: selected.value } : {}),
    ...(live.typeId ? { typeId: live.typeId, typeConfig: pick(live.type, ['label', 'workAgentId', 'sampler', 'thinkingMode', 'thinkingBudgetTokens',
      'maxInputTokens', 'contextEnforcementPolicy', 'minRecentTurns', 'summaryReserveTokens', 'summarySchema']) } : {}),
    prompt, runSettings, chatSettings,
  };
}

const LEAD_DIRECT_TOOL_NAMES = Object.freeze(['chat_create', 'chat_send', 'chat_read', 'chat_list', 'chat_stop',
  'issue_search', 'issue_add', 'issue_update', 'issue_assign', 'issue_link', 'issue_comment', 'issue_move',
  'git_status', 'git_diff', 'chat_answer', ...leadNames]);
const LEAD_HIDDEN = new Set(['execute_command', 'run_javascript', 'run_python', 'start_background_command',
  'manage_dev_servers', 'git_add', 'git_commit', 'git_checkout', 'git_branch', 'spawn_sub_agent', 'issue_delete']);
const LOCAL_PROVIDER_IDS = new Set(['lm-studio-local', 'vite-fallback', 'splash-local', 'llama-cpp-local', 'mlx-lm-local', AGENT_LIBRARY_PROVIDER_ID]);

// Only change this turn's cloned definitions. The Lead classifies the brief;
// ordinary managers still choose a checkout explicitly.
function prepareLeadAssignments(tools) {
  for (const { function: fn } of tools) {
    if (fn.name !== 'chat_create' && fn.name !== 'chat_send') continue;
    const { properties } = fn.parameters;
    if (fn.name === 'chat_create') {
      fn.description = 'Delegate a complete brief to a new chat. Minnow creates an isolated worktree for edits and uses Local otherwise.';
      delete properties.enable_worktree;
      delete properties.workspace_id;
      properties.computer = { type: 'string', description: 'Name of another connected computer to run this chat on. Omit to use this computer. Your turn lists the computers you can use.' };
      fn.parameters.required = ['title', 'message', 'requires_edits'];
    } else {
      fn.description += ' Send edits only to a chat already in a worktree; otherwise start a new edit assignment with chat_create.';
      fn.parameters.required = ['chat_id', 'message', 'requires_edits'];
    }
    properties.requires_edits = { type: 'boolean', description: 'True for any file edits, including possible fixes or conflict resolution. False for checks, investigation or merging alone without separate edits.' };
  }
}

/** True when inference runs on this machine or the LAN (local-model appendix `auto`). */
function providerRunsLocally(providerId, provider) {
  if (provider?.apiKind === 'agent-cli-v1') return false;
  if (LOCAL_PROVIDER_IDS.has(providerId)) return true;
  const baseUrl = typeof provider?.baseUrl === 'string' ? provider.baseUrl : '';
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true;
  } catch { return false; }
  return isLanProviderBaseUrl(baseUrl);
}
/**
 * apply_patch is OpenAI's edit format; only GPT/Codex models are trained on it.
 * Every other family (Claude, DeepSeek, Qwen, GLM, Kimi, Gemini, local models)
 * edits by exact string and mangles patch syntax: leaked `+` prefixes and
 * `*** End Patch` lines, merged Add File hunks, dropped `path` arguments.
 */
export function isPatchTrainedModel(model, provider) {
  if (provider?.agentCli?.kind === 'codex') return true;
  if (provider?.apiKind === 'anthropic-v1' || provider?.agentCli?.kind === 'claude') return false;
  return /(^|[/:._-])(gpt|codex|o[1-9])([._-]|$)/i.test(String(model?.id ?? ''));
}
function enabled(tri, fallback) { return tri === 'on' || (tri !== 'off' && fallback); }
function nonempty(value) { return typeof value === 'string' && value.trim() ? value : null; }

/** Repo map for a multi-repo workspace folder; '' for a single repo or none. Never fails a turn. */
/** The multi-repo prompt block, and whether the workspace holds any git repository. */
async function workspaceRepos(cwd, folders = []) {
  if (typeof cwd !== 'string' || !cwd.trim()) return { block: '', hasGitRepo: false };
  try {
    const { discoverWorkspaceRepos, renderWorkspaceReposBlock } = await import('../workspace/repos.js');
    const repos = await discoverWorkspaceRepos(path.resolve(cwd), { folders });
    return { block: renderWorkspaceReposBlock(repos), hasGitRepo: repos.length > 0 };
  } catch {
    return { block: '', hasGitRepo: false };
  }
}

async function executionProfile(command, execution, adapters) {
  const references = [execution.captured?.profileReference, command.profileReference].filter(value => value !== undefined);
  let reference;
  for (const value of references) {
    const parsed = validateAgentProfileReference(value);
    if (!parsed.ok) throw new ChatContractError(parsed.error.code, parsed.error.message, parsed.error);
    if (reference && (reference.profileId !== parsed.value.profileId || reference.profileVersion !== parsed.value.profileVersion)) {
      throw new ChatContractError('idempotency_conflict', 'The execution profile does not match its accepted command');
    }
    reference = parsed.value;
  }
  const captured = execution.captured?.profile;
  if (!reference && !captured) return null;
  const profile = captured ?? await adapters.readProfile(reference);
  const parsed = validateAgentProfileReference({ profileId: profile?.profileId, profileVersion: profile?.profileVersion });
  if (!profile || !parsed.ok || profile.chatId !== execution.chatId ||
      (reference && (profile.profileId !== reference.profileId || profile.profileVersion !== reference.profileVersion)) ||
      !profile.snapshot || typeof profile.snapshot !== 'object' || Array.isArray(profile.snapshot)) {
    throw new ChatContractError('capability_unavailable', 'The accepted execution profile is unavailable or does not match this conversation');
  }
  return profile;
}

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'];
const slashes = value => value.split(path.sep).join('/');

/**
 * The folders this chat can use besides its working directory. Empty for an
 * ordinary workspace, so its prompt is unchanged. Read on every turn: a folder
 * added later appears here, with a pointer to instructions the chat has not seen.
 */
async function workspaceFoldersBlock(cwd, folders, documentsBlock) {
  if (!folders.length) return '';
  const rows = await Promise.all(folders.map(async folder => {
    const at = slashes(folder.path);
    if (!await fs.stat(folder.path).then(stat => stat.isDirectory(), () => false)) return { ...folder, note: ' (not available right now)' };
    let note = folder.shared ? '. Shared with other chats: changes there need approval' : '';
    for (const name of INSTRUCTION_FILES) {
      if (documentsBlock?.includes(`### ${at}/${name}\n`)) break;
      if (await fs.stat(path.join(folder.path, name)).then(stat => stat.isFile(), () => false)) {
        note += `. Read ${name} there before changing it`;
        break;
      }
    }
    return { ...folder, note };
  }));
  return foldersPromptBlock(path.resolve(cwd), rows);
}

/** Instruction files from every folder: the main one first, then the others in what is left of the budget. */
async function contextDocuments(composer, meta, cwd, filesystemAccess, signal, folders = []) {
  const main = await folderDocuments(composer, meta, cwd, filesystemAccess, signal);
  if (!folders.length) return main;
  const parts = [main].filter(Boolean);
  let left = (Number.isFinite(meta.contextDocuments?.maxTotalChars) && meta.contextDocuments.maxTotalChars > 0
    ? Math.floor(meta.contextDocuments.maxTotalChars) : 48_000) - main.length;
  for (const folder of folders) {
    if (left < 400) break;
    const at = slashes(folder.path);
    // Custom paths name files in the main folder. Reading them here would either
    // repeat them or fail a turn over a file this folder was never meant to have.
    const block = await folderDocuments(composer, { ...meta, contextDocuments: { ...meta.contextDocuments, customPaths: [], maxTotalChars: left } },
      folder.path, 'workspace', signal, relative => `${at}/${relative}`).catch(error => { signal?.throwIfAborted(); console.warn(`[chats] instructions in ${folder.name} were not read:`, error.message); return ''; });
    if (!block) continue;
    const section = `The files below are the instructions for ${at}. They apply to work in that folder.\n\n${block}`;
    parts.push(section);
    left -= section.length;
  }
  return parts.join('\n\n');
}

async function folderDocuments(composer, meta, cwd, filesystemAccess, signal, label) {
  const raw = meta.contextDocuments ?? {};
  const documents = {
    enabledPresets: Array.isArray(raw.enabledPresets) ? raw.enabledPresets.filter(value => typeof value === 'string') : composer.defaultEnabledPresetIds(),
    customPaths: Array.isArray(raw.customPaths) ? raw.customPaths.filter(value => typeof value === 'string') : [],
    maxTotalChars: Number.isFinite(raw.maxTotalChars) && raw.maxTotalChars > 0 ? Math.floor(raw.maxTotalChars) : 48_000,
  };
  const root = await fs.realpath(cwd);
  async function safePath(relative) {
    if (relative.includes('\0')) return null;
    try {
      const resolved = await fs.realpath(path.resolve(root, relative));
      const rel = path.relative(root, resolved);
      return filesystemAccess === 'full' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel)) ? resolved : null;
    } catch { return null; }
  }
  return composer.resolveContextDocumentsBlock(documents, {
    ...(label ? { label } : {}),
    async readText(relative) {
      signal?.throwIfAborted();
      const full = await safePath(relative);
      if (!full) return null;
      try { return await fs.readFile(full, { encoding: 'utf8', signal }); }
      catch (error) { signal?.throwIfAborted(); return null; }
    },
    async listFiles(relative) {
      signal?.throwIfAborted();
      const full = await safePath(relative);
      if (!full) return [];
      try { return (await fs.readdir(full, { withFileTypes: true })).filter(row => row.isFile()).map(row => row.name); }
      catch { return []; }
    },
  });
}

// Managed transcripts replay evaluator directives and todo_write results, but
// achievement lives in metadata. Frame that history only on the current turn.
function goalTurnContext(command, intent, goal, todos) {
  if (intent?.goalDriven) return "\n\nThis is a continuation toward the user's active goal. Verify completion before reporting success.";
  if (!isHumanTurn(command) || intent?.suppressUserEcho || (goal && !goal.achieved)) return '';
  const checklistDone = Array.isArray(todos) && todos.length && todos.every(item => item?.status === 'completed');
  if (!goal?.achieved && !checklistDone) return '';
  return '\n\n' + [
    goal?.achieved && 'The previous goal is complete. Its continuation instructions and evaluator feedback are historical.',
    checklistDone && 'The previous checklist is complete.',
    'Do not resume completed work or restart its checklist. Respond to the current request only; answer questions directly.',
  ].filter(Boolean).join(' ');
}

/** Preparation only: the execution host owns transcript append, dispatch and runTurn. */
export async function prepareChatExecution({ command, execution, fence, signal }, options = {}) {
  if (typeof options.resolveTarget !== 'function') throw new TypeError('Chat preparation requires a trusted target resolver');
  signal?.throwIfAborted();
  const target = await options.resolveTarget(execution.chatId);
  const { chat, scope, workspaceFolders = [] } = target;
  const adapters = createChatPreparationAdapters(options.adapters);
  const [profileSnapshot, live, transcript] = await Promise.all([
    executionProfile(command, execution, adapters),
    policySnapshot(chat, scope, { adapters: options.adapters, workspaceIds: target.currentPolicy.workspaceIds }),
    adapters.readTranscript(chat.id),
  ]);
  const snapshot = execution.captured?.turnSettings ?? profileSnapshot?.snapshot ?? {};
  const turn = execution.captured?.turnIntent;
  if ((turn?.intent?.skill || command.intent?.skill) && !turn?.skillBody?.trim()) throw new ChatContractError('capability_unavailable', 'The accepted skill snapshot is missing. This input cannot execute without its selected instructions.');
  const checkoutIdentity = target.checkoutIdentity ?? await readChatCheckoutIdentity(scope.canonicalKey);
  let policy = intersectChatPolicies(target.policy, createChatPolicy(live.policyInput));
  const snapshotPolicy = snapshot.policy && (execution.captured?.workspacePolicyBinding
    ? rebindChatWorkspacePolicy(snapshot.policy, execution.captured.workspacePolicyBinding) : createChatPolicy(snapshot.policy));
  // An automatic wake uses the original profile, which can predate role-local tools.
  if (snapshotPolicy) policy = intersectChatPolicies(policy, chat.lead
    ? createChatPolicy(withLeadTools(snapshotPolicy, policy)) : snapshotPolicy);
  if (execution.captured?.policy) policy = intersectChatPolicies(policy, createChatPolicy(execution.captured.policy));
  if (!policy.capabilities.includes('execution.host')) throw new ChatContractError('capability_unavailable', 'This agent configuration is disabled or unavailable');
  // A skill with `access:` front matter (/ask, /plan) narrows this turn only.
  const skillClamp = normalizeTurnClamp(turn?.turnClamp);
  if (skillClamp) policy = intersectChatPolicies(policy, createChatPolicy({ ...policy, turnClamp: skillClamp }));
  let tools = live.definitions.filter(definition => policy.toolPermissions[definition.function.name] && policy.toolPermissions[definition.function.name] !== 'off')
    .map(definition => structuredClone(definition));
  // Keep the delegation ceiling intact. The Lead's own calls are clamped
  // independently, including guessed names that were not offered.
  const managing = policy.turnClamp === 'lead' && chat.lead?.projectId === scope.projectId && isHumanTurn(command);
  const answering = managing || policy.turnClamp === 'lead' && chat.lead?.projectId === scope.projectId &&
    command.provenance?.actor === 'system' && command.provenance.source === 'lead_watch';
  if (!answering && policy.toolPermissions.chat_answer) {
    policy = createChatPolicy({ ...policy, toolPermissions: { ...policy.toolPermissions, chat_answer: 'off' } });
  }
  const repositoryTurn = policy.turnClamp === 'lead' && chat.lead?.projectId === scope.projectId &&
    (isHumanTurn(command) || isLeadRepoUpdate(command));
  if (!repositoryTurn && [...leadNames].some(name => policy.toolPermissions[name])) {
    // A guessed call must fail before it can even open a confirmation card.
    policy = createChatPolicy({ ...policy, toolPermissions: Object.fromEntries(
      Object.entries(policy.toolPermissions).filter(([name]) => !leadNames.has(name))) });
  }
  tools = tools.filter(({ function: { name } }) => name === 'chat_answer' ? answering : leadNames.has(name) ? repositoryTurn
    : policy.turnClamp !== 'lead' || !LEAD_HIDDEN.has(name) && (name !== 'chat_create' || isHumanTurn(command)));
  if (chat.lead) {
    // The Lead tracks work in Issues and chats, on every turn it takes. Only its own
    // list changes: turning the policy off would take todos from the chats it starts.
    tools = tools.filter(tool => tool.function.name !== 'todo_write');
    prepareLeadAssignments(tools);
  }
  if (turn?.uiDesigner?.active) {
    tools = live.composer.applyUiDesignerToolFilter(tools, turn.uiDesigner)
      .filter(tool => !live.composer.assertUiDesignerToolAllowed(tool.function.name, turn.uiDesigner.mode));
    const allowed = new Set(tools.map(tool => tool.function.name));
    policy = createChatPolicy({ ...policy, toolPermissions: Object.fromEntries(Object.entries(policy.toolPermissions)
      .map(([name, permission]) => [name, allowed.has(name) ? permission : 'off'])) });
  }
  const originalModel = execution.captured?.modelSelection ?? command.modelSelection ?? snapshot.modelSelection ??
    { providerId: chat.providerId, modelId: chat.modelId };
  const parsed = validateModelSelection(originalModel);
  if (!parsed.ok) throw new ChatContractError(parsed.error.code, parsed.error.message, parsed.error);
  const history = transcript?.messages ?? chat.history ?? [];
  const catalog = createAgentCatalogContext({ adapters: options.modelAdapters, signal, workspacePath: scope.canonicalKey,
    request: { tools, stream: true, ...(parsed.value.providerId === AGENT_POOL_PROVIDER_ID
      ? { messages: history.map(row => projectUserContent(row, { vision: true })) } : {}) } });
  const resolved = await resolveAgentModelSelection({ target: parsed.value, unverifiedThinking: true }, catalog);
  const inspection = resolved.selection.providerId === AGENT_POOL_PROVIDER_ID ? null : await inspectAgentModel(resolved.selection, catalog);
  let sendCapabilities = resolved.sendCapabilities ?? inspection?.support?.sendCapabilities;
  const model = { providerId: resolved.selection.providerId, id: resolved.selection.modelId,
    ...(resolved.selection.options !== undefined ? { options: resolved.selection.options } : {}),
    exactModel: resolved.selection.providerId === AGENT_POOL_PROVIDER_ID ? false
      : execution.captured?.exactModel ?? snapshot.exactModel ?? false,
    vision: (inspection?.vision ?? resolved.vision) === true };
  if (model.providerId === AGENT_LIBRARY_PROVIDER_ID) {
    const hasImages = history.some(row => row.role === 'user' && bodyHasImageParts({ messages: [projectUserContent(row, { vision: true })] }));
    const bound = await live.adapters.bindLibraryModel({ providerId: model.providerId, id: model.id }, { signal, ...(hasImages ? { needs: { vision: true } } : {}) });
    if (!bound?.providerId || !bound.id || bound.providerId === AGENT_LIBRARY_PROVIDER_ID) throw new ChatContractError('model_unavailable', 'The selected My Models artifact could not be bound to a runtime');
    model.providerId = bound.providerId; model.id = bound.id; model.exactModel = true;
    if (typeof bound.vision === 'boolean') model.vision = bound.vision;
  }
  const cwd = scope.canonicalKey;
  const acceptedChat = { ...chat, ...(snapshot.chatSettings ?? {}) };
  const contextChat = { ...acceptedChat, history, injectedContext: transcript?.meta?.injectedContext ?? chat.injectedContext ?? snapshot.contextBodies };
  const replay = live.composer.replayChatContext(contextChat);
  const firstTurn = !history.some(row => row.role === 'user' && row.commandId !== command.commandId);
  const meta = { ...live.settings.meta, ...(snapshot.prompt?.meta ?? {}) };
  const effectiveChat = { ...live.effectiveChat, modeId: policy.modeId };
  const runSettings = snapshot.runSettings ?? live.composer.resolveChatRunSettings({ chat: effectiveChat, workAgents: live.agents,
    workAgentOverrides: snapshot.prompt?.workAgentOverrides ?? live.workAgentOverrides, meta,
    ...(live.typeId ? { typeId: live.typeId, typeConfig: snapshot.typeConfig ?? live.type } : {}) });
  model.sampler = runSettings.sampler;
  model.thinking = runSettings.thinking;
  const shellSandboxMode = policy.shellSandboxMode;
  const query = command.message ?? '';
  // Memory is never injected; stored legacy `brain-notes` bodies are ignored on replay.
  const codeMapEnabled = firstTurn ? enabled(acceptedChat.codeMapInjection, meta.features?.codeMapInjectionDefault === true) : Boolean(replay.codeMapBlock);
  const documentsEnabled = firstTurn ? enabled(acceptedChat.contextDocumentsInjection, meta.features?.contextDocumentsInjectionDefault !== false) : Boolean(replay.contextDocumentsBlock);
  const enrichmentOmissions = [];
  const timeoutMs = options.enrichmentTimeoutMs ?? meta.memory?.embeddings?.queryTimeoutMs ?? 3000;
  const optional = async (kind, work) => {
    try { return await runWithDeadline(work, { timeoutMs, signal }); }
    catch (error) {
      signal?.throwIfAborted();
      enrichmentOmissions.push({ kind, reason: error?.name === 'TimeoutError' ? 'deadline' : 'unavailable' });
      return null;
    }
  };
  const requiredDocuments = async () => {
    try {
      return await runWithDeadline(documentSignal => contextDocuments(live.composer, meta, cwd, policy.filesystemAccess, documentSignal, workspaceFolders), { timeoutMs, signal });
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.name === 'TimeoutError') throw new ChatContractError('capability_unavailable', 'Context document preparation exceeded its deadline. Check Context documents settings and the project files before retrying.');
      throw error;
    }
  };
  const customDocumentPaths = meta.contextDocuments?.customPaths;
  const readDocuments = Array.isArray(customDocumentPaths) && customDocumentPaths.some(value => typeof value === 'string' && value.trim())
    ? requiredDocuments
    : () => optional('context-documents', documentSignal => contextDocuments(live.composer, meta, cwd, policy.filesystemAccess, documentSignal, workspaceFolders));
  // Historical variants may have captured an incomplete set of canonical sources.
  const capturedPrompt = snapshot.prompt;
  const capturedPromptProfile = capturedPrompt?.meta?.activePromptProfile;
  const useCapturedSources = capturedPrompt?.sources && (!capturedPromptProfile || capturedPromptProfile === 'full');
  const [codeMapBlock, contextDocumentsBlock, role, { block: workspaceReposBlock, hasGitRepo }] = await Promise.all([
    codeMapEnabled ? firstTurn ? optional('code-map', enrichmentSignal => live.adapters.retrieveCodeMap({ cwd, query, composer: live.composer, signal: enrichmentSignal, workspaceFolders })) : replay.codeMapBlock : null,
    documentsEnabled ? firstTurn ? readDocuments() : replay.contextDocumentsBlock : null,
    useCapturedSources ? { sources: capturedPrompt.sources, workAgent: capturedPrompt.workAgent ?? null }
      : rolePromptSnapshot(live, effectiveChat),
    workspaceRepos(cwd, workspaceFolders),
  ]);
  enrichmentOmissions.sort((a, b) => a.kind.localeCompare(b.kind));
  const foldersBlock = await workspaceFoldersBlock(cwd, workspaceFolders, documentsEnabled ? contextDocumentsBlock : '');
  signal?.throwIfAborted();
  const cli = inspection?.provider?.apiKind === 'agent-cli-v1';
  // The system prompt is the cached prefix of every request in a chat. Fix its
  // date to the chat's first message; a later day is stated in the turn context.
  const today = new Date().toISOString().slice(0, 10);
  const firstAt = history.find(row => Number.isFinite(row.createdAt))?.createdAt;
  const promptDate = Number.isFinite(firstAt) ? new Date(firstAt).toISOString().slice(0, 10) : today;
  const promptChat = role.workAgent ? { ...effectiveChat, workAgentAuto: false, workAgentId: role.workAgent.id } : effectiveChat;
  const promptAgents = role.workAgent ? [...live.agents.filter(agent => agent.id !== role.workAgent.id), role.workAgent] : live.agents;
  const composed = live.composer.composeChatPrompt({ chat: promptChat, workAgents: promptAgents,
    workAgentOverrides: snapshot.prompt?.workAgentOverrides ?? live.workAgentOverrides,
    ...await withMemoryPolicySource(role.sources, tools),
    context: { cwd, date: promptDate, modeId: policy.modeId, platform: process.platform, hasGitRepo,
      expertId: snapshot.prompt?.expertId ?? null, expertLabel: snapshot.prompt?.expertLabel ?? null,
      workAgentId: null, skillBody: turn?.skillBody ?? snapshot.prompt?.skillBody ?? null,
      memoryBlock: null, memoryEnabled: false, codeMapBlock: nonempty(codeMapBlock), codeMapInjectionEnabled: codeMapEnabled,
      contextDocumentsBlock: nonempty(contextDocumentsBlock), contextDocumentsInjectionEnabled: documentsEnabled,
      chatLinksBlock: snapshot.prompt?.chatLinksBlock ?? null, workspaceReposBlock: nonempty([foldersBlock, workspaceReposBlock].filter(Boolean).join('\n\n')), enabledToolIds: tools.map(row => row.function.name),
      skillIndexBlock: snapshot.prompt?.skillIndexBlock ?? null,
      preferStringEdits: !isPatchTrainedModel(model, inspection?.provider),
      infoPresetId: meta.activeInfoPresetId ?? 'general-assistant', planGranularity: meta.planning?.granularity ?? 'medium',
      flaticonIconGuidanceEnabled: meta.flaticonIconGuidanceEnabled !== false, userMessagePreview: query.slice(0, 200),
      localModelGuidance: ['on', 'off'].includes(meta.localModelGuidance) ? meta.localModelGuidance : 'auto',
      providerIsLocal: providerRunsLocally(model.providerId, inspection?.provider),
      permissionLevel: policy.permissionLevel, turnClamp: policy.turnClamp ?? null,
      shellSandboxMode, browserActivated: history.some(row => /browser_/.test(row.toolName ?? '')),
    }, rules: snapshot.prompt?.rules ?? live.settings.rules,
    // Workspace instructions and context documents stay in the system prompt,
    // which is stable within a chat. Agent CLIs keep a fixed native prompt, so
    // they get those parts in their turn context instead.
    separateCliContext: cli,
  });
  const contextBodies = {};
  if (nonempty(codeMapBlock)) contextBodies['code-map'] = codeMapBlock;
  if (nonempty(contextDocumentsBlock)) contextBodies['context-documents'] = contextDocumentsBlock;
  const selectedAgent = live.type ?? live.mode.workAgent ?? {};
  const contextPolicy = normalizeContextEnforcementPolicy(live.type?.contextEnforcementPolicy ??
    live.workAgentOverrides[live.mode.workAgent?.id]?.contextEnforcementPolicy) ??
    normalizeContextEnforcementPolicy(live.subAgents.defaultContextEnforcementPolicy) ??
    normalizeContextEnforcementPolicy(selectedAgent.contextEnforcementPolicy) ?? 'compact';
  const contextBudget = withCompactionDefaults(agentContextBudgetFromWorkAgent(selectedAgent, contextPolicy), live.subAgents.defaultContextCompaction);
  const native = new Set([...leadNames, 'chat_answer', 'ask_question', 'recall_history', 'spawn_sub_agent', 'cancel_sub_agent',
    'list_sub_agents', 'get_sub_agent_status', 'agent_capabilities', 'chat_list', 'chat_create', 'chat_read', 'chat_send', 'chat_wait', 'chat_stop', 'chat_retry_worktree']);
  const hostAvailability = new Array(tools.length);
  let nextTool = 0;
  await Promise.all(Array.from({ length: Math.min(8, tools.length) }, async () => {
    while (nextTool < tools.length) {
      const index = nextTool++;
      const name = tools[index].function.name;
      hostAvailability[index] = native.has(name) || await live.adapters.isServerToolAvailable(name);
    }
  }));
  const hostToolNames = tools.filter((_, index) => !hostAvailability[index]).map(row => row.function.name);
  const delegated = execution?.captured?.completionPolicy?.kind === 'wake_delegator';
  const taskGuidance = delegated ? '\n\n' + SUB_AGENT_ENVELOPE + '\n' + SUB_AGENT_COMPLETION_GUIDANCE : '';
  const resumeGuidance = command.provenance?.kind === 'delegation_result'
    ? "\n\nResume the user's request using the returned findings. Follow the user's latest directions and carry out any remaining work within scope. Finish when the requested work is complete or genuinely blocked." : '';
  if (delegated) tools = withSubAgentReportTool(tools);
  const enrichmentNotice = enrichmentOmissions.length
    ? `\n\nOptional enrichment unavailable: ${enrichmentOmissions.map(row => `${row.kind} (${row.reason})`).join(', ')}. Use tools if this context is needed.` : '';
  const intent = turn?.intent ?? command.intent;
  const surfaceData = intent && Object.fromEntries(['context', 'issue', 'codeMap'].filter(key => intent[key] !== undefined).map(key => [key, intent[key]]));
  const surfaceContext = surfaceData && Object.keys(surfaceData).length
    ? '\n\n' + wrapUntrusted(JSON.stringify(surfaceData), { source: 'send-context' }) : '';
  const goalContext = goalTurnContext(command, intent, chat.activeGoal, transcript?.meta?.todos);
  const dateContext = promptDate !== today ? `

Today's date is ${today}.` : '';
  // Prompt files, skills and workspace instructions may arrive with CRLF. Send
  // one form so the model, and the provider's prompt cache, see the same bytes
  // on every machine.
  const toLf = text => text.replace(/\r\n?/g, '\n');
  const exitNotices = formatBackgroundExitNotices(takeBackgroundExitNotices(chat.id));
  const exitContext = exitNotices ? '\n\n' + wrapUntrusted(exitNotices, { source: 'background-command-exit' }) : '';
  const turnContext = toLf((composed.cliTurnContext ?? '') + resumeGuidance + goalContext + enrichmentNotice + surfaceContext + exitContext + dateContext).trim();
  const prepared = { systemPrompt: toLf(composed.systemPrompt + taskGuidance),
    runOptions: { lazyTools: live.settings.tools?.lazyTools !== false,
      // Management and assignment tools are direct only on Lead turns.
      ...(policy.turnClamp === 'lead' ? { alwaysLoadedToolNames: LEAD_DIRECT_TOOL_NAMES.filter(name => tools.some(tool => tool.function.name === name)) } : {}) },
    // Agent CLIs carry it in their own field; other providers get it on this
    // turn's user message, for the request only (run-turn applies it).
    ...(cli ? { cliTurnContext: turnContext } : turnContext ? { turnContext } : {}),
    tools, model, cwd, policy, contextBodies, enrichmentOmissions, checkoutIdentity,
    selectedModelSelection: resolved.selection,
    sendCapabilities,
    providerCapabilities: inspection?.capabilities,
    hostToolNames, limits: { contextBudget, modelContextLimit: await live.adapters.resolveModelContextLimit(model) },
    toolContext: { modeId: policy.modeId, workspaceRoot: cwd, filesystemAccess: policy.filesystemAccess,
      shellSandboxMode, workAgentId: live.mode.workAgent?.id ?? null },
  };
  if (options.createRunnerDeps) prepared.deps = await options.createRunnerDeps({ ...prepared, command, execution, fence, signal });
  return prepared;
}
