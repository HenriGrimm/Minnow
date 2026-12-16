/** Composer part identifiers (concatenation order is fixed in prompt-composer). */
export type PromptPartId =
  | 'base'
  | 'mode'
  | 'expert'
  | 'tool-usage'
  | 'info'
  | 'memory'
  | 'code-map'
  | 'context-documents'
  | 'work-agent'
  | 'workspace-repos'
  | 'skill';

/** Parsed prompt template kind from front matter. */
export type PromptKind =
  | 'base'
  | 'mode'
  | 'expert'
  | 'tool-usage'
  | 'info'
  | 'work-agent'
  | 'title';

/** YAML front matter on a shipped or user prompt file. */
export interface PromptFrontMatter {
  id: string;
  kind: PromptKind;
  label: string;
  version: number;
  description?: string;
  part?: PromptPartId;
  modeBindings?: string[];
  expertTriggers?: string[];
  toolPolicy?: string;
  body?: string;
  fullBody?: string;
}

/** Loaded prompt record after parsing a markdown file. */
export interface ParsedPrompt {
  id: string;
  kind: PromptKind;
  part: PromptPartId;
  label: string;
  version: number;
  description?: string;
  /** Prompt body before interpolation. */
  body: string;
  relativePath: string;
  source: 'builtin' | 'user';
}

/** Runtime inputs for composeSystemPrompt. */
export interface ComposeContext {
  cwd: string;
  /** ISO date for {{date}}. Fixed per chat so the system prompt stays cacheable; defaults to today. */
  date?: string;
  modeId: string | null;
  expertId: string | null;
  /** Human label for {{expert}} interpolation (Step 06). */
  expertLabel?: string | null;
  workAgentId: string | null;
  /** Human label for {{work_agent_label}} interpolation (Step 08). */
  workAgentLabel?: string | null;
  skillBody: string | null;
  /** One `- id: description` line per model-invocable skill, captured with the chat profile. */
  skillIndexBlock?: string | null;
  /** Exact-string edits (default). `false` only for apply_patch-trained models (GPT/Codex). */
  preferStringEdits?: boolean;
  memoryBlock: string | null;
  /** True when memory retrieval/saving is enabled for this chat (injects save guidance even with an empty wiki). */
  memoryEnabled?: boolean;
  /** Wrapped repo map body for {{code_map}} when injection resolved on. */
  codeMapBlock: string | null;
  /** True when code map injection is resolved on for this send (even if block fetch failed). */
  codeMapInjectionEnabled?: boolean;
  /** Wrapped workspace context document body for {{context_documents}}. */
  contextDocumentsBlock: string | null;
  /** True when context document injection is resolved on for this send. */
  contextDocumentsInjectionEnabled?: boolean;
  /** Standing file/URL chips pinned on this chat (MIN-630). */
  chatLinksBlock?: string | null;
  /** Repo map when the workspace folder holds several git repos; absent for one. */
  workspaceReposBlock?: string | null;
  /** Per-turn feedback for unavailable optional preparation; never a stable CLI prefix. */
  enrichmentNotice?: string | null;
  injectionsReplayed?: boolean;
  enabledToolIds: string[];
  infoPresetId: string | null;
  userMessagePreview?: string;
  planGranularity?: string | null;
  /** Adds the default UI rule that forbids emoji icons and points to Flaticon Uicons. */
  flaticonIconGuidanceEnabled?: boolean;
  /** Local-model appendix setting (Settings → Agents); `auto` follows `providerIsLocal`. */
  localModelGuidance?: 'auto' | 'on' | 'off';
  /** True when the chat's provider runs on this machine or LAN (LM Studio, llama.cpp…). */
  providerIsLocal?: boolean;
  /** System permission level, for the prompt's environment line. */
  permissionLevel?: 'manual' | 'auto' | 'full';
  /** Restriction a skill puts on this turn (`/ask` → read-only, `/plan` → plans). */
  turnClamp?: 'read-only' | 'plans' | 'lead' | null;
  /** Workspace-relative plan path when mode is orchestrate (for {{orchestrate_plan}}). */
  orchestratePlanPath?: string | null;
  /** True once a preview browser tool has been invoked in this chat (gates allowlist fragment). */
  browserActivated?: boolean;
  /** Effective agent shell sandbox mode for this chat (MIN-553); gates shell-sandbox tool-usage. */
  shellSandboxMode?: 'off' | 'prefer' | 'require';
  /** Host OS (`process.platform` on the server); falls back to `navigator.platform`. Gates Windows shell rules. */
  platform?: string;
  /** Whether the workspace holds a git repository. Gates PR description guidance; unknown keeps it. */
  hasGitRepo?: boolean;
}

/** Tokens replaced in composed bodies via interpolate.ts. */
export interface InterpolationVars {
  mode: string;
  mode_label: string;
  /** Compatibility token for existing prompt file overrides. */
  profile: string;
  expert: string;
  cwd: string;
  memory: string;
  code_map?: string;
  context_documents?: string;
  user_message: string;
  work_agent: string;
  work_agent_label: string;
  skill: string;
  date: string;
  os: string;
  plan_granularity: string;
  orchestrate_plan: string;
  /** Permission level (and any turn clamp) sentence for the environment block. */
  permission_line: string;
  /** Which edit tools to default to; differs for Claude models. */
  edit_guidance: string;
}
