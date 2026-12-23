# Command reference

Every npm script, the headless CLI, smoke/maintenance scripts, and environment variables. Source of truth: [`package.json`](../../package.json). Setup from source: [setup-from-source.md](setup-from-source.md). System map: [architecture.md](architecture.md) and [`../context.md`](../context.md).

For UI key bindings (composer, editor, file tree, terminal), see [Keyboard shortcuts](../manual/reference/keyboard-shortcuts.md).

## Running & building

| Command | Description |
|---------|-------------|
| `npm start` | **Recommended.** `node server.js` → Vite + tool server + `~/.minnow` APIs + Electron desktop shell. |
| `npm run dev` | Vite only (UI/HMR). Most server features unavailable. |
| `npm run desktop` | Alias for `electron:dev`. |
| `npm run electron:dev` | `concurrently` Vite (HMR, `MINNOW_ELECTRON=1`) + Electron via `scripts/electron-dev.mjs`. |
| `npm run electron:build` | Compile the Electron main/preload (`electron/tsconfig.json`) + rename preload + write `electron/dist/package.json` version stub. |
| `npm run headless:build` | Bundle `src/headless/cli-main.ts` into `dist-headless/minnow-run.mjs` — the `minnow run` entry an installed build spawns for Automations jobs. Every `package*` script runs it; run it by hand only to inspect the bundle. |
| `node scripts/verify-github-update-feed.mjs` | Compare GitHub `latest*.yml` sizes to attached installers (`v<package.json version>` or pass a tag). |
| `npm run electron:prod` | Full build + Electron build, then run the packaged main against `dist/`. |
| `npm run build` | `tsc && vite build` → `dist/`. `prebuild` regenerates `src/skills/builtin-manifest.json`. |
| `npm run preview` | `vite preview` of the production build (no tool API). |
| `npm run package` | Build + Electron build + **electron-builder** installer → `release/pkg` (Windows NSIS, macOS dmg/zip, plus `latest.yml` auto-update feed metadata; never uploads — see [releasing](../maintainer/releasing.md)). |
| `npm run package:win` / `package:mac` / `package:linux` | Package a single platform. On Windows/macOS, **AppImage** needs Docker — use `npm run package:linux:docker`. `package:win` / `package:linux` run `sandbox:ensure-helper` first (Linux ELF for Landlock; WSL build on Windows). |
| `npm run package:server` | Package `minnow serve` for Linux with its own Node → `release/server/Minnow-Server-<version>-linux-<arch>.tar.gz`. Run it on a fresh `npm ci`: electron-builder rebuilds native packages for Electron in place, and the script stops if SQLite does not load in Node. `--no-build` (on `scripts/package-server.mjs`) reuses existing build output. |
| `npm run package:dir` | Same, unpacked directory (`--dir`). |
| `node scripts/verify-packaged-agent-conversations.mjs --app-dir <unpacked-app-directory>` | Check the supplied app's ASAR runtime, native SQLite, canonical transcript, archive, composer bundle, prompt assets, manual assets and shutdown using a temporary home. Makes no inference calls. A missing app or incomplete receipt fails the check. |
| `npm run package:clean` | Remove previous unpacked applications from `release/pkg/` and the legacy `release/win-unpacked/` directory. Packaging and cleanup check for apps running from these output folders and ask you to close the affected copy. |
| `npx tsc --noEmit` | Typecheck only. |

## Generated artifacts

`prebuild` runs these automatically before `npm run build`; run them by hand when you change a source of truth and want the generated file refreshed without a full build.

| Command | Regenerates |
|---------|-------------|
| `npm run wiki:generate` | `server/product-wiki/catalog.json` from `documentation/` — **run after editing any wiki page** |
| `npm run test:product-wiki` | Catalog sync + manual copy gates (also CI job **product wiki**; not part of `npm test`) |
| `npm run wiki:stage` | Stages the GitHub Wiki tree (see [wiki-publishing](../maintainer/wiki-publishing.md)) |
| `npm run settings-registry:generate` | `server/settings/registry-manifest.json` from the settings catalog |
| `npm run skills-library:index` | Skills Library index |
| `npm run check:icons` | Fails when an icon reference has no asset |

## Headless CLI (`minnow run`)

`minnow` runs from a source checkout: [`bin/minnow.mjs`](../../bin/minnow.mjs), or `npm run minnow:run -- …` for `run`. An installed build has no `minnow` command; it carries a bundled copy of the `run` entry (`dist-headless/minnow-run.mjs`) that only Automations jobs spawn.

| Command | What it does | Needs |
|---------|--------------|-------|
| `minnow run` | One agent turn through the server chat engine, without the SPA | A running Minnow (`npm start`) or `--start-server`; `tsx` from the checkout's dependencies |
| `minnow serve` | One Minnow host without a window, plus `--install` / `--uninstall` for a systemd user service | The built app (`dist/`, `electron/dist/`, `dist-headless/`) |
| `minnow link` / `minnow status` | Ask the running Minnow for a connect link or its addresses | The running host and its `session-token` |
| `minnow backup` / `minnow restore` | The backup engine, run directly against the Minnow home | Plain Node and the checkout's dependencies; no server |
| `minnow mcp` | A stdio MCP bridge for another agent | A running Minnow. See [MCP hub setup](../manual/extend/mcp-hub.md) |

`minnow run` drives the same server engine, tools and session store as the app. Entry: `bin/minnow.mjs` → `src/headless/cli-main.ts` through `tsx`.

```bash
minnow run --workspace . --prompt "Summarize README.md" --json-out run.json

# Read-only investigation: put the workflow skill in the prompt
minnow run --workspace . --prompt "/ask Where is the retry policy defined?"

# or via npm
npm run minnow:run -- --prompt "Reply OK" --json
```

Flags (`minnow run --help` is authoritative):

| Flag | Purpose |
|------|---------|
| `--prompt <text>` / `--stdin` | The user message, or read it from stdin. Start it with `/ask`, `/plan` or `/debug` for a workflow skill. |
| `--workspace <dir>` | Workspace main folder for file and Git tools (absolute or cwd-relative). Its added folders come with it. |
| `--add-dir <dir>` | Add a folder to the workspace before the run. Repeatable; needs `--workspace`. The folder stays added. |
| `--model <id>` / `--provider <id>` | Override the model and provider. |
| `--agent <id>` | Work agent to use, such as `builder` or `planner`. |
| `--mode <id>` | Legacy chat mode id. Every value runs the same agent; `plan` also limits writes to `documentation/plans/`. Prefer `/plan` in the prompt. |
| `--base-url <url>` | Server origin (default `http://localhost:9473`). |
| `--start-server` | Spawn `node server.js` with `BROWSER=none` when the server does not answer. |
| `--server-timeout <s>` | Seconds to wait for the server (default 30). |
| `--token <token>` | Session token. Default: `MINNOW_TOKEN`, then `session-token` in the Minnow home. |
| `--minnow-home <dir>` | `MINNOW_HOME` for the `--start-server` child. |
| `--json` / `--json-out <file>` | Print the result JSON to stdout, or write it to a file. |
| `--stream` / `--stream-json` | Stream agent text, reasoning and tool activity, or runner events as JSON lines. Neither combines with `--json`; use `--json-out` for the result. |
| `--quiet` | Suppress the final reply on stdout (logs stay on stderr). |
| `--persist-chat` + `--chat-id <id>` | Save the transcript in the Minnow home's sessions. `--chat-name <label>` sets the sidebar title (default `Headless run`). |
| `--chat-action send\|queue\|steer` | Message an existing managed chat (`--chat-id`). `--client-request-id <id>` retries a receipt without duplicates; `--wait-timeout <s>` bounds the wait, and expiry keeps accepted work running. |
| `--allow-chat-create` | Let the agent open new top-level chats without asking (used by Automations). |
| `--scheduler-run` | Automations job context: skip routine `memory_save` calls. |
| `--auto-reject-questions` | Answer `ask_question` with a non-interactive error (the default). |
| `--no-approval` | Deprecated; accepted and ignored. |

The global permission level (Manual / Auto / Full access) applies to every run; nobody can answer an approval, so actions that would ask are refused. Use `--provider minnow-library --model "mtplx:<repo-id>"` for an MTPLX row in My Models (or its `gguf:` / `mlx:` library ID); the server reuses or loads the model with its saved engine preference. Explicit CLI choices override work-agent defaults, and unknown providers or unavailable models fail clearly. Automations runs use the same binding behaviour.

Exit codes: `0` success, `1` run failed, `2` usage, `3` server unavailable, `4` workspace invalid, `124` wait timeout, `130` interrupted.

## Concurrent chat regression checks

Run `node scripts/benchmark-concurrent-chats.mjs --scenario check` with an installed Chromium browser. Set `MINNOW_BROWSER_PATH` to select one. Add `--electron` to run the same fixture in a hidden window using the repository’s Electron build and a disposable user-data directory. The driver creates a temporary profile, builds a chat fixture with production styles and uses synthetic transcripts. It needs no provider credentials. Use `--output /tmp/chat-results.json` for machine-readable measurements.

| Scenario | Workload |
| --- | --- |
| `baseline` | Short Compact and long Compact and Full conversations, including traversal to the beginning |
| `check` | Expansion, eviction, disclosure restoration, a tenfold history comparison, switching and exact settlement |
| `matrix` | 1, 4, 8, 16 and 32 simultaneous streams in both views, 60 seconds per case |
| `soak` | 16 streams for an hour with switches and post-GC samples every 40 seconds |

`--seconds N` changes the duration per case. A shortened soak under an hour skips the endurance heap gate. CI uses `check --structural` to enforce correctness and DOM bounds independently of host timing. Omit `--structural` on a controlled machine to enforce timing through 16 streams. The driver reports 32 as an overload observation. Input and streaming timings end at a renderer animation frame. Browser layout and task totals also include mount, traversal and settlement. The separate `node --test test/chats/concurrent-delivery.test.mjs` exercises server admission, cancellation, retry receipts and provider queuing with a loopback provider.

## Account chat latency benchmark

`node scripts/benchmark-chat-latency.mjs --account --samples 3 --output /tmp/chat-latency.json` runs synthetic cold/warm replies and a tool round through installed CLI adapters and configured API providers. `--account` explicitly enables billable inference using existing logins/keys. Override targets with `--targets '[{"providerId":"codex-cli","model":"gpt-6-luna","kind":"codex"},{"providerId":"opencode-go","model":"gpt-6-luna"}]'`; omit `kind` for API targets and use `"claude"` for Claude Code or `"cursor"` for Cursor Agent. `--restart` adds a CLI follow-up after closing its process to measure checkpoint recovery. The script uses a temporary workspace, cleans its native sessions, records failed targets, and does not save chats. Measurements end at the local generation subscriber, before browser paint. Compare distributions across runs: native instructions, account routing and upstream load differ even for the same model.

## Opt-in MTPLX lifecycle audit

With a running scratch `MINNOW_HOME` host and an unused installed model/port:

```bash
node scripts/audit-mtplx-lifecycle.mjs \
  --base-url http://127.0.0.1:19473 --home /tmp/minnow-audit-home \
  --library-id "mtplx:Publisher/Model" --port 19488 \
  --output /tmp/mtplx-lifecycle.json
```

This performs real inference, kills its verified owned daemon to check restart, and tests direct-client traffic across idle windows. It rejects the live profile and existing serves, preserves external daemons, stops its own processes in `finally`, and writes a result manifest without credentials. It requires installed MTPLX weights and takes about two minutes; it is separate from `npm test`.

## Backup and restore CLI (`minnow backup`, `minnow restore`)

The same engine as **Settings → Data and privacy → Backups**, run directly against the Minnow home (`MINNOW_HOME` or `~/.minnow`). No server is needed and it is plain Node, without `tsx`. Entry: [`bin/minnow.mjs`](../../bin/minnow.mjs) → [`server/backup/cli.js`](../../server/backup/cli.js). User-facing behaviour: [Backup and restore](../manual/reference/backup-and-restore.md). Test it with `MINNOW_HOME` pointing at a scratch folder, never the live profile.

```bash
# Encrypted, with credentials; the passphrase comes from the environment, never argv
MINNOW_BACKUP_PASSPHRASE='…' minnow backup --out /mnt/backups --passphrase-env MINNOW_BACKUP_PASSPHRASE

# Categories and their sizes
minnow backup --list

# Preview a backup (changes nothing), then restore it
minnow restore /mnt/backups
minnow restore /mnt/backups --yes --passphrase-env MINNOW_BACKUP_PASSPHRASE
```

`minnow backup`:

| Flag | Purpose |
|------|---------|
| `--out <path>` | Folder or `.mnbak` file to write. Default: `Documents/Minnow Backups` (or `~/Minnow Backups` without a Documents folder). |
| `--passphrase-env <VAR>` | Encrypt with the passphrase in this environment variable. Required to include credentials and the encryption key. |
| `--include <ids>` / `--exclude <ids>` | Comma-separated categories. `--include` replaces the selection saved in `backup.json`. |
| `--list` | Show the categories and their sizes, then exit. |
| `--json` | Print the result as JSON. |

Without `--passphrase-env` the backup is unencrypted and leaves out credentials, the encryption key and Automations job prompts, and the command says so.

`minnow restore <file or folder>`:

| Flag | Purpose |
|------|---------|
| `--passphrase-env <VAR>` | Passphrase for an encrypted backup. |
| `--only <ids>` | Comma-separated categories to restore (default: everything in the backup). |
| `--yes` | Restore. Without it the command only prints the preview. |
| `--stage-only` | Unpack and verify, but apply at the next Minnow start. |
| `--undo` | Undo the last restore. |
| `--cancel` | Drop a restore that is waiting for a restart. |
| `--json` | Print the result as JSON. |

- Given a folder, the newest backup in it is used.
- The backup is unpacked and verified beside the current data first. Replaced data moves to `pre-restore/` in the Minnow home; nothing is overwritten in place.
- If no Minnow host has the home open (see `run/host.json`, written by [`server/runtime/host-lock.js`](../../server/runtime/host-lock.js)) the restore applies at once; otherwise at the next start, through `applyPendingRestore()`.
- Exit codes: `0` success, `1` failure (message on stderr), `2` usage.

## Tests

`npm test` discovers test files and chooses a runner for each. New test files are included automatically. `npm run test:check-coverage` fails if a file would be orphaned. Run `npm test -- --shard 1/3` to reproduce one CI shard locally. Worker parallelism defaults to `min(26, availableParallelism())`. Override it with `MINNOW_TEST_CONCURRENCY`. See [`test/run-all.mjs`](../../test/run-all.mjs) and [`test/test-config.mjs`](../../test/test-config.mjs).

**Memory:** every runner preloads [`test/assert-dom-safe.mjs`](../../test/assert-dom-safe.mjs). Without it a *failing* `assert.equal(document.querySelector('.x'), null)` hands a happy-dom node to node:assert, which inspects it at `depth: 1000` and Myers-diffs the result — synchronous, unbounded typed-array allocation that `--max-old-space-size` cannot cap, and enough to freeze a 64 GB workstation from a single test process (measured: one child at 49 GB and still climbing). The guard compares DOM operands itself and reports a short descriptor (`<section.board-root>`) instead. Do not remove the preload, and prefer `assert.ok(!el)` over comparing elements when adding assertions.

**CI (MIN-383).** Pull requests and pushes to `main` run the full suite in one Ubuntu job and three parallel jobs each on Windows and macOS. The first job for each platform also checks test discovery, icons, and TypeScript. The aggregate **`typecheck + tests`** check requires all seven jobs to pass. See [the CI workflow](../../.github/workflows/ci.yml) and [branch protection](../../.github/BRANCH_PROTECTION.md).

Scoped suites (each delegates to `node test/run-all.mjs --suite <name>`):

| Command | Area |
|---------|------|
| `npm run test:memory` | Memory store + API |
| `npm run test:brain` | Brain wiki / CORTEX |
| `npm run test:engine` | Retrieval engine |
| `npm run test:lsp` | LSP integration |
| `npm run test:mcp` | MCP servers |
| `npm run test:browser` | CDP / browser preview tools |
| `npm run test:skills` | Skills loader + clients |
| `npm run test:impeccable` / `test:skills-impeccable` | Impeccable skill + `/impeccable` |
| `npm run test:attachments` | Workspace refs + document readers |
| `npm run test:research` | Deep research |
| `npm run test:benchmark` | Benchmark app |
| `npm run test:evals` | Eval harness |
| `npm run test:webhooks` | Outgoing webhooks |
| `npm run test:notifications` | Notification inbox |
| `npm run test:servers` | Managed server processes |
| `npm run test:plugins` | Tool plugin scan/loader |
| `npm run test:terminal-pty` | Terminal PTY session (live server) |
| `npm run test:ui-designer` | UI Designer agent |
| `npm run test:settings` | Settings registry |
| `npm run test:sub-agents` | Sub-agent scheduling, journals, and renderer integration |
| `npm run test:check-coverage` | Orphan test detection (also in CI) |

Most TS/UI suites run under `tsx` with `--import ./test/test-loader.mjs` (stubs `.css` + xterm); some use `--experimental-test-module-mocks`.

## Skill maintenance

| Command | Description |
|---------|-------------|
| `npm run impeccable:sync` | Re-vendor Impeccable into `src/skills/impeccable/`. |
| `npm run impeccable:update` | Update upstream Impeccable, then re-sync. |
| `npm run impeccable:detect` | Anti-pattern scan of `src/` + `index.html` (exit `2` = issues found). |
| `npm run caveman:sync` | Refresh the upstream Caveman `SKILL.md`. |
| `npm run matt-pocock-skills:sync` | Re-vendor the Matt Pocock skill pack. |
| `node scripts/build-benchmark-packs.mjs` | Rebuild benchmark task packs into `public/benchmark-packs/` (no npm alias). |
| `npm run report:bundle-size` | Print production chunk sizes from `dist/assets` (run after `npm run build`). |
| `npm run report:bundle-size:ci` | Same as above; exits non-zero when entry chunk exceeds 1500 KB or data packs ship as JS. |

## Fake model server

`npm run fake-model` starts a local OpenAI-compatible stub. The optional `--register` flag adds the provider to the dev profile.

## Smoke scripts

Run with the server up (default port 9473 — substitute yours). API calls need the per-boot session token from `~/.minnow/session-token`:

```bash
npx tsx scripts/sa16-smoke.mjs http://localhost:9473       # general/sub-agent smoke
node test/terminal-stream.test.mjs http://localhost:9473   # terminal stream API
npx tsx scripts/step16-memory-smoke.mjs http://localhost:9473
```

Other `scripts/*.mjs` cover stepwise feature smokes, Electron launch, token/CSS generation, and migrations — see the [`scripts/`](../../scripts/) folder.

## Environment variables

| Variable | Effect |
|----------|--------|
| `PORT` | Server/Vite port (default 9473, falls back to next free). `5173` is ignored and coerced to 9473 — it's reserved for dev servers in your workspace. |
| `MINNOW_HOME` | Override the `~/.minnow` data directory. |
| `MINNOW_BROWSER=1` | Open a system browser tab instead of the Electron shell. |
| `MINNOW_HEADLESS=1` / `BROWSER=none` | Don't auto-open any window. |
| `MINNOW_ELECTRON=1` | Internal flag set when running under Electron. |
| `TOOLS_ALLOW_ALL_PATHS=1` | Let file/git tools resolve outside the workspace root (use with care). |
| `MINNOW_OAUTH_REDIRECT_BASE` | Override the OAuth redirect base URL. |
| `MINNOW_NETWORK` | `lan` forces the home-network listener on at boot (Settings → Devices toggles it live). The desktop server always binds loopback. On Windows, allow inbound TCP on the home-network port in Firewall if phones cannot connect. See [remote-devices.md](remote-devices.md). |
| `MINNOW_LAN_PORT` | Home-network listener port (default 9480). It never falls back to another port. |
| `MINNOW_TAILNET_BIN` | Path to the built-in Tailscale helper (or a `.mjs` stand-in in tests). |
| `MINNOW_DEBUG` | Enables verbose logging and development diagnostics. |
| `MINNOW_I_UNDERSTAND_UNSAFE_AUTOMATION` | Allow UI-only tools in headless runs. |
| `MINNOW_PLUGIN_UNSAFE` | Allow unsigned/unsafe tool plugins. |
| `MINNOW_TTS_USE_COMPILE` | Opt into compiled TTS path. |
| `MINNOW_TEST` | Set during test runs. |
