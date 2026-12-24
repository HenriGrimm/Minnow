# Settings reference

Where to find Minnow settings and how they persist. For current tool and skill counts, see the [generated inventory](../contributor/architecture-inventory.md).

For storage layout and `config.json` overview, see [Where your data lives](../manual/reference/configuration.md). For the Settings page IA and search catalog, see [`src/ui/settings-catalog.ts`](../../src/ui/settings-catalog.ts).

## Settings app structure

The sidebar has six independently expandable groups. Each destination opens one page.

| Group | Pages |
|-------|-------|
| **General** | Startup & setup, Appearance, Keyboard shortcuts, Notifications, Voice, Devices, Updates |
| **Code & workspace** | Editor, Terminal, Language servers, Browser, External Connections, Issues |
| **AI & agents** | Agents and permissions, Chat context, Rules, Tools, Timeouts and recovery |
| **Extensions** | Plugins, Skills, Skills Library, Agent packs, Web search, MCP servers, Connect other apps, Servers, Webhooks |
| **Data & privacy** | Backups, Access |
| **About & troubleshooting** | About, Health & diagnostics |

Source: `SETTINGS_NAV_GROUPS` in `src/ui/settings-page-types.ts`, matched by `index.html`. Skills and Skills Library have distinct integration hubs. Legacy section and field links resolve through `settings-section-navigation.ts`. Interface zoom lives in Appearance; legacy `general.desktop.zoom` links follow it there.

Shared forms use a 56rem centered column; wide catalogs and tables use 72rem. Flat groups, native labels, description associations, focus rings, and container-responsive controls are shared through the settings styles and control helpers. Research-only controls and developer test pages are omitted from the released surface.

Model configuration lives in Models: Providers, Routing, Sampler, Thinking, and Usage & cost. Source sections are reparented into that app rather than duplicated.

## 1. General

### General → General

| Setting | Persistence | Notes |
|---------|-------------|-------|
| App updates | Electron main (`~/.minnow/updater.json`) | Channel, check now, restart to install |
| Desktop app → Keep running after close | `config.desktopShell.closeToTray` | Default **on**; Electron tray lifecycle |
| Desktop app → Launch at startup | OS login item (`app.setLoginItemSettings`) | Windows/macOS only; not stored in config.json |
| Filesystem access | `config.toolSecurity.filesystemAccess` | `workspace` (project folder only) vs `full` (entire disk). Override: `TOOLS_ALLOW_ALL_PATHS=1` |
| Network access | `config.server.networkAccess` | `local` (loopback) vs `lan` (Wi‑Fi). Override: `MINNOW_NETWORK` |
| Terminal behavior | — | Info only: commands run in background |
| Constrained tool calls | `config.toolCalls.useConstrainedDecoding` | JSON Schema on tool turns |

### General → Notifications

| Setting | Persistence | Notes |
|---------|-------------|-------|
| Enable notifications | `localStorage` (`notification prefs`) | Master bell toggle |
| Silence notifications (dropdown) | `minnow.notifications.muted` | Quick mute from menubar bell popover; blocks new alerts until cleared |
| Chat notifications | notification prefs | Background chat finish/error |
| Agent notifications | notification prefs | Sub-agent events |
| Background job notifications | notification prefs | Scheduler, research, memory/skill proposals |
| Play notification sound | notification prefs | When Minnow is unfocused (Electron: includes alt-tab / minimized) |
| Sounds in active chat | `minnow.notifications.soundOnActiveChat` | Play cues while watching the chat in Code (no bell alerts) |
| Sound pack | `minnow.notifications.soundPackId` | `default` (Minnow cues) or `none` |

### General → Voice (`config.voice`, version 2)

The status card (download progress, Try it) reads `GET /api/voice/status` and `/api/voice/events`; it stores nothing. `#/settings/audio` and `#/app/models/voice` redirect here.

| Setting | Persistence |
|---------|-------------|
| Dictation | `config.voice.dictation.enabled` |
| Language | `config.voice.dictation.language` (`''` follows the system) |
| Higher accuracy | `config.voice.dictation.highAccuracy` |
| Stop listening when I pause / Pause length | `config.voice.dictation.stopOnPause`, `.pauseSeconds` |
| Read aloud | `config.voice.readAloud.enabled` |
| Voice | `config.voice.readAloud.voice` (Kokoro speaker id, e.g. `af_heart`) |
| Speed | `config.voice.readAloud.speed` (0.5–2) |
| Read replies automatically | `config.voice.readAloud.autoRead` |
| Microphone / Speaker | `config.voice.audio.inputDeviceId`, `.outputDeviceId` |
| Audio processing | `config.voice.audio.echoCancellation`, `.noiseSuppression`, `.autoGainControl` |
| Use a provider instead | `config.voice.dictation.engine` (`device`/`provider`) + `.provider`; `config.voice.readAloud.engine` (`device`/`system`/`provider`) + `.provider`, `.system.voiceUri` |
| Storage | Removes `~/.minnow/models/speech/` or the old `~/.minnow/voice/` runtime |

A v1 block (`stt`/`tts`/`limits`) is migrated on read by [`server/config/voice-config.js`](../../server/config/voice-config.js); the page side is [`src/voice/config.ts`](../../src/voice/config.ts).

---

## 2. Apps

There is no Apps settings page. Every released app (Code, Source Control, Models, Brain, Scheduler, Issues and Settings) has `availability: 'core'` in [`src/os/app-registry.ts`](../../src/os/app-registry.ts) and cannot be turned off.

- Unfinished apps ship `releaseState: 'hidden'` and are left out of every launch path: the rail, notifications, deep links and agent `launch_minnow_app` choices.
- [`src/os/app-preferences.ts`](../../src/os/app-preferences.ts) still reads `localStorage` `minnow.os.disabledApps`, a list of disabled **optional** app ids. No released app is optional, so the key changes nothing in this build.

---

## 3. Appearance

Stored primarily in browser `localStorage` (custom token overrides may sync via appearance modules).

Change appearance in **Settings → Appearance**. Settings tools are read-only.

| Setting | Options / notes |
|---------|-----------------|
| Interface zoom | `config.desktopShell.zoomPercent`, default **100%**; applies immediately in Electron; Ctrl/Cmd +/− stays in sync. In a browser, use browser zoom. |
| Theme family | `sage`, `amber`, `cyan`, `coral` |
| Theme mode | `dark`, `light` per family |
| Follow system | Match OS dark/light |
| Desktop wallpaper | Minnow wallpaper image |
| Fonts | UI + mono presets from a Google Fonts catalog (lazy-loaded) plus uploads |
| Custom colors | Per-token `--mn-*` overrides |

---

## 4. Models

### Providers (`~/.minnow/providers/<id>/`)

| Field | Notes |
|-------|-------|
| ID | Slug (e.g. `lm-studio-local`) |
| Label | Display name |
| Base URL | OpenAI-compatible endpoint |
| API kind | API flavor |
| Auth style | Key placement |
| Models path | e.g. `/v1/models` |
| Chat completions path | e.g. `/v1/chat/completions` |
| API key | Encrypted in `secrets.json` |
| Enabled | On/off |
| Capability probes | Tool calling, constrained decoding (cached) |
| Pricing (optional) | `inputPer1M` / `outputPer1M` for Usage stats |

Also: `config.activeProviderId`.

#### One-click provider presets

Catalog: [`src/providers/presets.ts`](../../src/providers/presets.ts). Presets appear as chips in **onboarding → Cloud API** (a green check on a chip means that preset already has a saved API key) and as a preset grid in **Models → Providers → Add provider** (choose a preset or **Add custom provider** for the full form).

| Preset | Base URL | API kind | Auth | Notes |
|--------|----------|----------|------|-------|
| OpenCode Go | `https://opencode.ai/zen/go` | OpenAI v1 | Bearer | Gateway auto-API; Minnow User-Agent + `x-opencode-session` (chat id). Muse Spark 1.2/1.3, GPT 5.6 Luna, and Grok 4.6 POST `/v1/responses`; most other Go models stay `/v1/chat/completions`; Claude-looking ids use `/v1/messages`. |
| OpenCode Zen | `https://opencode.ai/zen` | OpenAI v1 | Bearer | Gateway auto-API |
| Anthropic | `https://api.anthropic.com` | Anthropic Messages | X-Api-Key | |
| DeepSeek | `https://api.deepseek.com` | OpenAI v1 | Bearer | |
| GitHub Copilot | `https://api.githubcopilot.com` | OpenAI v1 | Bearer | Gateway auto-API; OAuth Bearer token |

Also available: OpenRouter, OpenAI, Groq, Mistral (same catalog).

**GitHub Copilot account variants:** edit the base URL after applying the preset — Business: `https://api.business.githubcopilot.com`, Enterprise: `https://api.enterprise.githubcopilot.com`.

**Env overrides:** there are no dedicated environment variables for preset base URLs. Provider profiles are stored under `~/.minnow/providers/<id>/` (override data dir with `MINNOW_HOME`). Network bind mode uses `MINNOW_NETWORK` (`local` / `lan`).

### Routing

Per routing row: **provider**, **model**, **sampler override**, **thinking mode**, **fallback chain**.

| Row | Persisted in |
|-----|--------------|
| Main chat | Session + global sampler |
| Work agents (see below) | `work-agents.json` |
| Sub-agent types (see below) | `sub-agents.json` |
| UI Designer (skill/runtime) | `config.uiDesigner` |
| Chat title jobs | `config.titles` |
| Goal evaluator | `config.goalEval` |

**Global fallback** (`config.fallbackChains`):

| Field | Default |
|-------|---------|
| `enabled` | `false` |
| `cooldownSeconds` | `60` |
| `maxChainLength` | `4` |
| Per-role chains | `_global`, `default`, `utility`, `research`, `vision` |

### Sampler (`config.sampler`)

Temperature · Top P · Top K · Min P · Repeat penalty · Presence penalty · Max tokens

### Thinking (`config.thinking`)

| Field | Options |
|-------|---------|
| Global default | `on` / `off` |

Per-role overrides in Routing.

### Usage & cost

Read-only token/inference usage (`#/settings/usage`). Distinct from prompt token **estimate** in the settings header.

---

## 5. Agents

### Prompts

| Setting | Persistence |
|---------|-------------|
| Setup profiles | `profiles/` bundles |
| Custom prompt configs | Per-part editors (base, mode, expert, info, tool-usage, work-agent, memory, skills) |
| System prompt | Shared prompt parts appear first on the Agents page |
| Role prompts | Composer mode and work-agent cards open their prompt editors |

### Rules (`rules.json`)

| Setting | Description |
|---------|-------------|
| Enable user rules | Master toggle for all standing instructions |
| Rule groups | Named sections (e.g. General, Git, Style) |
| Rules | Per-rule title, instructions, enabled flag, and group assignment |

Settings UI: **Agents → Rules** — grouped list with per-rule enable switches; add/edit via anchored popover; **Delete group** on extra empty groups ([`src/ui/settings-rules.ts`](../../src/ui/settings-rules.ts), [`src/ui/settings-rules-popover.ts`](../../src/ui/settings-rules-popover.ts), [`removeUserRuleGroup`](../../src/config/user-rules.ts)). A group that still has rules cannot be deleted (message includes the count) so rules are never dropped or remapped. Enabled rules compose into a second system message on parent chat send ([`src/config/user-rules.ts`](../../src/config/user-rules.ts)). Legacy v1 `{ text }` blobs migrate automatically.

### Workflow skills

Use `/ask` for read-only investigation, `/plan` to write a plan under `documentation/plans/`, and `/debug` to diagnose a problem. **Plan granularity** is configured in [Agents and permissions](../../src/ui/settings-agent-center.ts).

To build a saved plan, choose **Build here** or [Run factory](../manual/chat/factory.md). Factory uses the chat’s checkout and permission level.

### Work agents (7 built-in)

`general` · `builder` · `planner` · `reviewer` · `researcher` · `ui-designer` · `tester`

Per agent: **enabled**, **max input tokens**, **context policy** (`compact` / `slide` / `truncate`), compaction config, model binding, and prompt override. Open a work-agent card on the Agents page to edit it.

### Agent packs

Drop-in work agent bundles under `~/.minnow/agent-packs/<pack-id>/` (`manifest.json` + `prompts/`). Settings → **Agent packs** lists installed packs, validates manifests, toggles enablement (`PATCH /api/agent-packs/:id`), and offers **Download template** (`GET /api/agent-packs/template`), **Download default pack** (`GET /api/agent-packs/builtin` → `minnow-default-agent-pack.zip` with shipped work agents), and **Upload pack** (`POST /api/agent-packs/upload`, multipart `.zip`). On first `npm start`, `~/.minnow/agent-packs/_template/` is also created for local copying. Enabled pack agents merge into work agents as `packId.agentKey`. Authoring: [`documentation/agent-packs/README.md`](../agent-packs/README.md).

### Sub-agents

**Global** (`sub-agents.json`):

| Setting | Description |
|---------|-------------|
| Enabled | Master toggle |
| Max concurrent | Global cap |
| Check-in nudge | ms (0 = off) |

Stall, heartbeat, and loop detection are **not** here — see [Watchdog](#watchdog-configjson--chat-sub-agentsjson).

**Types (10):** `generalPurpose`, `explore`, `researcher`, `shell`, `explorer`, `debugger`, `bug-planner`, `issue-writer`, `plan-reviewer`, `pr-reviewer`

Per type: enabled, max concurrent, max input tokens, context policy, summary schema, allowed/denied tools, sampler, thinking, provider/model. `generalPurpose` (the default type) has no per-type max concurrent and runs up to the global cap; other types keep their per-type limits.

### Watchdog (`config.json` → `chat`, `sub-agents.json`)

Settings → **Agents → Watchdog**.

**Generation timeouts** — server-side limits while streaming from the model:

| Setting | Key | Default |
|---------|-----|---------|
| Idle timeout (minutes) | `chat.generationIdleTimeoutMs` | 60 min |
| Max duration (minutes) | `chat.generationMaxDurationMs` | 240 min |

Idle timeout resets when new tokens arrive; applies to the next generation without restart. Either limit may be set to `0` to disable it.

**Sub-agent recovery** is journal reconcile, not a heartbeat/stall watchdog. `heartbeatIntervalMs`, `heartbeatDeadMs`, `progressStallMs`, and `duplicateToolCallThreshold` were removed from `sub-agents.json`. Wall-clock for one attempt is `defaultTimeoutMs` / per-type `timeoutMs` (P8-D `limits.wallClockMs`). Crash/timeout retry is the policy table.

Existing `~/.minnow/runs/registry/` files are **left in place** and never imported into the journal (no last-write-wins). The journal at `~/.minnow/agents/<parentChatId>/journal.jsonl` is the record. Registry PUT/POST return 410.

---

## 6. Integrations

### Search (`search.json`)

| Setting | Description |
|---------|-------------|
| Provider | `searxng`, `tavily`, `brave`, `duckduckgo`, `disabled` |
| SearXNG base URL | Or managed instance from Servers |
| Brave / Tavily API keys | |
| Fallback chain | Ordered providers when primary fails |
| Result count | |

### Deep Research (`research.json`)

| Group | Settings |
|-------|----------|
| Research model | Provider + model |
| Search override | Optional provider for research runs |
| Research loop | Max/min rounds, max time/loop, run timeout, max empty rounds |
| Extraction & synthesis | Extraction timeout, concurrency, max URLs/round, max content chars, synthesis window |
| Final report | Max report tokens |

### Servers

Managed **SearXNG** install/start/stop (`~/.minnow/servers/`).

### Tools (`tools.json` + `config.json`)

**Global:**

| Setting | Key |
|---------|-----|
| Constrained tool calls | `toolCalls.useConstrainedDecoding` |
| Tool result cache | Session-scoped (`toolCache.enabled`) |
| Limit tool result size | `toolOutput.enabled` (default on) |
| Maximum characters per result | `toolOutput.maxChars` (default 128000; clamp 8000–2000000) |

**Per-tool permissions:** each of **105 built-in tools** exposed in a default build (`off` / `ask` / `full`); the full catalog is **112** (seven email tools are hidden while that app is release-gated). MCP servers add additional `mcp__…` tools with the same permission model.

### Browser (`config.json` → `browser`)

| Setting | Key |
|---------|-----|
| Allow navigation | `browser.allowNavigate` |
| Restore browser tabs | `browser.restoreBrowserTabs` |
| Allowed origin patterns | `browser.allowedOriginPatterns` |
| Remember agent browser sign-ins | `browser.rememberAgentSessions` (default on) |
| DevTools dock | `filePanel.previewDevToolsDock` (session state) |

Each agent's own browser (`browser_*` tools) runs on the server; the `user_browser_*` tools drive the preview pane (Electron desktop shell only).

#### Built-in tools (catalog)

See the [tool registry](../../src/tools/definitions.ts) and [generated inventory](../contributor/architecture-inventory.md). Availability depends on the runtime and the current workflow. See [Tools and permissions](../manual/concepts/tools-and-permissions.md).

### Skills (`skills.json`)

Per skill: enabled/disabled. Custom SKILL.md authoring. **Caveman** skill has intensity setting. **16** skills are bundled; everything else installs from **Skills Library**.

### Skills Library (`skills-library`)

Curated third-party `SKILL.md` packs (Matt Pocock, Addy Osmani, Superpowers, last30days, Browserbase) browsed and installed per-skill from pinned GitHub commits. Installs land in `~/.minnow/skills/<id>/` with provenance in `installed-skills.json` and are enabled immediately. Offline browse falls back to the shipped indexes under `src/skills/library/index/`.

### MCP servers (`~/.minnow/mcp/`)

Per server: id, label, description, command, args, env, enabled. Built-in Context7 server. **Context7 API key** — Settings → MCP password field; encrypted in `~/.minnow/mcp/secrets.json` (or `CONTEXT7_API_KEY` env var).

### Language servers (`lsp.json`)

Per bundled LSP: install/uninstall, enable/disable. See Settings → Language bundles.

### Editor

**Ghost text** (`config.editorAiCompletion`): enable, model source (chat vs pinned), debounce, prefix/suffix limits, temperature, max tokens, import context, LSP hover, native FIM, completion cache.

**Code editing** (`config.editorSettings`): word wrap, show whitespace, font size, tab size.

**Intent mode** (`config.editorIntentMode`): enabled by default, idle debounce, trigger prefix (sigil), max tokens, and an optional provider/model pin (empty = follow the ghost-text binding).

### Webhooks (encrypted `webhooks.json`)

| Setting | Description |
|---------|-------------|
| Allow local HTTP | `webhooks.allowLocalHttp` (dev) |
| Per subscription | Label, destination URL, events, enabled, HMAC secret; the whole store is AES-256-GCM encrypted and API responses redact URL paths/queries |
| Events | `chat.completed`, `session.created`, `scheduler.job_completed` |

### OAuth (`config.oauth` + `oauth/`)

Google and Microsoft: client ID, client secret (Microsoft: tenant ID). Tokens encrypted under `~/.minnow/oauth/`.

---

## 7. Advanced

### Health & diagnostics

Subsystem probes, grouped errors, and a local log tail. Nothing is sent off-device.

### Legacy data

Configuration readers can retain older supervisor and board fields for compatibility. They are not Factory controls. Historical evaluation records remain on disk; see the [cleanup audit](../contributor/minnow-cleanup-audit.md) for the compatibility boundaries.

---

## Settings outside the Settings app

| Location | Settings |
|----------|----------|
| **Chat top bar** | Provider, model, mode, expert, thinking (per chat), work agent |
| **Chat gear drawer** | Temperature, max tokens (per session) |
| **Brain app → Settings** | Brain synthesis, embeddings, code index (`config.brain.*`) |
| **Scheduler app** | Per-job: schedule, prompt, model, enabled |
| **Research app (run panel)** | Per-run: rounds, category, search provider, model |
| **Welcome screen** | Workspace path, recent workspaces |

---

## Session & layout persistence (`config.json`)

Not all exposed in Settings UI:

| Block | Key settings |
|-------|--------------|
| `workspace` | Path, recent paths, dev server settings per path |
| `filePanel` | Sidebar, viewer, split ratio, tabs, preview |
| `terminal` | Open, height, `autoOpenOnAgentRun`, `autoFollowAgentTab` (MIN-242) |
| `titles` | Chat title generation model/settings |
| `goalEval` | /goal loop evaluator model/settings |
| `activeSetupProfileId` | Active setup bundle |
| `planning.granularity` | Plan granularity |
| `workspaceProfiles`, `workspaceProfileAutoApply` | Per-workspace setup profiles |

---

## Environment variables

| Variable | Purpose |
|----------|---------|
| `MINNOW_HOME` | Override `~/.minnow` |
| `PORT` | Dev server port |
| `MINNOW_NETWORK` | `local` / `lan` (overrides Settings network access) |
| `MINNOW_BROWSER` | Open system browser instead of Electron |
| `MINNOW_HEADLESS` / `BROWSER=none` | Don't auto-open window |
| `TOOLS_ALLOW_ALL_PATHS` | Bypass workspace path restriction |
| `MINNOW_OAUTH_REDIRECT_BASE` | OAuth redirect override |
| `MINNOW_DEBUG` | Verbose server logging |
| `MINNOW_I_UNDERSTAND_UNSAFE_AUTOMATION` | UI tools in headless CLI |
| `MINNOW_PLUGIN_UNSAFE` | Unsigned tool plugins |
| `MINNOW_ELECTRON` | Internal Electron flag |
| `MINNOW_TEST` | Test mode |

Full table: [commands.md](../contributor/commands.md#environment-variables).

---

## Vite-only `localStorage` fallbacks (`npm run dev`)

| Key | Content |
|-----|---------|
| `minnow.tools` | Tool toggles + web search keys |
| `minnow-sessions-v1` | Legacy sessions |
| `minnow.userRules` | Rules mirror |
| `minnow.theme`, `minnow.theme.followSystem`, `minnow.theme.family` | Theme (FOUC cache; canonical file is `appearance.json`) |

Most features require `npm start` for full persistence.

---

## Persistence file map

| File | What it holds |
|------|---------------|
| `config.json` | Global settings (sampler, voice, autopilot, supervisor, memory, synthesis, editor, browser, …) |
| `tools.json` | Per-tool enable + permissions |
| `search.json` | Web search |
| `research.json` | Deep Research |
| `sub-agents.json` | Sub-agent types + globals |
| `work-agents.json` | Work agent overrides |
| `rules.json` | User rules |
| `skills.json` | Skill enable flags |
| `providers/<id>/` | LLM provider profiles + secrets |
| `mcp/` | MCP server configs |
| `lsp.json` | Language servers |
| `webhooks.json` | Encrypted webhook subscriptions and destination URLs |
| `oauth/` | Encrypted OAuth tokens |
| `memory/` | Memory entries + vectors |
| `sessions/sessions.db` | Chats, per-chat model/mode/thinking (SQLite; lazy history + FTS search; legacy `state.json` → `.migrated`) |
| `profiles/` | Setup profile bundles |
| `prompts/` | Prompt overrides |
| `evals/` | Eval packs + runs |
| `email/`, `scheduler.json` | App-specific data |
| `appearance.json` | Theme family/mode, custom colors, fonts |

---

## Source of truth in code

| Concern | File |
|---------|------|
| Searchable field catalog | [`src/ui/settings-catalog.ts`](../../src/ui/settings-catalog.ts) |
| Section IDs & nav | [`src/ui/settings-page-types.ts`](../../src/ui/settings-page-types.ts) |
| Section renderers | [`src/ui/settings-sections.ts`](../../src/ui/settings-sections.ts) |
| Config normalization | [`server/config/validators.js`](../../server/config/validators.js) |
| Default meta scaffold | [`server/config/home.js`](../../server/config/home.js) |
| Tool definitions | [`src/tools/definitions.ts`](../../src/tools/definitions.ts) |

---

## Agent settings tools

`search_settings` finds a field by name; `get_settings` reads its value with secrets redacted. The agent can open Settings for the user to make changes. See the [settings tool guidance](../../src/chat/prompts/tool-usage/manage-settings.md).

**Registry:** [`src/settings/field-registry.ts`](../../src/settings/field-registry.ts) maps catalog keys → `config.json`, `tools.json`, `search.json`, etc. Generated server mirror: `server/settings/registry-manifest.json` (`npm run settings-registry:generate` / `prebuild`).

**HTTP API:** `GET /api/settings/catalog`, `POST /api/settings/read`, `POST /api/settings/update` ([`server/settings/middleware.js`](../../server/settings/middleware.js)).

**Client sync:** [`src/settings/client-sync.ts`](../../src/settings/client-sync.ts) applies `clientPatches` (notifications, theme), refreshes settings sections, dispatches `minnow:settings-changed`.

Implementation: [`src/ui/settings-agent-center.ts`](../../src/ui/settings-agent-center.ts).
