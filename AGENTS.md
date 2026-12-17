# AGENTS.md

Guidance for AI coding agents (Cursor, Claude Code, etc.) working in the Minnow repo.

## Overview

Minnow is a **Vite + TypeScript SPA** plus a **Node tool server** (`server.js`) and an **Electron shell** (Minnow Shell). It is a full agentic **development workspace** — editor, agents, terminal, git, issues, planning, knowledge, and local model hosting in one app — running on LM Studio and other OpenAI-compatible providers. The surfaces share one chat engine, one tool set, one session store and one workspace root; that shared spine is the product, so changes that break it matter more than they look.

**Code is the product surface.** Every other app supports work done there; when a change is ambiguous, favour the build loop over rail completeness. Product framing lives in [`PRODUCT.md`](PRODUCT.md).

- **One agent, no composer modes.** Every chat runs the same agent with the same tools. General/Build/Plan/Debug became the workflow skills **`/ask`** (turn clamp `read-only`), **`/plan`** (clamp `plans`: writes only under `documentation/plans/`) and **`/debug`** (`src/skills/{ask,plan,debug}/`); onboarding is a skill too. `/factory` is a portable skill that guides the agent through implementing and verifying a plan in the current checkout. Mode ids stay valid in the persisted schema (`normalizePersistedModeId`; `'desktop'`/`'email'` → general, `'super-plan'` → plan) so old records load, but tools are not gated by mode (`filterToolsByMode` is a pass-through) and work agents are not picked from the mode. Design: [`documentation/plans/unified-agent-and-permissions.md`](documentation/plans/unified-agent-and-permissions.md).
- **One engine.** Every chat runs on the server engine (`server/chats/service.js` → `preparation.js` → `server/runner/turn-runner.js`). A new renderer chat is an empty root that its first human send adopts (`src/chat/server-chat.ts`); chats with history from the retired renderer engine are read-only. There is no renderer turn loop, no promotion route, no JSON session store and no execution kill switch; programmatic sends use `sendProgrammaticChatText`. Undo/rewind was removed on purpose — do not bring it back. Guard: `test/chat/renderer-engine-removed.test.mjs`.
- **One permission level** — Manual / Auto (default) / Full access — for every tool, shell command, URL, MCP server and plugin, on the renderer gate, the server chat policy and the headless runner. Shared pure module: [`src/lib/permissions.mjs`](src/lib/permissions.mjs) (`classifyToolCall`, `decidePermission`). The floor (`~/.minnow/.key`, secret stores) denies even in Full. Grants are chat-scoped only; there is no browser-origin allowlist. There are no per-tool permission or availability settings. The live catalog and runtime requirements determine availability; legacy tools.json permission/enabled maps are ignored.
- **Built-in tools** (counts derive from the [generated inventory](documentation/contributor/architecture-inventory.md)) across web / utility / files / git / code / agents / browser / lsp ([`src/tools/definitions.ts`](src/tools/definitions.ts)). Includes `issue_*` tools and the read-only `minnow_docs_*` tools (search the shipped user manual under `documentation/manual/` only). No entries carry an `appId`; the shipped catalog is inventoried from its registry. V1 board tools (`board_init` and siblings) were deleted in MIN-715.
- **Built-in slash skills** (see the generated inventory): core helpers (`git-commit`, `code-review`, `fix-ci`, `ask-user`, `kickoff`, `plan-work`, `factory`, …), `impeccable` (default-on), `caveman`, `ui-designer`, `frontend-design`, `partymode`, `build-plugin`. Third-party packs — including the **Matt Pocock pack** (19 skills) — install from **Settings → Skills Library**; nothing else is bundled. See [`documentation/context.md`](documentation/context.md) § Skills.
- **Minnow apps — released:** **Code** (the primary surface and default after picking a project), Source Control, Models, Brain, Automations (app id `scheduler`), **Issues**, Settings — all `core` (not user-disableable). Legacy `#/app/chat` redirects to `#/app/code/chat`. Registry: [`src/os/app-registry.ts`](src/os/app-registry.ts).
- **Persistence** lives under `~/.minnow` when the tool server runs.

The **authoritative reference** is [`documentation/context.md`](documentation/context.md) — read it before touching unfamiliar subsystems. Product overview: [`README.md`](README.md). Setup and scripts: [`documentation/contributor/setup-from-source.md`](documentation/contributor/setup-from-source.md) and [`documentation/contributor/commands.md`](documentation/contributor/commands.md). Full doc index: [`documentation/`](documentation/README.md).

**Plugin packages:** Settings → Plugins manages live API v1 packages (tools, encrypted connection fields, sandboxed panels, namespaced skills). Agent tooling: `plugin_inspect`, `plugin_manage`, `/build-plugin`. Native handlers are trusted local code in disposable workers, not an OS security sandbox. Contract: [`documentation/manual/plugins.md`](documentation/manual/plugins.md).

## Running the app

- **`npm start`** is the recommended dev command — Vite + the Node tool server on port **9473** (or next free port if `PORT` is set) and **launches the Electron desktop shell by default**. `MINNOW_BROWSER=1` opens the system browser instead; `BROWSER=none` or `MINNOW_HEADLESS=1` suppresses auto-open. `npm run desktop` / `npm run electron:dev` are HMR-friendly Electron aliases.
- **`npm run dev`** is Vite-only (no tool server) — fine for pure UI work, but most tool-dependent features won't function.
- **Headless CLI:** `minnow run --prompt "…"` (or `npm run minnow:run -- --prompt "…"`) drives the same generations + server tools without the SPA. Requires `npm start` (or `--start-server`). See `minnow run --help`.
- **Backup CLI:** `minnow backup` / `minnow restore` run the backup engine against the Minnow home with no server (`--help` on each). Test them with `MINNOW_HOME` pointing at a scratch folder, never the live profile.
- Health checks: `curl http://localhost:9473/api/tools/ping`, `/api/config/ping`, `/api/memory/ping`, `/api/brain/ping` (substitute your `PORT` if overridden).
- **LM Studio headless daemon** (`llmster`): install with `curl -fsSL https://lmstudio.ai/install.sh | bash`; `lms daemon up && lms server start`; `lms get <model> -y`; `lms load <model> -y`. CLI at `~/.lmstudio/bin/lms`.

## Testing

- **`npm test`** runs the full suite via [`test/run-all.mjs`](test/run-all.mjs) — auto-discovers `test/**/*.test.{js,mjs,mts,ts}` and batches by runner (`node --test`, `tsx` + [`test/test-loader.mjs`](test/test-loader.mjs)). New test files under `test/` are picked up with zero `package.json` edits.
- **`npm run test:check-coverage`** fails if any discoverable test file is not covered (CI gate).
- **CI:** [`.github/workflows/ci.yml`](.github/workflows/ci.yml) on every PR + push to `main` — `npm ci`, `test:check-coverage`, `npx tsc --noEmit`, `npm test` (Windows + Ubuntu + macOS), plus fast Ubuntu jobs **product wiki** (`npm run test:product-wiki`) and **architecture inventory**. Enable branch protection per [`.github/BRANCH_PROTECTION.md`](.github/BRANCH_PROTECTION.md).
- **`npx tsc --noEmit`** for type checking (no separate ESLint config).
- Scoped suites: `npm run test:memory|brain|engine|lsp|mcp|browser|skills|attachments|benchmark|webhooks|notifications|voice|servers|plugins|terminal-pty|ui-designer|scheduler|backup|onboarding|issues|sub-agents`. See `package.json` for exact globs.
- Many TS/UI suites run under `tsx` with `--import ./test/test-loader.mjs` (the loader stubs `.css` and xterm). Some use `--experimental-test-module-mocks`.

## Building & packaging

- **`npm run build`** → `tsc && vite build` → `dist/`. The `prebuild` step generates `src/skills/builtin-manifest.json`.
- **`npm run package`** → build + `electron:build` + `electron-builder` (Windows NSIS → `release/`). `package:dir` produces an unpacked directory.
- **Headless runner bundle:** an installed build ships neither tsx nor `src/**/*.ts`, so Automations jobs there spawn `dist-headless/minnow-run.mjs` — `src/headless/cli-main.ts` bundled by `npm run headless:build`, which every `package*` script runs. Anything `src/headless/` imports must bundle for plain Node (`test/headless/bundle.test.mjs`).

## Performance budgets (MIN-400)

Perf regressions fail CI the same way as `impeccable:detect` — loudly and with numbers.

- **Bundle ceilings** live in [`budgets.json`](budgets.json) (entry JS/CSS, largest lazy JS chunk, total `dist/assets` excluding benchmark data packs). After `npm run build`, run `npm run check:performance-budgets` (or `npm run report:bundle-size -- --check`). Breaches print the chunk name and KB delta vs the limit and vs [`scripts/bundle-size-baseline.json`](scripts/bundle-size-baseline.json).
- **Raising a budget** requires editing `budgets.json` in the same PR with a short rationale in the commit/PR body, then refresh the baseline: `npm run build && node scripts/check-performance-budgets.mjs --update-baseline`.
- **Startup** is measured at `markAppReady()` ([`src/boot/app-ready.ts`](src/boot/app-ready.ts)); boot metrics surface in the dev console when `MINNOW_DEBUG=1`, under Settings → About → Performance diagnostics, and in CI via the happy-dom harness (`test/boot/boot-budget-ci.test.mts`).
- **Long tasks (dev only):** with `MINNOW_DEBUG=1`, main-thread stalls ≥100ms log to the console (`src/boot/long-task-observer.ts`) — local only, no telemetry.

## Key gotchas

- **Preview overlays:** call `markPreviewOccluder(root, kind)` from `src/ui/preview-occlusion.ts` on visible menu/dialog/panel/notification roots (`mn-occludes-preview`); unmark on close if reused. Roots must receive pointer events where they paint. Native guests pause only for actual overlap. Use `holdPreviewGuestHidden` only for unmeasurable surfaces such as `::picker(select)`.
- `postinstall` runs `scripts/sync-impeccable-skill.mjs` (vendors the Impeccable skill) and `scripts/ensure-electron.mjs`. Both are expected and idempotent.
- **Browser-only tools** (`get_datetime`, `calculate`, `ask_question`, sub-agent tools, mode handoff, `browser_*`) run client-side; calling them via `POST /api/tools` returns "Not implemented".
- `browser_*` automation requires the Electron shell; the global permission level governs navigation and actions. It is hidden in a plain browser tab.
- The `[providers] fetch failed` log on startup is normal without LM Studio (provider discovery can't reach `localhost:1234`).
- **Streaming SSE** is parsed in [`src/api/sse-parse.ts`](src/api/sse-parse.ts) (event boundaries + glued JSON); non-streaming fallback uses `parseCompletionResponseBody` — do not call `Response.json()` on the generations shim. Some non–OpenAI providers (e.g. `llmster`) may still yield empty text; verify the provider's `chatCompletionsPath` is `/v1/chat/completions`.
- **Secrets are encrypted** at rest with `~/.minnow/.key`. Deleting/rotating the key makes existing encrypted secrets unrecoverable.
- **Backup catalog:** a new top-level entry in `~/.minnow` must be added to a category in [`server/backup/catalog.js`](server/backup/catalog.js) or to its `NEVER_BACKED_UP` list — `test/backup/catalog.test.mjs` fails otherwise. Anything encrypted under `.key` travels only in passphrase-protected backups; never add a path that puts `.key` or a decrypted secret into a plaintext one. A restore is staged, then swapped in at boot by `applyPendingRestore()` before any store opens the home — never overwrite the home in place, and keep `server/backup/restore-apply.js` free of store imports.
- **Path safety:** file/git tools resolve under the workspace root unless `TOOLS_ALLOW_ALL_PATHS=1`.
- **Phone access** is opt-in under **Settings → Devices** and applies live (no restart). The desktop listener is always loopback; phones arrive on the separate home-network listener (`0.0.0.0:9480`, `MINNOW_LAN_PORT`, `MINNOW_NETWORK=lan` forces it on) or the built-in Tailscale listener. Requests are tagged by the listener that accepted them (`server/network/ingress.js`) — never decide "is this the host" from the peer address. Contract: [`documentation/contributor/remote-devices.md`](documentation/contributor/remote-devices.md).
- **Release gating:** an app is only reachable when `releaseState: 'released'` in [`src/os/app-registry.ts`](src/os/app-registry.ts). New or unfinished apps ship `hidden` first.
- **`/plan` clamp** denies mutating file edits and git writes; allows `save_file` and targeted edits under `documentation/plans/` only (`decidePermission` clamp + `plan-write-guard.ts`). **Issue tools stay allowed** under the clamp, except `issue_delete`.
- **Lazy tools:** `server/runner/tool-exposure.js` sends one fixed list per chat: the lean core (`server/runner/lazy-tools.js`), `search_tools` (its description carries a capability index of every deferred family; its result returns schemas) and `call_deferred_tool`. Nothing is appended mid-chat; a direct call to a permitted deferred tool also runs. Keep `CORE_TOOL_NAMES` stable — it is the provider prompt-cache prefix.
- **Chat speed:** `node scripts/bench-chat.mjs` measures Minnow's own per-turn overhead against an instant scripted model in a scratch home; `test/chats/chat-speed-gate.test.mjs` fails CI if a covered save spawns Git, the tool list changes mid-chat, or latency regresses. Per-turn context goes in the user message (`prepared.turnContext`), never the system prompt.
- **GitHub in agent chats:** when tools include `execute_command`, the composed system prompt appends **`github-cli`** guidance — use the local **`gh`** CLI for this repo's PRs, issues, and CI; do not scrape github.com via browser or web-fetch tools (MIN-558).

## Conventions

- Match the surrounding code's style, naming, and comment density.
- Application CSS uses `--mn-*` tokens; hex/rgba literals live only in [`src/styles/tokens.css`](src/styles/tokens.css). See [`DESIGN.md`](DESIGN.md).
- Keep [`documentation/context.md`](documentation/context.md) updated when you ship a feature that changes architecture, APIs, or storage.
- **User-facing docs describe what ships.** `documentation/manual/` and `README.md` cover the build a reader installed — no competitor comparisons, no "replaces X", nothing in the future tense. Direction goes in [`documentation/ROADMAP.md`](documentation/ROADMAP.md), which is the only page allowed to discuss unshipped work. Release-gated apps are an implementation detail: keep them out of the manual and the README.

## Cursor Cloud specific instructions

Dependencies are already installed by the startup update script (`npm install`). Notes below are non-obvious caveats for running/testing in the headless cloud VM; standard commands live in [setup-from-source.md](documentation/contributor/setup-from-source.md) and [commands.md](documentation/contributor/commands.md).

- **Headless startup:** the VM has no display/Electron GUI. Start the stack with `MINNOW_HEADLESS=1 BROWSER=none MINNOW_DEV_TOKEN_IN_HTML=1 npm start` and open the SPA at `http://localhost:9473` in the in-VM browser (without `MINNOW_DEV_TOKEN_IN_HTML=1` the page is not signed in and shows **Open Minnow from the app**). Plain `npm start` tries to launch the Electron desktop shell.
- **API auth gate:** every `/api/*` call needs the per-boot token — `curl -H "X-Minnow-Token: $(cat ~/.minnow/session-token)" http://localhost:9473/api/tools/ping`. A tokenless request returns `401` (the gate working), not a broken server.
- **Chatting without LM Studio:** run `node scripts/fake-model-server.mjs --port 18765` for an OpenAI-v1 stub. Register the stub and set it active: `POST /api/providers` with `{"id":"local-fake","label":"Local Fake (dev)","baseUrl":"http://127.0.0.1:18765","apiKind":"openai-v1"}`, then `POST /api/providers/local-fake/set-active`. A general-mode chat then streams the stub's default reply (`Done.`).
- **Benign startup noise:** `[servers] auto-provision searxng failed: tar: This does not look like a tar archive` is expected in the network-restricted VM and does not block the server.
- **Test suite reality:** `npm test` runs end to end, but a small number of tests currently fail on `main` for reasons unrelated to environment setup (in-code default/fixture spec drift — e.g. `test/config/editor-ai-completion-meta.test.js`, the fake LSP formatting fixture). Don't assume a fully green suite; scope expectations to the area you touch.
- **Fixture side effects:** the scratch Minnow homes under `test/fixtures/` (`lsp-*-home`, `mcp-secrets-home`) are runtime-generated — tests wipe and rebuild them each run, and they are gitignored (SQLite DBs, configs, diagnostics logs, secrets). No need to reset them before committing. If any other tracked fixture gets dirtied, reset with `git checkout -- test/fixtures/ && git clean -fd test/fixtures/`.
