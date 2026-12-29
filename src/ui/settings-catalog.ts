import { isMinnowDebugEnabled } from '../config/dev-surfaces';
import { resolveSettingsSectionNavigation } from './settings-section-navigation';
import type { SettingsSectionId } from './settings-page-types';
import { filterSettingsCatalogEntries } from './settings-catalog-filter';

/** Top-level sidebar categories. */
export type SettingsCategoryId =
  | 'general'
  | 'apps'
  | 'appearance'
  | 'models'
  | 'agents'
  | 'integrations'
  | 'advanced';

export interface SettingsFieldEntry {
  /** Canonical DOM anchor via data-settings-search-key. */
  key: string;
  label: string;
  category: SettingsCategoryId;
  /** Existing render unit / legacy hash slug. */
  area: SettingsSectionId;
  keywords?: string[];
  description?: string;
}

/** Sidebar labels for settings categories. */
export const SETTINGS_CATEGORY_LABELS: Record<SettingsCategoryId, string> = {
  general: 'General',
  apps: 'Workspace',
  appearance: 'Appearance',
  models: 'Models',
  agents: 'Agents',
  integrations: 'Integrations',
  advanced: 'Advanced',
};

/** Category descriptions (search keywords / future catalog hints; not shown in UI). */
export const SETTINGS_CATEGORY_DESCRIPTIONS: Record<SettingsCategoryId, string> = {
  general: 'Terminal behavior, filesystem and LAN access, notifications, audio devices, and where settings are saved.',
  apps: 'Install and manage plugins, connections, custom panels and issue workflows.',
  appearance: 'Interface zoom, color mode, accent colors, and fonts.',
  models: 'LLM backends, per-role model picks, sampling, reasoning, and usage.',
  agents: 'The one agent: its prompts, workflow skills, sub-agent limits, and rules.',
  integrations: 'Web search, dev tools, permissions, skills, and external hooks.',
  advanced: 'Local health probes and diagnostics.',
};

/** Category → ordered areas (render units). */
export const SETTINGS_CATEGORY_AREAS: Record<
  SettingsCategoryId,
  SettingsSectionId[]
> = {
  general: ['general', 'keyboard-shortcuts', 'terminal', 'backups', 'access', 'updates', 'notifications', 'voice', 'devices', 'about'],
  apps: ['plugins', 'external-connections', 'issues'],
  appearance: ['appearance'],
  models: ['providers', 'model-routing', 'sampler', 'thinking', 'usage'],
  agents: ['agent-center', 'injection', 'rules', 'agent-packs', 'watchdog'],
  integrations: [
    'search',
    'servers',
    'tools',
    'skills',
    'skills-library',
    'browser',
    'mcp',
    'mcp-hub',
    'lsp',
    'editor',
    'webhooks',
  ],
  advanced: [
    'diagnostics',
    ...(isMinnowDebugEnabled() ? ['capability-matrix' as const] : []),
  ],
};

/** Flat category list in sidebar order. */
export const SETTINGS_CATEGORIES: SettingsCategoryId[] = [
  'general',
  'apps',
  'appearance',
  'models',
  'agents',
  'integrations',
  'advanced',
];

/** Areas reparented into Models without appearing in Settings sub-nav. */
const SETTINGS_AREA_CATEGORY_OVERRIDES: Partial<
  Record<SettingsSectionId, SettingsCategoryId>
> = {
};

/** Map legacy area slug → parent category. */
export function categoryForArea(area: SettingsSectionId): SettingsCategoryId {
  const override = SETTINGS_AREA_CATEGORY_OVERRIDES[area];
  if (override) return override;
  for (const category of SETTINGS_CATEGORIES) {
    if (SETTINGS_CATEGORY_AREAS[category].includes(area)) {
      return category;
    }
  }
  return 'general';
}

/** Catalog entries belonging to one area. */
export function fieldsForArea(area: SettingsSectionId): SettingsFieldEntry[] {
  return SETTINGS_FIELD_CATALOG.filter((entry) => entry.area === area);
}

/** Lookup a catalog entry by canonical key. */
export function fieldByKey(key: string): SettingsFieldEntry | undefined {
  return SETTINGS_FIELD_CATALOG.find((entry) => entry.key === key);
}

/** Categories that show a sticky in-panel area sub-nav. */
export const SETTINGS_CATEGORY_SUBNAV: ReadonlySet<SettingsCategoryId> = new Set([
  'general',
  'models',
  'agents',
  'integrations',
  'advanced',
]);

function field(
  key: string,
  label: string,
  category: SettingsCategoryId,
  area: SettingsSectionId,
  extras?: Pick<SettingsFieldEntry, 'keywords' | 'description'>,
): SettingsFieldEntry {
  return { key, label, category, area: area === 'general' ? resolveSettingsSectionNavigation(area, key).sectionId : area, ...extras };
}

/** Static field catalog source — filtered for release gates in SETTINGS_FIELD_CATALOG. */
const SETTINGS_FIELD_CATALOG_ALL: SettingsFieldEntry[] = [
  field('keyboard.shortcuts', 'Keyboard shortcuts', 'general', 'keyboard-shortcuts', {
    keywords: ['keybindings', 'hotkeys', 'mouse', 'gamepad', 'controller', 'remap', 'input'],
    description: 'Record, disable or reset keyboard, mouse and gamepad bindings.',
  }),
  field('github.account', 'GitHub account', 'apps', 'external-connections', {
    keywords: ['login', 'sign in', 'authentication', 'gh', 'pull requests', 'CI', 'repository'],
    description: 'Connect the GitHub account shared by pull requests, CI and issue sync.',
  }),
  field('externalConnections.fly', 'Fly.io account', 'apps', 'external-connections', {
    keywords: ['external connections', 'flyctl', 'login', 'sign in', 'CLI', 'deploy', 'hosting'],
    description: 'Set up the Fly.io CLI and sign in to manage apps and deployments.',
  }),
  field('externalConnections.supabase', 'Supabase account', 'apps', 'external-connections', {
    keywords: ['external connections', 'login', 'sign in', 'CLI', 'database', 'migrations'],
    description: 'Set up the Supabase CLI and sign in to manage projects.',
  }),
  field('externalConnections.clerk', 'Clerk account', 'apps', 'external-connections', {
    keywords: ['external connections', 'login', 'sign in', 'CLI', 'auth', 'authentication'],
    description: 'Set up the Clerk CLI and sign in to manage application authentication.',
  }),
  field('general.updates', 'Software updates', 'general', 'general', {
    keywords: ['update', 'version', 'upgrade', 'beta', 'release', 'restart', 'auto-update', 'cli', 'codex', 'claude', 'cursor', 'antigravity'],
    description: 'Check Minnow and installed CLI providers for new releases.',
  }),
  field('general.updates.channel', 'Release channel', 'general', 'general', {
    keywords: ['beta', 'stable', 'prerelease', 'channel'],
    description: 'Choose Stable releases or Beta pre-releases for auto-update.',
  }),
  field('general.desktop', 'Desktop app', 'general', 'general', {
    keywords: ['tray', 'close', 'startup', 'background', 'minimize'],
    description: 'System tray behavior and whether Minnow opens when you sign in.',
  }),
  field('general.desktop.closeToTray', 'Keep Minnow running after closing the window', 'general', 'general', {
    keywords: ['tray', 'background', 'close', 'hide'],
  }),
  field(
    'general.desktop.windowCloseAction',
    'Closing one of several windows',
    'general',
    'general',
    {
      keywords: ['workspace', 'window', 'close', 'background', 'tray', 'multi-window'],
      description:
        'Whether closing one of several windows closes that workspace or leaves it running in the tray.',
    },
  ),
  field('general.desktop.zoom', 'Interface zoom', 'appearance', 'appearance', {
    keywords: ['zoom', 'scale', 'size', 'magnify', 'desktop', 'ui'],
    description: 'Scale the Minnow desktop window (Electron shell only).',
  }),
  field('general.desktop.launchAtStartup', 'Launch Minnow at startup', 'general', 'general', {
    keywords: ['login', 'boot', 'startup', 'open at login'],
  }),
  field('general.desktop.hardwareAcceleration', 'Hardware acceleration', 'general', 'general', {
    keywords: ['gpu', 'acceleration', 'performance', 'render', 'graphics'],
    description:
      'Render the interface on the GPU. Turning it off frees the GPU for local models. Applies after a restart.',
  }),
  field('general.notifications', 'Notifications', 'general', 'notifications', {
    keywords: ['bell', 'alert', 'sound', 'menubar'],
    description: 'Menubar bell when background chats, tasks, or jobs need attention.',
  }),
  field('general.notifications.enabled', 'Enable notifications', 'general', 'notifications', {
    keywords: ['master toggle', 'bell'],
  }),
  field('general.notifications.chat', 'Chat notifications', 'general', 'notifications'),
  field('general.notifications.tasks', 'Task notifications', 'general', 'notifications', {
    keywords: ['orchestrate', 'sub-agent'],
  }),
  field('general.notifications.background', 'Background job notifications', 'general', 'notifications', {
    keywords: ['scheduler', 'research', 'synthesis'],
  }),
  field('general.notifications.os', 'Desktop notifications', 'general', 'notifications', {
    keywords: ['os', 'system', 'toast', 'native', 'windows', 'macos', 'notification center'],
  }),
  field('general.notifications.sound', 'Notification sounds', 'general', 'notifications'),
  field('general.notifications.soundOnActiveChat', 'Sounds in active chat', 'general', 'notifications'),
  field('general.devices', 'Devices', 'general', 'devices', {
    keywords: [
      'phone', 'tablet', 'iphone', 'ipad', 'android', 'mobile', 'remote', 'companion',
      'lan', 'wifi', 'local network', 'network access', 'home network', 'tailscale', 'anywhere',
      'qr', 'pair', 'connect', 'home screen',
    ],
    description: 'Use Minnow from your phone, tablet or another computer, on your Wi-Fi or from anywhere.',
  }),
  field('general.network', 'Home network access', 'general', 'devices', {
    keywords: ['lan', 'wifi', 'local network', 'network access', 'phone', 'tablet', '0.0.0.0'],
    description: 'Let phones and tablets on your Wi-Fi connect to Minnow. Applies immediately.',
  }),
  field('general.permissions', 'Permissions', 'general', 'general', {
    keywords: ['permission', 'approval', 'approve', 'manual', 'auto', 'full access', 'bypass', 'yolo', 'filesystem', 'full disk', 'browser origin', 'allowlist', 'mcp', 'plugin'],
    description: 'Manual, Auto or Full access — one level for every tool, command, website, MCP server and plugin.',
  }),
  field('general.projectLocation', 'Default project folder', 'general', 'general', {
    keywords: ['projects', 'location', 'directory', 'workspace', 'new project'],
    description: 'Choose the default parent folder for new projects without moving existing projects.',
  }),
  field('general.shellSandbox', 'Agent shell sandbox', 'general', 'general', {
    keywords: ['sandbox', 'shell', 'seatbelt', 'landlock', 'execute_command', 'containment'],
    description: 'Contain agent one-shot shells with OS filesystem sandboxing.',
  }),
  field('general.backup', 'Backup and restore', 'general', 'general', {
    keywords: ['backup', 'restore', 'export', 'import', 'migrate', 'new computer', 'snapshot', 'recover', 'mnbak'],
    description: 'Save chats, Brain, settings and credentials to one file, and restore them here or on another computer.',
  }),
  field('general.backup.contents', 'What a backup includes', 'general', 'general', {
    keywords: ['chats', 'brain', 'credentials', 'models', 'categories', 'scope'],
    description: 'Choose which parts of your data go into manual backups and scheduled snapshots.',
  }),
  field('general.backup.create', 'Back up now', 'general', 'general', {
    keywords: ['create backup', 'passphrase', 'encrypt', 'export data'],
    description: 'Write one backup file now, optionally encrypted with a passphrase.',
  }),
  field('general.backup.schedule', 'Scheduled snapshots', 'general', 'general', {
    keywords: ['automatic backup', 'daily', 'weekly', 'retention', 'snapshot folder'],
    description: 'Take a backup automatically every day or week and keep the newest few.',
  }),
  field('general.backup.restore', 'Restore from a backup', 'general', 'general', {
    keywords: ['restore', 'undo restore', 'recover data', 'move to a new computer'],
    description: 'Bring a backup back. Current data is set aside, so a restore can be undone.',
  }),
  field('general.linkedChats', 'Show Claude Code and Codex chats', 'general', 'general', {
    keywords: ['claude code', 'codex', 'sync', 'other apps', 'chat list', 'back and forth'],
    description: 'Recent chats of the open project appear in the chat list.',
  }),
  field('general.importChats', 'Import chats', 'general', 'general', {
    keywords: ['import', 'claude code', 'codex', 'claude.ai', 'transfer', 'move chats', 'switch'],
    description: 'Bring chats from Claude Code, Codex or a Claude project into the open project.',
  }),
  field('general.onboarding', 'Run setup again', 'general', 'general', {
    keywords: ['wizard', 'onboarding', 'first run', 'setup'],
    description: 'Re-open the first-run setup wizard.',
  }),
  field('general.chat.terminal', 'Terminal behavior', 'general', 'general', {
    keywords: ['shell', 'background command'],
  }),
  field('general.toolCalls.constrained', 'Constrained tool calls', 'general', 'general', {
    keywords: ['json schema', 'structured output'],
    description: 'Validate tool arguments with JSON Schema when the provider supports structured output.',
  }),
  field('voice.status', 'Voice status', 'general', 'voice', {
    keywords: ['voice', 'speech', 'download', 'try it', 'test microphone'],
    description: 'Whether dictation and read aloud are ready, and their download.',
  }),
  field('voice.dictation', 'Dictation', 'general', 'voice', {
    keywords: ['speech to text', 'stt', 'transcribe', 'mic', 'voice input'],
  }),
  field('voice.dictation.enabled', 'Dictation on or off', 'general', 'voice', {
    keywords: ['dictate', 'microphone button'],
  }),
  field('voice.dictation.language', 'Dictation language', 'general', 'voice', {
    keywords: ['language', 'multilingual', 'german', 'french', 'spanish'],
  }),
  field('voice.dictation.highAccuracy', 'Higher accuracy', 'general', 'voice', {
    keywords: ['accuracy', 'larger model', 'parakeet'],
  }),
  field('voice.dictation.stopOnPause', 'Stop listening when I pause', 'general', 'voice', {
    keywords: ['silence', 'auto stop', 'pause'],
  }),
  field('voice.dictation.pauseSeconds', 'Pause length', 'general', 'voice', {
    keywords: ['silence timeout', 'seconds'],
  }),
  field('voice.readAloud', 'Read aloud', 'general', 'voice', {
    keywords: ['text to speech', 'tts', 'speak', 'read replies'],
  }),
  field('voice.readAloud.enabled', 'Read aloud on or off', 'general', 'voice', {
    keywords: ['speaker button'],
  }),
  field('voice.readAloud.voice', 'Voice', 'general', 'voice', {
    keywords: ['voice', 'kokoro', 'accent', 'british', 'american'],
  }),
  field('voice.readAloud.speed', 'Reading speed', 'general', 'voice', {
    keywords: ['speed', 'rate', 'faster', 'slower'],
  }),
  field('voice.readAloud.autoRead', 'Read replies automatically', 'general', 'voice', {
    keywords: ['auto read', 'hands free'],
  }),
  field('voice.readAloud.systemVoice', 'System voice', 'general', 'voice', {
    keywords: ['windows voice', 'sapi', 'os voice', 'installed voices'],
  }),
  field('voice.devices', 'Microphone and speaker', 'general', 'voice', {
    keywords: ['microphone', 'speaker', 'input', 'output', 'audio devices', 'headset'],
  }),
  field('voice.audio.inputDevice', 'Microphone', 'general', 'voice', {
    keywords: ['input device', 'mic'],
  }),
  field('voice.audio.outputDevice', 'Speaker', 'general', 'voice', {
    keywords: ['output device', 'sink', 'headphones'],
  }),
  field('voice.audio.echoCancellation', 'Echo cancellation', 'general', 'voice'),
  field('voice.audio.noiseSuppression', 'Noise suppression', 'general', 'voice'),
  field('voice.audio.autoGainControl', 'Auto gain control', 'general', 'voice'),
  field('voice.provider', 'Use a provider instead', 'general', 'voice', {
    keywords: ['openai', 'whisper', 'transcriptions', 'speech api', 'cloud voice'],
  }),
  field('voice.dictation.engine', 'Dictation engine', 'general', 'voice'),
  field('voice.readAloud.engine', 'Read-aloud engine', 'general', 'voice'),
  field('voice.storage', 'Voice storage', 'general', 'voice', {
    keywords: ['disk', 'remove models', 'old voice runtime', 'python'],
  }),

  field('plugins.installed', 'Installed plugins', 'apps', 'plugins', {
    keywords: ['plugins', 'extensions', 'enable', 'disable', 'tools', 'panels', 'connections', 'skills', 'reload'],
    description: 'Manage plugin packages and their contributions.',
  }),
  field('plugins.add', 'Add plugin', 'apps', 'plugins', {
    keywords: ['install', 'create', 'build-plugin', 'folder', 'authoring', 'github', 'url', 'repository'],
    description: 'Review and install a plugin from a GitHub URL or a local folder.',
  }),
  field('apps.issues.types', 'Issue types', 'apps', 'issues', {
    keywords: ['issue types', 'bug', 'task', 'idea', 'feature', 'improvement', 'taxonomy', 'color'],
    description: 'Customize issue type labels, ids, icons, and colors.',
  }),
  field('apps.issues.statuses', 'Issue statuses', 'apps', 'issues', {
    keywords: ['issue statuses', 'workflow', 'board columns', 'triage', 'review'],
    description: 'Workflow statuses, board columns, and semantic roles.',
  }),
  field('apps.issues.priorities', 'Issue priorities', 'apps', 'issues', {
    keywords: ['priorities', 'urgent', 'severity'],
    description: 'Priority levels for issues.',
  }),

  field('appearance.chatView', 'Chat view', 'appearance', 'appearance', {
    keywords: ['compact', 'full', 'transcript', 'working', 'thinking', 'tools', 'activity'],
  }),
  field('appearance.theme', 'Appearance controls', 'appearance', 'appearance', {
    keywords: ['color', 'dark', 'light', 'palette'],
  }),
  field('appearance.theme.mode', 'Theme mode', 'appearance', 'appearance', {
    keywords: ['dark mode', 'light mode', 'follow system'],
  }),
  field('appearance.theme.color', 'Surface tint', 'appearance', 'appearance', {
    keywords: ['tint', 'surface', 'intensity', 'background color'],
  }),
  field('appearance.theme.accent', 'Accent color', 'appearance', 'appearance', {
    keywords: ['swatch', 'custom color', 'hex', 'color picker'],
  }),
  field('appearance.density', 'Density', 'appearance', 'appearance'),
  field('appearance.reduceMotion', 'Reduce motion', 'appearance', 'appearance', {
    keywords: ['accessibility', 'animation'],
  }),
  field('appearance.fonts', 'Fonts', 'appearance', 'appearance', {
    keywords: ['typography', 'mono', 'ui font'],
  }),
  field('appearance.customColors', 'Advanced colors', 'appearance', 'appearance', {
    keywords: ['custom colors', 'tokens', 'override', 'palette'],
  }),

  field('models.providers', 'Providers', 'models', 'providers', {
    keywords: ['api', 'lm studio', 'openai', 'backend'],
  }),
  field('models.providers.add', 'Add provider', 'models', 'providers'),
  field('models.routing', 'Model routing', 'models', 'model-routing', {
    keywords: ['bindings', 'roles', 'default model', 'goal evaluator', 'goal-eval'],
  }),
  field('models.routing.goalEval', 'Goal evaluator', 'models', 'model-routing', {
    keywords: ['goal', '/goal', 'evaluator', 'completion judge'],
    description: 'Model for /goal loop evaluation after each turn.',
  }),
  field('models.routing.utilityTasks', 'Helper tasks', 'models', 'model-routing', {
    keywords: ['title', 'expand', 'composer', 'issue', 'git commit', 'sparkles', 'utility', 'summaries'],
    description: 'One model for chat titles, prompt and issue expansion, and commit messages.',
  }),
  field('models.routing.titles', 'Automatic chat titles', 'models', 'model-routing', {
    keywords: ['title', 'titles', 'rename', 'background requests'],
    description: 'Name new chats from their first message.',
  }),
  field('models.routing.followups', 'Suggested follow-ups', 'models', 'model-routing', {
    keywords: ['follow-up', 'followup', 'suggest', 'suggestions', 'next message', 'background requests'],
    description: 'Suggest a next message after each reply.',
  }),
  field('models.sampler', 'Sampler defaults', 'models', 'sampler', {
    keywords: ['temperature', 'top p', 'penalties'],
  }),
  field('models.sampler.temperature', 'Temperature', 'models', 'sampler'),
  field('models.sampler.topP', 'Top P', 'models', 'sampler'),
  field('models.sampler.topK', 'Top K', 'models', 'sampler'),
  field('models.sampler.minP', 'Min P', 'models', 'sampler'),
  field('models.sampler.repetitionPenalty', 'Repeat penalty', 'models', 'sampler'),
  field('models.sampler.presencePenalty', 'Presence penalty', 'models', 'sampler'),
  field('models.sampler.maxTokens', 'Max tokens', 'models', 'sampler'),
  field('models.thinking', 'Thinking defaults', 'models', 'thinking', {
    keywords: ['reasoning', 'chain of thought'],
  }),
  field('models.thinking.mode', 'Default thinking', 'models', 'thinking'),
  field('models.thinking.budget', 'Thinking budget', 'models', 'thinking', {
    keywords: ['reasoning tokens', 'cot budget'],
  }),
  field('models.usage', 'Usage & cost', 'models', 'usage', {
    keywords: ['tokens', 'billing', 'inference'],
  }),
  field('models.usage.pricing', 'Model pricing', 'models', 'usage', {
    keywords: ['usd', 'per million', 'rates'],
  }),
  field('models.usage.active', 'Active chat usage', 'models', 'usage'),
  field('models.usage.session', 'Workspace session usage', 'models', 'usage'),

  field('agents.center', 'Agent', 'agents', 'agent-center', {
    keywords: ['agent', 'prompts', 'system prompt', 'sub-agents', 'skills', 'plan', 'ask', 'debug'],
  }),
  field('agents.permissions', 'Permission level', 'agents', 'agent-center', {
    keywords: ['manual', 'auto', 'full access', 'approval', 'tool permission'],
  }),
  field('agents.localModelGuidance', 'Local model guidance', 'agents', 'agent-center', {
    keywords: ['local', 'lm studio', 'llama', 'small model', 'appendix'],
    description: 'Auto adds stricter tool rules for local providers; On or Off overrides it.',
  }),
  field('agents.skills', 'Workflow skills', 'agents', 'agent-center', {
    keywords: ['/ask', '/plan', '/debug', 'modes'],
  }),
  field('agents.agentPacks', 'Agent packs', 'agents', 'agent-packs', {
    keywords: ['template', 'download', 'default pack', 'builtin', 'manifest', 'work agent'],
  }),
  field('agents.subAgents', 'Sub-agents', 'agents', 'agent-center', {
    keywords: ['spawn', 'subagent'],
  }),
  field('agents.watchdog', 'Watchdog', 'agents', 'watchdog', {
    keywords: ['timeout', 'generation', 'streaming', 'idle'],
    description:
      'Idle and max-duration limits while streaming from the model. Sub-agent wall-clock lives under Sub-agents.',
  }),
  field('agents.watchdog.generation', 'Generation timeouts', 'agents', 'watchdog', {
    keywords: ['idle timeout', 'max duration', 'streaming', 'upstream'],
    description:
      'Idle and max-duration limits while streaming from the model. Idle timeout resets when new tokens arrive.',
  }),
  field('agents.watchdog.supervision', 'Sub-agent recovery', 'agents', 'watchdog', {
    keywords: ['sub-agent', 'timeout', 'crash', 'retry', 'reconcile', 'journal'],
    description:
      'Crashed or timed-out sub-agents retry from the journal. Wall-clock budget is Sub-agents default/per-type timeout.',
  }),
  field('agents.prompting', 'System prompt settings', 'agents', 'agent-center', {
    keywords: ['prompt', 'system prompt', 'estimate'],
  }),
  field('agents.prompting.profiles', 'Setup profiles', 'agents', 'agent-center', {
    keywords: ['bundle', 'export', 'import'],
  }),
  field(
    'agents.prompting.interfaceIcons',
    'Interface icon guidance',
    'agents',
    'agent-center',
    {
      keywords: ['emoji', 'icons', 'flaticon', 'uicons', 'system prompt'],
      description:
        'Tell agents to avoid emoji icons, keep the project\'s icon set, and use @flaticon/flaticon-uicons only where the project already depends on it.',
    },
  ),
  field('agents.prompting.hub', 'Agent cards', 'agents', 'agent-center'),
  field('agents.injection', 'Injection', 'agents', 'injection', {
    keywords: ['context', 'code map', 'prompt context', 'composer'],
  }),
  field('agents.injection.codeMap', 'Inject code map by default', 'agents', 'injection', {
    keywords: ['code map injection', 'repo map injection', 'code map default'],
  }),
  field('agents.rules', 'User rules', 'agents', 'rules', {
    keywords: ['cursor rules', 'instructions'],
  }),
  field('agents.rules.enabled', 'Enable user rules', 'agents', 'rules'),
  field('agents.rules.items', 'Rule list', 'agents', 'rules', {
    keywords: ['cursor rules', 'instructions', 'groups'],
  }),
  field('agents.rules.addGroup', 'Add rule group', 'agents', 'rules'),
  field('agents.rules.deleteGroup', 'Delete rule group', 'agents', 'rules', {
    keywords: ['remove group'],
  }),
  field('agents.injection.contextDocuments', 'Workspace context documents', 'agents', 'injection', {
    keywords: ['agents.md', 'context.md', 'cursor rules', 'injection', 'workspace'],
  }),
  field('agents.injection.contextDocuments.default', 'Inject context documents by default', 'agents', 'injection'),
  field('agents.injection.contextDocuments.presets', 'Context document presets', 'agents', 'injection'),
  field('agents.injection.contextDocuments.custom', 'Custom context document paths', 'agents', 'injection'),
  field('agents.rules.reasoningReplay', 'Prior reasoning replay', 'agents', 'rules', {
    keywords: ['thinking', 'reasoning', 'chain of thought', 'replay', 'context'],
  }),
  field('agents.rules.reasoningReplay.enabled', 'Replay prior reasoning', 'agents', 'rules', {
    keywords: ['thinking', 'reasoning', 'replay'],
  }),

  field('integrations.search', 'Web search provider', 'integrations', 'search', {
    keywords: ['brave', 'tavily', 'duckduckgo', 'searxng', 'web research'],
  }),
  field('integrations.search.provider', 'Search provider', 'integrations', 'search'),
  field('integrations.search.apiKeys', 'Search API keys', 'integrations', 'search'),
  field('integrations.search.tavilyUsage', 'Tavily usage', 'integrations', 'search', {
    keywords: ['credits', 'quota', 'account', 'map', 'extract', 'pay-as-you-go'],
  }),
  field('integrations.servers', 'Managed servers', 'integrations', 'servers', {
    keywords: ['searxng', 'local search'],
  }),
  field('integrations.tools', 'Tools', 'integrations', 'tools', {
    keywords: ['schemas', 'cache', 'result size'],
  }),
  field('integrations.tools.cache', 'Tool result cache', 'integrations', 'tools'),
  field('integrations.tools.lazyLoading', 'Load tool schemas on demand', 'integrations', 'tools', {
    keywords: ['lazy', 'context', 'search_tools', 'schemas'],
  }),
  field('integrations.tools.outputCap', 'Limit tool result size', 'integrations', 'tools', {
    keywords: ['truncation', 'output cap', '32k', 'full_result', 'tool result'],
    description:
      'Caps how much text each file read, search, or shell command returns to the model. This does not compress chat history.',
  }),
  field('integrations.tools.outputCap.maxChars', 'Maximum characters per tool result', 'integrations', 'tools', {
    keywords: ['truncation', 'max chars', 'output cap'],
  }),
  field('integrations.mcp', 'MCP servers', 'integrations', 'mcp', {
    keywords: ['model context protocol', 'context7'],
  }),
  field('integrations.mcp-hub', 'MCP hub', 'integrations', 'mcp-hub', {
    keywords: ['external agents', 'issues', 'brain', 'connect', 'stdio', 'http', 'read only', 'model context protocol'],
    description: 'Connect other agents to Minnow’s Issues, Brain, and manual.',
  }),
  field('integrations.lsp', 'Language servers', 'integrations', 'lsp', {
    keywords: ['diagnostics', 'typescript', 'lsp.json'],
  }),
  field('integrations.editor', 'Editor copilot', 'integrations', 'editor', {
    keywords: ['ghost text', 'inline completion', 'codemirror'],
  }),
  field('integrations.skills', 'Skills', 'integrations', 'skills', {
    keywords: ['slash command', 'skill pack'],
  }),
  field('integrations.skills-library', 'Skills Library', 'integrations', 'skills-library', {
    keywords: ['curated packs', 'matt pocock', 'install skill', 'github url', 'browse skills'],
    description: 'Browse curated third-party skill packs, install from GitHub, and manage provenance.',
  }),
  field('integrations.webhooks', 'Webhooks', 'integrations', 'webhooks', {
    keywords: ['hmac', 'outgoing events'],
  }),
  field('integrations.browser', 'Browser automation', 'integrations', 'browser', {
    keywords: ['cdp', 'automation', 'allowlist', 'preview'],
  }),
  field('integrations.browser.allowNavigate', 'Allow browser navigation', 'integrations', 'browser'),
  field('integrations.browser.restoreTabs', 'Restore browser tabs', 'integrations', 'browser'),
  field('integrations.browser.rememberAgentSessions', 'Remember agent browser sign-ins', 'integrations', 'browser'),
  field('integrations.browser.patterns', 'Allowed origin patterns', 'integrations', 'browser'),
  field('integrations.browser.devtoolsDock', 'DevTools dock', 'integrations', 'browser'),

  field('advanced.diagnostics', 'Health and diagnostics', 'advanced', 'diagnostics', {
    keywords: ['errors', 'logs', 'crash', 'report', 'health strip', 'subsystem'],
    description: 'Subsystem probes, grouped errors, and a local log tail. Nothing is sent off-device.',
  }),
  field('advanced.diagnostics.health', 'Health probes', 'advanced', 'diagnostics', {
    keywords: ['server', 'memory', 'brain', 'lsp', 'pty', 'status strip'],
  }),
  field('advanced.diagnostics.actions', 'Diagnostic actions', 'advanced', 'diagnostics', {
    keywords: ['copy report', 'export diagnostics', 'refresh', 'clear logs'],
  }),
  field(
    'advanced.diagnostics.fileErrorsToIssues',
    'File renderer errors to Issues',
    'advanced',
    'diagnostics',
    {
      keywords: ['issues', 'bug', 'crash', 'auto-file', 'tracker', 'renderer'],
      description:
        'When enabled, uncaught renderer errors create bug cards in the Issues app (off by default).',
    },
  ),

  field('advanced.capabilityMatrix', 'Capability matrix', 'advanced', 'capability-matrix', {
    keywords: ['benchmark', 'capabilities', 'spreadsheet', 'model matrix', 'roster'],
    description:
      '59-capability grid with manual verdicts, auto probe results, and run history.',
  }),
  field('advanced.capabilityMatrix.roster', 'Matrix roster', 'advanced', 'capability-matrix', {
    keywords: ['models', 'cloud', 'lm studio', 'hosting'],
  }),
  field('advanced.capabilityMatrix.grid', 'Capability grid', 'advanced', 'capability-matrix', {
    keywords: ['verdict', 'pass', 'fail', 'manual', 'auto'],
  }),
  field('advanced.capabilityMatrix.run', 'Run capability matrix', 'advanced', 'capability-matrix', {
    keywords: ['campaign', 'benchmark run', 'probes'],
  }),
  field('advanced.capabilityMatrix.history', 'Matrix run history', 'advanced', 'capability-matrix', {
    keywords: ['campaign history', 'sweep'],
  }),
  field('advanced.capabilityMatrix.cell', 'Cell transcript', 'advanced', 'capability-matrix', {
    keywords: ['verdict', 'note', 'override', 'manual cell', 'transcript', 'drawer'],
  }),
  field('advanced.capabilityMatrix.export', 'Export capability matrix', 'advanced', 'capability-matrix', {
    keywords: ['xlsx', 'spreadsheet', 'download', 'export'],
  }),
  field('advanced.capabilityMatrix.import', 'Import capability matrix', 'advanced', 'capability-matrix', {
    keywords: ['xlsx', 'spreadsheet', 'upload', 'import', 'merge'],
  }),
  field('advanced.capabilityMatrix.danger', 'Clear manual verdicts', 'advanced', 'capability-matrix', {
    keywords: ['reset', 'clear manual', 'danger'],
  }),


  field('about.info', 'Build info', 'general', 'about', {
    keywords: ['version', 'platform', 'node', 'electron'],
  }),
  field('about.version', 'App version', 'general', 'about'),
  field('about.boot', 'Performance diagnostics', 'general', 'about', {
    keywords: ['startup', 'boot', 'shell ready', 'interactive', 'page load'],
  }),
];

/** Searchable catalog rows (release-gated apps, internal diagnostics omitted). */
export const SETTINGS_FIELD_CATALOG: SettingsFieldEntry[] = filterSettingsCatalogEntries(
  SETTINGS_FIELD_CATALOG_ALL,
);
