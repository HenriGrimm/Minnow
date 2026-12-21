import { getMode } from '../modes/registry';
import { isModeId } from '../modes/types';
import { permissionPromptBlock } from '../../lib/permissions.mjs';
import { unfenceContextDocumentsBlock } from '../context-documents/resolve-block';
import { interpolatePromptBody } from './interpolate';
import { loadPromptById } from './prompt-loader';
import type {
  ComposeContext,
  InterpolationVars,
  PromptKind,
  PromptPartId,
} from './types';

// ── Order ────────────────────────────────────────────────────────────────────

/** Mandatory concatenation order for system message parts. */
export const PART_ORDER: PromptPartId[] = [
  'base',
  'mode',
  'expert',
  'work-agent',
  'tool-usage',
  'info',
  'workspace-repos',
  'skill',
  'code-map',
  'context-documents',
];

const PART_SEPARATOR = '\n\n---\n\n';

/** No mode carries its own prompt part since Orchestrate boards were retired. */
const MODE_PART_IDS = new Set<string>();

// ── Gates ────────────────────────────────────────────────────────────────────

/** True when the outbound prompt will include the code-map part (injection on + non-empty map). */
export function isCodeMapPartEnabled(ctx: ComposeContext): boolean {
  return (
    ctx.codeMapInjectionEnabled === true && Boolean(ctx.codeMapBlock?.trim())
  );
}

/** True when workspace context documents are injected with non-empty body. */
export function isContextDocumentsPartEnabled(ctx: ComposeContext): boolean {
  return (
    ctx.contextDocumentsInjectionEnabled === true &&
    Boolean(ctx.contextDocumentsBlock?.trim())
  );
}

/** Strip HTML comments (e.g. MINNOW_MODE_MARKER) before sending to the model. */
export function stripPromptHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '').trim();
}

/**
 * Composer modes are gone: one agent everywhere. Only Orchestrate (Boards) keeps
 * a mode part; every other persisted mode composes as the plain agent.
 */
export function shouldSuppressModePart(ctx: ComposeContext): boolean {
  return !MODE_PART_IDS.has(ctx.modeId?.trim() ?? '');
}

/** True when the local-model appendix belongs in this prompt. */
export function isLocalModelGuidanceEnabled(ctx: ComposeContext): boolean {
  const setting = ctx.localModelGuidance ?? 'auto';
  if (setting === 'off') return false;
  if (setting === 'on') return true;
  return ctx.providerIsLocal === true;
}

/** Repo map part: only when the workspace folder holds several repos. */
export function isWorkspaceReposPartEnabled(ctx: ComposeContext): boolean {
  return Boolean(ctx.workspaceReposBlock?.trim());
}

function isPartEnabled(ctx: ComposeContext, partId: PromptPartId): boolean {
  if (partId === 'workspace-repos') {
    return isWorkspaceReposPartEnabled(ctx);
  }
  if (partId === 'skill') {
    return Boolean(ctx.skillBody?.trim());
  }
  if (partId === 'code-map') {
    return isCodeMapPartEnabled(ctx);
  }
  if (partId === 'context-documents') {
    return isContextDocumentsPartEnabled(ctx);
  }
  if (partId === 'mode') {
    if (!ctx.modeId) return false;
    if (shouldSuppressModePart(ctx)) return false;
    return true;
  }
  if (partId === 'expert') {
    return Boolean(ctx.expertId);
  }
  if (partId === 'work-agent') {
    const id = ctx.workAgentId?.trim();
    return Boolean(id && id !== 'default');
  }
  if (partId === 'tool-usage') {
    return ctx.enabledToolIds.length > 0;
  }
  if (partId === 'info') {
    // Info presets were a General-mode feature; the single agent has none.
    return false;
  }
  return true;
}

function kindForPart(partId: PromptPartId): PromptKind {
  if (partId === 'tool-usage') return 'tool-usage';
  if (partId === 'work-agent') return 'work-agent';
  if (partId === 'mode') return 'mode';
  if (partId === 'expert') return 'expert';
  if (partId === 'info') return 'info';
  return 'base';
}

function resolvePartId(
  partId: PromptPartId,
  ctx: ComposeContext,
): string {
  if (partId === 'base') return 'default';
  if (partId === 'mode') return ctx.modeId ?? '';
  if (partId === 'expert') return ctx.expertId ?? '';
  if (partId === 'work-agent') return ctx.workAgentId ?? '';
  if (partId === 'info') return ctx.infoPresetId ?? '';
  if (partId === 'tool-usage') return 'default';
  return '';
}

// ── Resolvers ────────────────────────────────────────────────────────────────

function resolvePartBody(partId: PromptPartId, ctx: ComposeContext): string {
  if (partId === 'workspace-repos') {
    return ctx.workspaceReposBlock?.trim() ?? '';
  }
  if (partId === 'skill' && ctx.skillBody?.trim()) {
    return ctx.skillBody.trim();
  }
  if (partId === 'code-map' && isCodeMapPartEnabled(ctx)) {
    const loaded = loadPromptById('info', 'code-map');
    if (loaded?.body?.trim()) {
      return loaded.body.trim();
    }
    return ctx.codeMapBlock?.trim() ?? '';
  }
  if (partId === 'context-documents' && isContextDocumentsPartEnabled(ctx)) {
    const loaded = loadPromptById('info', 'context-documents');
    if (loaded?.body?.trim()) {
      return loaded.body.trim();
    }
    return unfenceContextDocumentsBlock(ctx.contextDocumentsBlock);
  }

  const kind = kindForPart(partId);
  const id = resolvePartId(partId, ctx);
  if (!id && partId !== 'base' && partId !== 'tool-usage') {
    return '';
  }

  const loaded = loadPromptById(kind, id || 'default');
  if (!loaded?.body) return '';

  return stripPromptHtmlComments(loaded.body);
}

function contextHasContext7Tools(ctx: ComposeContext): boolean {
  return (ctx.enabledToolIds ?? []).some((id) => id.startsWith('mcp__context7__'));
}

/** Context7 MCP workflow when Context7 tools are enabled for this chat. */
function resolveContext7DocsBody(ctx: ComposeContext): string {
  if (!contextHasContext7Tools(ctx)) {
    return '';
  }
  const loaded = loadPromptById('tool-usage', 'context7-docs');
  return loaded?.body?.trim() ?? '';
}

function contextHasSpawnSubAgentTool(ctx: ComposeContext): boolean {
  return (ctx.enabledToolIds ?? []).includes('spawn_sub_agent');
}

/** When/how to spawn sub-agents for parallel research and implementation. */
function resolveSubAgentDelegationBody(ctx: ComposeContext): string {
  if (!contextHasSpawnSubAgentTool(ctx)) {
    return '';
  }
  const loaded = loadPromptById('tool-usage', 'sub-agent-delegation');
  return loaded?.body?.trim() ?? '';
}

function resolveChatCoordinationBody(ctx: ComposeContext): string {
  if (!(ctx.enabledToolIds ?? []).some(name => ['chat_list', 'chat_create', 'chat_read', 'chat_send', 'chat_wait', 'chat_stop'].includes(name))) return '';
  return loadPromptById('tool-usage', 'chat-coordination')?.body?.trim() ?? '';
}

/**
 * Project memory policy: static text gated only on which memory tools exist
 * (no counts or titles, so the prompt-cache prefix stays stable). Agents that
 * can only read memory get the read-only variant.
 */
export function resolveMemoryToolBody(ctx: ComposeContext): string {
  const tools = ctx.enabledToolIds ?? [];
  if (!tools.includes('memory_search')) return '';
  const id = tools.includes('memory_save') ? 'memory' : 'memory-readonly';
  return loadPromptById('tool-usage', id)?.body?.trim() ?? '';
}

/** Default-on interface icon guidance; users can disable it in Settings → Agents. */
function resolveFlaticonIconGuidanceBody(
  ctx: ComposeContext,
): string {
  if (ctx.flaticonIconGuidanceEnabled === false) {
    return '';
  }
  const loaded = loadPromptById('info', 'interface-icons');
  return loaded?.body?.trim() ?? '';
}

/** Local-model appendix (Settings → Agents: auto / on / off). */
function resolveLocalModelGuidanceBody(ctx: ComposeContext): string {
  if (!isLocalModelGuidanceEnabled(ctx)) return '';
  return loadPromptById('info', 'local-model')?.body?.trim() ?? '';
}

function contextHasAskQuestionTool(ctx: ComposeContext): boolean {
  return (ctx.enabledToolIds ?? []).includes('ask_question');
}

function contextHasExecuteCommandTool(ctx: ComposeContext): boolean {
  return (ctx.enabledToolIds ?? []).includes('execute_command');
}

function contextHasShellSandbox(ctx: ComposeContext): boolean {
  const mode = ctx.shellSandboxMode;
  return mode === 'prefer' || mode === 'require';
}

/** GitHub forge operations via local `gh` auth (MIN-558). */
function resolveGithubCliBody(ctx: ComposeContext): string {
  if (!contextHasExecuteCommandTool(ctx)) {
    return '';
  }
  const loaded = loadPromptById('tool-usage', 'github-cli');
  return loaded?.body?.trim() ?? '';
}

/** Host shell sandbox note when prefer/require is on (MIN-553). */
function resolveShellSandboxBody(ctx: ComposeContext): string {
  if (!contextHasExecuteCommandTool(ctx) || !contextHasShellSandbox(ctx)) {
    return '';
  }
  const loaded = loadPromptById('tool-usage', 'shell-sandbox');
  return loaded?.body?.trim() ?? '';
}

/** Mandatory ask_question usage when the tool is enabled for this chat. */
function resolveAskQuestionEnforcementBody(ctx: ComposeContext): string {
  if (!contextHasAskQuestionTool(ctx)) {
    return '';
  }
  const loaded = loadPromptById('tool-usage', 'ask-question-enforcement');
  return loaded?.body?.trim() ?? '';
}

function contextHasLaunchMinnowAppTool(ctx: ComposeContext): boolean {
  return (ctx.enabledToolIds ?? []).includes('launch_minnow_app');
}

function contextHasSettingsTools(ctx: ComposeContext): boolean {
  const ids = ctx.enabledToolIds ?? [];
  return ids.includes('get_settings') || ids.includes('search_settings');
}

/** Settings agent tools guidance when the settings read tools are enabled. */
function resolveManageSettingsBody(ctx: ComposeContext): string {
  if (!contextHasSettingsTools(ctx)) {
    return '';
  }
  const loaded = loadPromptById('tool-usage', 'manage-settings');
  return loaded?.body?.trim() ?? '';
}

/** Minnow app routing when launch_minnow_app is enabled. */
function resolveLaunchMinnowAppBody(ctx: ComposeContext): string {
  if (!contextHasLaunchMinnowAppTool(ctx)) {
    return '';
  }
  const loaded = loadPromptById('tool-usage', 'launch-minnow-app');
  return loaded?.body?.trim() ?? '';
}

/** Raw host platform: the server passes `process.platform`; a renderer falls back to the browser's. */
function rawPlatform(ctx: ComposeContext): string {
  if (ctx.platform) return ctx.platform;
  return typeof navigator !== 'undefined' ? navigator.platform : '';
}

/** Readable OS name for the environment line (`darwin` and `MacIntel` both read "macOS"). */
export function platformLabel(ctx: ComposeContext): string {
  const raw = rawPlatform(ctx);
  if (/^(darwin|mac)/i.test(raw)) return 'macOS';
  if (/^win/i.test(raw)) return 'Windows';
  if (/^linux/i.test(raw)) return 'Linux';
  return raw || 'unknown';
}

/** cmd.exe rules, only on a Windows host with a shell. */
export function resolveWindowsShellBody(ctx: ComposeContext): string {
  if (platformLabel(ctx) !== 'Windows' || !contextHasExecuteCommandTool(ctx)) return '';
  return loadPromptById('tool-usage', 'windows-shell')?.body?.trim() ?? '';
}

/** PR description sections, unless the workspace is known to hold no git repository. */
export function resolvePullRequestsBody(ctx: ComposeContext): string {
  if (ctx.hasGitRepo === false) return '';
  return loadPromptById('tool-usage', 'pull-requests')?.body?.trim() ?? '';
}

/** Issue link format, only when the chat can use the Issues tools. */
export function resolveIssueLinkBody(ctx: ComposeContext): string {
  if (!(ctx.enabledToolIds ?? []).some(id => id.startsWith('issue_'))) return '';
  return '**Issues:** link a Minnow issue by its local ID, for example `[MIN-42](#/app/issues/MIN-42)`.';
}

const PATCH_EDIT_GUIDANCE = 'Default to one `apply_patch` call per coherent change. Include all known related hunks, imports, and tests across the affected files in that patch, even when each edit is small. Use `replace_text_in_file` for a single isolated replacement. If the next edit depends on the result, finish the current patch and inspect that result first. Use `save_file` for standalone new files or full rewrites.';

/** Default for every model family not trained on apply_patch (see isPatchTrainedModel). */
const STRING_EDIT_GUIDANCE = 'Use `replace_text_in_file` for each change: copy `search` exactly from the file, with enough surrounding lines to be unique, and pass `expected_count: 1` so an ambiguous match is refused instead of rewriting several sites. Use `save_file` for new files and full rewrites. Use `apply_patch` only to delete or move files.';

const UI_CHECK_TOOLS = ['browser_navigate', 'browser_screenshot', 'browser_snapshot'];

/** See-and-fix loop for interface work, only when the browser tools are on. */
export function resolveUiCheckBody(ctx: ComposeContext): string {
  const tools = ctx.enabledToolIds ?? [];
  if (!UI_CHECK_TOOLS.every(name => tools.includes(name))) return '';
  const verdict = 'The user sees each screenshot in the chat. Fix real defects (broken layout, errors, clipped or unreadable text, a flow that does not work) and re-check only what you fixed. Taste-level polish is not a defect: once every screen passes, stop and name any remaining ideas in your summary instead of starting another pass.';
  if (tools.includes('browser_batch')) {
    return `**Check UI you change** in your own private browser (it opens on first use and closes when you finish). Check each changed screen or flow in one \`browser_batch\` call of at most 20 steps: navigate (add \`width: 390\` for narrow), click or fill by \`selector\` (CSS or the visible text or label), \`wait_for\` text the page renders, then \`screenshot\` with \`full_page: true\`. After a missed wait, inspect the returned state and resume from that point. Screenshots wait for animations to settle. Use the action tools for clicks and edits. ${verdict}`;
  }
  return `**Check UI you change** in your own private browser: open every page or screen you changed with \`browser_navigate\` (add \`width: 390\` for narrow), then \`browser_screenshot\` with \`full_page: true\` and \`wait_for\` set to text the page renders, so one call shows the whole settled page. Screenshots wait for animations to settle, so never sleep in \`browser_eval\` first. Exercise flows with \`browser_click\`/\`browser_fill\` using \`selector\` (CSS or the visible text or label), not \`browser_eval\` clicks or value setters. ${verdict}`;
}

/** Workflows the model can load; listed so it picks one without a discovery call. */
export function resolveSkillIndexBody(ctx: ComposeContext): string {
  const index = ctx.skillIndexBlock?.trim();
  if (!index || !(ctx.enabledToolIds ?? []).includes('load_skill')) return '';
  return [
    '## Skills',
    'Choose one workflow for the main task and call `load_skill` with its id. Load another only for a distinct problem that needs it. Handle routine edits, tests, run instructions, and verification directly. Follow skills the user explicitly selected.',
    index,
  ].join('\n');
}

function buildInterpolationVars(ctx: ComposeContext): InterpolationVars {
  const modeId = ctx.modeId ?? '';
  const modeLabel =
    modeId && isModeId(modeId) ? getMode(modeId).label : modeId;

  return {
    mode: modeId,
    mode_label: modeLabel,
    profile: 'full',
    expert: ctx.expertLabel?.trim() || ctx.expertId || '',
    cwd: ctx.cwd,
    // Memory is searched on demand; nothing is interpolated into prompts.
    memory: '',
    code_map: ctx.codeMapBlock?.trim() ?? '',
    context_documents: unfenceContextDocumentsBlock(ctx.contextDocumentsBlock),
    user_message: ctx.userMessagePreview ?? '',
    work_agent: ctx.workAgentId ?? '',
    work_agent_label: ctx.workAgentLabel?.trim() || ctx.workAgentId || '',
    skill: ctx.skillBody ?? '',
    date: ctx.date ?? new Date().toISOString().slice(0, 10),
    os: platformLabel(ctx),
    plan_granularity: ctx.planGranularity ?? 'medium',
    orchestrate_plan: ctx.orchestratePlanPath ?? '',
    permission_line: permissionPromptBlock(ctx.permissionLevel ?? 'auto', ctx.turnClamp ?? null),
    edit_guidance: ctx.preferStringEdits === false ? PATCH_EDIT_GUIDANCE : STRING_EDIT_GUIDANCE,
  };
}

// ── Compose ──────────────────────────────────────────────────────────────────

/**
 * Compose the system prompt for a Minnow turn.
 */
export function composeSystemPrompt(ctx: ComposeContext, options?: { turnContext: string[] }): string {
  const vars = buildInterpolationVars(ctx);

  const sections: string[] = [];

  for (const partId of PART_ORDER) {
    if (!isPartEnabled(ctx, partId)) continue;

    if (partId === 'tool-usage') {
      const memoryRaw = resolveMemoryToolBody(ctx);
      if (memoryRaw) sections.push(interpolatePromptBody(memoryRaw, vars).trim());
    }

    const rawBody = resolvePartBody(partId, ctx);
    if (!rawBody.trim()) continue;

    const interpolated = interpolatePromptBody(rawBody, vars);
    if (interpolated.trim()) {
      // These shipped parts carry retrieved data/current-turn information.
      const target = options
        && ['code-map', 'context-documents', 'info'].includes(partId)
        ? options.turnContext : sections;
      target.push(interpolated.trim());
    }

    if (partId === 'tool-usage') {
      const context7DocsRaw = resolveContext7DocsBody(ctx);
      if (context7DocsRaw.trim()) {
        const context7Interpolated = interpolatePromptBody(context7DocsRaw, vars);
        if (context7Interpolated.trim()) {
          sections.push(context7Interpolated.trim());
        }
      }
      const delegationRaw = resolveSubAgentDelegationBody(ctx);
      if (delegationRaw.trim()) {
        const delegationInterpolated = interpolatePromptBody(delegationRaw, vars);
        if (delegationInterpolated.trim()) {
          sections.push(delegationInterpolated.trim());
        }
      }
      const coordinationRaw = resolveChatCoordinationBody(ctx);
      if (coordinationRaw) sections.push(interpolatePromptBody(coordinationRaw, vars).trim());
      const askQuestionRaw = resolveAskQuestionEnforcementBody(ctx);
      if (askQuestionRaw.trim()) {
        const askInterpolated = interpolatePromptBody(askQuestionRaw, vars);
        if (askInterpolated.trim()) {
          sections.push(askInterpolated.trim());
        }
      }
      const launchAppRaw = resolveLaunchMinnowAppBody(ctx);
      if (launchAppRaw.trim()) {
        const launchInterpolated = interpolatePromptBody(launchAppRaw, vars);
        if (launchInterpolated.trim()) {
          sections.push(launchInterpolated.trim());
        }
      }
      const manageSettingsRaw = resolveManageSettingsBody(ctx);
      if (manageSettingsRaw.trim()) {
        const manageInterpolated = interpolatePromptBody(manageSettingsRaw, vars);
        if (manageInterpolated.trim()) {
          sections.push(manageInterpolated.trim());
        }
      }
      const githubCliRaw = resolveGithubCliBody(ctx);
      if (githubCliRaw.trim()) {
        const githubInterpolated = interpolatePromptBody(githubCliRaw, vars);
        if (githubInterpolated.trim()) {
          sections.push(githubInterpolated.trim());
        }
      }
      const windowsShell = resolveWindowsShellBody(ctx);
      if (windowsShell) sections.push(interpolatePromptBody(windowsShell, vars).trim());
      const issueLinks = resolveIssueLinkBody(ctx);
      if (issueLinks) sections.push(issueLinks);
      const pullRequests = resolvePullRequestsBody(ctx);
      if (pullRequests) sections.push(interpolatePromptBody(pullRequests, vars).trim());
      const shellSandboxRaw = resolveShellSandboxBody(ctx);
      if (shellSandboxRaw.trim()) {
        const sandboxInterpolated = interpolatePromptBody(shellSandboxRaw, vars);
        if (sandboxInterpolated.trim()) {
          sections.push(sandboxInterpolated.trim());
        }
      }
      const uiCheck = resolveUiCheckBody(ctx);
      if (uiCheck) sections.push(uiCheck);
      // Data, not a prompt file: never interpolated, so skill text stays literal.
      const skillIndex = resolveSkillIndexBody(ctx);
      if (skillIndex) sections.push(skillIndex);
    }
  }

  const iconGuidanceRaw = resolveFlaticonIconGuidanceBody(ctx);
  if (iconGuidanceRaw.trim()) {
    const iconGuidance = interpolatePromptBody(iconGuidanceRaw, vars);
    if (iconGuidance.trim()) {
      sections.push(iconGuidance.trim());
    }
  }

  const localModelRaw = resolveLocalModelGuidanceBody(ctx);
  if (localModelRaw) {
    sections.push(interpolatePromptBody(localModelRaw, vars).trim());
  }

  if (ctx.chatLinksBlock?.trim()) {
    sections.push(ctx.chatLinksBlock.trim());
  }
  if (ctx.enrichmentNotice?.trim()) {
    (options?.turnContext ?? sections).push(ctx.enrichmentNotice.trim());
  }

  return sections.join(PART_SEPARATOR);
}
