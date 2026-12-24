# Agent Browser v2: one private browser per agent, plus the user's browser

Status: design, not started. Replaces [`agent-browser-usability.md`](agent-browser-usability.md), whose milestones (native host, Take control, Guide) are dropped.

## The short version

- **Each agent gets its own private browser.** That covers a chat's main agent and every sub-agent. It is created the first time the agent calls a browser tool, never before.
- **The browser stays out of sight.** There is no viewer window, no Watch / Guide / Take control, no tab reservation and no leases. The agent navigates, reads, clicks and takes screenshots, and the screenshots come back to the model as tool results.
- **No tab limit and no reservation.** The agent opens and closes tabs as it likes. `tab` is optional on every call and defaults to the current tab.
- **The browser closes when the agent's run ends.** That holds for every way a run can end: it finishes, it's stopped, it crashes, or the server shuts down. Before closing, its cookies, storage and open tabs are saved to a per-chat cache. When the chat starts again and the agent next calls a browser tool, the browser comes back as it was.
- **Separately, the agent can use the user's own browser** (the Code preview pane) to *show the user something*: open a page, put it in front of them, screenshot it, and work in the tabs it opened. Those tabs belong to the user and stay open after the turn.
- **One shared Chromium process per Minnow server.** Each agent's browser is an isolated *browser context* inside it, with its own cookie jar and storage. Today every tab launches a whole Chrome process.

## Why the current system is broken

These are traced in the current code, not guessed.

| Problem | Cause |
| --- | --- |
| Agents never close their browsers | When a turn ends, `execution-host.js` calls `browserRuntime.close()`, which only ends the Guide stream ([`browser-agent-api.js`](../../server/browser-agent-api.js) `registerAgentBrowserRuntime`). The tabs stay open, owned by a run that no longer exists. `browser_release_tab` deliberately *leaves the tab open* "for user inspection". |
| Sub-agent tabs leak permanently | `rebindDormantTabs` only carries tabs into a new run when the new runtime has `kind === 'chat'`. Sub-agent attempts (`effector-runner.js`) get fresh attempt ids, so their tabs are never reclaimed. They live until the 12-hour `DEFAULT_AGENT_BROWSER_HARD_TIMEOUT_MS`. |
| "Capacity reached (8 tabs)" | `DEFAULT_AGENT_BROWSER_MAX_TABS = 8` is shared by the whole app, and the leaks above fill it. The error then tells the agent to "ask the user to close a retained inspection tab", which the user can only do in a viewer most never open. |
| Heavy and slow | `reserveTab` calls `launchBrowser` **per tab**: a full Chrome process, a profile and a watchdog child for every tab. |
| Lease bookkeeping the model has to carry | Every call needs `tab_id`, and every tab needs a reserve → lease → release dance. Most of the code (owner/lease/revision/transfer/quarantine) exists to arbitrate between agents and a human viewer over a shared tab, and that sharing goes away. |
| `surface: "user"` doesn't work in chats | Browser tools are classed as *server* tools, so server chats never route them to the desktop host. [`tools-middleware.js`](../../server/runtime/tools-middleware.js) returns "the user browser surface is only available in the renderer". The agent cannot actually show the user anything. |
| One tool name, two very different browsers | `surface: "agent" | "user"` on the same tools. Models fall back to `surface: "user"` when the agent browser fails, which is why `AGENT_BROWSER_UNAVAILABLE_HINT` exists. |
| Sign-in popups are killed | The headless path closes every extra page target (`Target.targetCreated` → `closeTarget`), so OAuth popups never complete. |

## How others do it

Researched December 2026 from product docs and, for Playwright MCP, its source.

| Product | Starts | Unit of isolation | Torn down by | Showing the human |
| --- | --- | --- | --- | --- |
| [Playwright MCP](https://github.com/microsoft/playwright-mcp) | Lazily, on the first tool call. If the browser drops, the next call relaunches it | One browser per MCP connection. Profile is per workspace hash; `--isolated` = in-memory profile, seedable with `--storage-state`; `browser_tabs new` can take an isolated context | Server close, plus an exit watchdog (stdin close / SIGTERM, 15 s force-exit), plus `--idle-timeout` (1 h headless), plus `browser_close` | Headed by default. `--extension` attaches to the user's real Chrome, using only tabs the user picked, inside a "Playwright · client" tab group |
| [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) | Lazily, on the first tool that needs a browser | Persistent profile (one browser at a time), or `--isolated` temp profile deleted on close. Named isolated contexts per page | Browser close deletes an isolated profile | `--browserUrl` / `--autoConnect` attach to the user's Chrome, behind an Allow dialog. `--backgroundNewPages` so agent tabs don't steal focus |
| [Claude in Chrome](https://code.claude.com/docs/en/chrome) | First tab call creates a tab group | A Chrome tab group per session, in the user's real, logged-in Chrome | `/clear` closes the group. Exit and resume close it only if it holds nothing but empty tabs | It *is* the user's browser. Pauses on logins and CAPTCHAs for the user |
| [Claude desktop browser pane](https://code.claude.com/docs/en/desktop) | When the pane opens or a tool uses it | A separate profile from the user's browser, with a **Keep cookies** toggle | User closes tabs | Visible pane; per-site approvals (once / session / always) |
| [ChatGPT cloud browser](https://help.openai.com/en/articles/20001280-using-cloud-browser-in-chatgpt) (replaced agent mode and Operator) | Per task | Its own remote computer and cookie jar; sign-ins persist across tasks until they expire | Task end | "Take over" link; credentials typed where the model can't see them |
| Cursor browser | Per workspace | **One browser shared by all agent sessions.** Cursor staff [call the resulting interference between parallel agents architectural](https://forum.cursor.com/t/browser-should-be-agent-session-specific/157053/3) | n/a | Inline pane or separate window |
| [Devin](https://docs.devin.ai/work-with-devin/browser-auth) | Per session | Session VM; `save_browser_profile` zips a logged-in profile for later sessions | Session end | Desktop tab the user drives for SSO, MFA and CAPTCHAs |
| [browser-use](https://docs.browser-use.com/customize/browser/all-parameters) | When the agent runs | Temp profile per browser, deleted afterwards. Two agents on one browser at once **raise an error** | `agent.close()`, unless `keep_alive` | n/a |
| [Browserbase](https://docs.browserbase.com/features/contexts) / Stagehand | Eagerly (`init()`) | Session; **contexts** persist an encrypted user-data-dir, not for concurrent use | Client disconnect, unless keep-alive; then timeout or release. Keep-alive sessions bill until stopped | Live View URL per tab, read-only or interactive |
| [Vercel agent-browser](https://github.com/vercel-labs/agent-browser) | Daemon starts on the first command | One daemon and browser per `--session` | 1 h idle exit. `--restore` saves cookies and localStorage on close, on idle and periodically, AES-encrypted. `close --all` reaps sessions whose daemon died | n/a |

What this design takes from them:

- **Lazy start is universal** (everyone except Stagehand). Minnow already does this; v2 keeps it, and goes further: no reserve step.
- **One browser per agent, never shared.** Cursor's shared browser and browser-use's hard error on concurrent use are the cautionary tales. Isolation per agent is the fix, here as a CDP browser context, which is cheaper than Playwright's process per connection.
- **Teardown is layered.** The pattern everyone converged on is explicit close, then session end, then idle timeout, then a process watchdog. Claude in Chrome's piling-up and orphaned tab groups show what happens when cleanup depends on *how* a session ended. Minnow's leak is the same failure. v2 releases on run end through one `finally`, with a reaper, pipe-tied process death and a startup sweep behind it.
- **Save and restore state, encrypted.** Vercel's `--restore` and Browserbase contexts do this, as do Claude desktop's "Keep cookies" and ChatGPT's persisted sign-ins. v2's per-chat cache follows the same approach: cookies and storage, encrypted, saved at close.
- **Short snapshot refs, re-snapshot after change.** `ref=e5`, `uid`, `@e1`: Minnow's `[uid]` snapshots already match. Selector-by-visible-text is kept as a Minnow extra.
- **The human's browser is a separate, consented thing.** Claude in Chrome, Playwright `--extension` and Chrome DevTools `--autoConnect` all keep agent tabs apart from the user's and ask before attaching. v2's `user_browser_*` tools, "opened by" badge and ask-before-touching-the-user's-tabs rule follow that. Handoff for sign-in happens in the *user's* browser, not by streaming a hidden one.
- **Don't steal focus** (Chrome DevTools `--backgroundNewPages`): `user_browser_open` only reveals the pane when the Code workspace is in front.

## Design

### Two browsers, two tool families

| | **Agent browser** (`browser_*`) | **User browser** (`user_browser_*`) |
| --- | --- | --- |
| What it is | A private, headless Chromium browser context owned by one agent | The Code workspace preview pane: real tabs the user sees |
| Who sees it | Nobody. Its screenshots reach the model as tool results and appear in the collapsed tool card like any other tool output | The user |
| Created | Lazily, on the agent's first `browser_*` call | Always there (desktop app only) |
| Lifetime | The agent's run. Saved to cache and closed when the run ends; restored on next use | The user's. Agent-opened tabs stay after the turn |
| Isolation | Own cookie jar, storage and cache per agent; nothing shared with the user or other agents | The user's own preview session (their cookies, their logins) |
| Who can use it | Main chat agents, sub-agents, board agents, `minnow run`, Scheduler jobs | Chats with a connected desktop host (not sub-agents, not headless) |
| Tab limit | None (see *Safety valves*) | None |

The tool *names* differ, with no `surface` parameter. A failure in one can never quietly fall through into the other.

### Agent browser: lifecycle

```
agent calls browser_navigate ──► pool.acquire(key, runId)
                                   ├─ live context for key? → use it
                                   ├─ cached state for key? → new context + restore cookies/storage + dormant tabs
                                   └─ otherwise            → new empty context
run ends (any path) ───────────► pool.release(key, runId)
                                   ├─ save state → cache (encrypted)
                                   └─ dispose context (all its tabs and popups)
no contexts for 2 min ─────────► shut the shared Chromium process down
```

**Key.** `{ chatId, agent }`. `agent` is `main` for the chat's own agent and `sub:<subAgentRunId>` for a sub-agent or board task. A sub-agent's retries and `continue` attempts share the run id, so they get its cache back.

**Owner.** The live execution (`executionId` for chats, `attemptId` for sub-agents). Only the owning run may use a live context. A second run with the same key (for example a new turn after a crash whose release never ran) takes it over, and the stale run's next call errors.

**Release is the one path that matters.** It is called from:

1. The `finally` of the chat execution in [`execution-host.js`](../../server/chats/execution-host.js), where `browserRuntime.close()` sits today.
2. The `finally` of a sub-agent attempt and its stop path in [`effector-runner.js`](../../server/sub-agents/effector-runner.js) (where `browserRuntime.close()` is called at lines 807 and 866 today).
3. The headless runner's turn end (`minnow run`, Scheduler).
4. Server shutdown (`shutdownAgentBrowserService` → `pool.closeAll()`).

`release` is idempotent and never throws. If saving state fails, the context is disposed anyway: a lost cache is fine, a leaked browser is not.

**Backstops** for a release that never runs, so a leak is impossible by construction rather than by care:

- **Idle reaper.** Every 60 s, any context whose owner execution is no longer active in the chat repository (`ACTIVE` statuses) is released. So is any context with no command for 15 minutes. A chat waiting on an `ask_question` answer or on sub-agents still counts as active, so its browser stays.
- **Process tied to the server.** Chromium is launched with `--remote-debugging-pipe`. When the server process dies, the pipe closes and Chromium exits. The existing [`watchdog.js`](../../server/agent-browser/watchdog.js) stays as a second guard.
- **Startup sweep.** The browser's `--user-data-dir` lives under `~/.minnow/browser/run/<bootId>/`. On boot, leftover `run/*` directories are deleted, and any process still holding one is killed (the same `taskkill /T` path `process.js` already has).
- **Contexts die with their CDP session.** Contexts are created with `Target.createBrowserContext({ disposeOnDetach: true })`. If the server's connection drops, Chromium removes them.

**Turn-end cost.** Disposing a context and creating one later in a warm process takes tens of milliseconds. A cold process start is about one second, and the 2-minute process linger hides it for back-to-back turns. There is no grace period before closing a *context*: when the run ends, the agent's browser closes, as specified.

### Agent browser: the saved state ("cache")

What is saved at release:

- **Cookies and storage.** CDP `Storage.getCookies` for the context, plus `localStorage` for each open tab's origin, the same idea as Playwright's `storageState`.
- **Tabs.** Each tab's id, URL and title, and which one was current. Not history, not form contents, not `sessionStorage`.

Where and how:

- `~/.minnow/browser/sessions/<chatId>/<agent>.json.enc`, encrypted with the existing secret store key (cookies are credentials).
- Add `browser/` to [`server/backup/catalog.js`](../../server/backup/catalog.js) `NEVER_BACKED_UP`. It is a disposable cache, and keeping it out means a plaintext backup can never carry session cookies.
- Deleted when the chat is deleted. Pruned after 7 days unused, and the whole directory is capped at 200 MB (oldest first).

Restore on the next `acquire`:

- Cookies and storage are put back before any page loads.
- Tabs come back **dormant**: listed with their ids and URLs, loaded only when the agent first addresses one. Restoring never re-fires a burst of requests, and a tab the agent no longer cares about costs nothing.
- The first tool result after a restore says so, e.g. `Restored your browser from earlier in this chat: t1 http://localhost:5173/settings (current), t2 https://github.com/… . Pages reload when you use them.`

Settings → Browser gets one switch: **Remember agent browser sessions between turns** (on by default). Off means every run starts from an empty browser and nothing is written.

### Agent browser: engine

One `AgentBrowserPool` in the server process owns **one** Chromium child process:

- **Binary:** `MINNOW_BROWSER_PATH`, then installed Chrome, Edge, Brave or Chromium (the existing [`discover.js`](../../server/browser-driver/discover.js)). Edge ships with Windows, so Windows always has one. If none is found, the tool result says exactly that and tells the agent not to use the user browser instead.
- **Flags:** the current [`launch-options.js`](../../server/browser-driver/launch-options.js) set, with `--remote-debugging-pipe` in place of `--remote-debugging-port=0` and `--headless=new`. With the pipe there is no open port for other local software to find.
- **Contexts:** `Target.createBrowserContext` per agent key. Each tab is `Target.createTarget({ browserContextId })`.
- **Popups become tabs.** `Target.targetCreated` with an `openerId` inside the context registers a new tab (`t3`, opened by `t1`) instead of closing it, so OAuth popups and `target=_blank` links work.
- **Downloads** go to `~/.minnow/browser/run/<bootId>/downloads/<agent>/` and are reported in the tool result. They are deleted with the context.
- **Dialogs** (`alert`, `confirm`, `beforeunload`) are auto-accepted, and the text is included in the next tool result.
- **Reuse:** page operations from [`session.js`](../../server/browser-driver/session.js) and [`snapshot.js`](../../server/browser-driver/snapshot.js) carry over unchanged: snapshot uids, the selector-or-visible-text resolver, `wait_for`, settled screenshots and full-page capture. They are the good half of today's code. Only the ownership layer above them is replaced.

The Electron-native agent tabs (`nativeAgentTabs`, off by default today) are **removed, not ported**. They existed so a human could take over an agent's tab, which this design drops. They are also why the desktop bridge, the shield view, the capture windows and the second code path exist.

**Headful debugging (developers only):** `MINNOW_AGENT_BROWSER_HEADFUL=1` launches the shared process with a visible window. It is not a product feature and has no UI.

### Agent browser: tools

The `browser_*` names stay for the agent browser (they are in `CORE_TOOL_NAMES`). `surface`, `tab_id`-required and reservations go.

| Tool | Arguments | Notes |
| --- | --- | --- |
| `browser_navigate` | `url`, `tab?`, `new_tab?`, `wait_for?` | First call creates the browser. `new_tab: true` opens the URL in a new tab and makes it current. |
| `browser_snapshot` | `tab?` | Accessibility snapshot with `[uid]` markers (unchanged format). |
| `browser_click` | `selector` or `uid`, `tab?`, `wait_for?` | Unchanged resolver. |
| `browser_fill` | `selector` or `uid`, `value`, `clear?`, `submit?`, `tab?`, `wait_for?` | Unchanged. |
| `browser_press` | `key` (e.g. `Enter`, `Control+A`), `tab?` | New, small. Fills the keyboard gap that `browser_eval` is used for today. |
| `browser_eval` | `expression`, `tab?` | Unchanged. |
| `browser_screenshot` | `tab?`, `full_page?`, `wait_for?` | Unchanged; image result. |
| `browser_batch` | `steps`, `tab?` | Unchanged step list, plus `press`. |
| `browser_tabs` | `action: list \| new \| select \| close`, `tab?`, `url?` | Replaces `browser_list`, `browser_new_tab`, `browser_switch_tab` and `browser_close_tab`. |
| `browser_close` | none | Optional: closes this agent's whole browser now and clears its cache. Agents never *need* to call it. |

Deleted: `browser_reserve_tab`, `browser_release_tab`, `browser_list`, `browser_new_tab`, `browser_switch_tab`, `browser_close_tab`, and the `surface` argument on all of them.

Tab ids are short and per agent: `t1`, `t2`, … . They are never UUIDs, and never shared between agents, so another agent's tab can't even be named. Every result ends with one status line, so the model always knows where it is without a list call:

```
[tab t2 of 3 · http://localhost:5173/settings · "Settings – Demo"]
```

`CORE_TOOL_NAMES` becomes `browser_navigate, browser_snapshot, browser_screenshot, browser_click, browser_fill, browser_eval, browser_batch`. Making `browser_navigate` the entry point replaces `browser_reserve_tab`. `browser_tabs`, `browser_press` and `browser_close` are deferred. The core list changes once, in the release that ships this; that's an accepted one-time prompt-cache miss.

### User browser: showing the user something

These are host tools. They don't run on the server, so `preparation.js` puts them in `hostToolNames`, and the chat sends them through the existing host-capability broker ([`host-capabilities.js`](../../server/chats/host-capabilities.js)) to the desktop window that has the chat's project open. They run in the renderer against the Code preview pane, reusing [`browser-preview-tools.ts`](../../src/tools/browser-preview-tools.ts).

| Tool | Arguments | What it does |
| --- | --- | --- |
| `user_browser_open` | `url`, `new_tab?` (default true), `focus?` (default true) | Opens the URL in the user's preview pane and brings it into view. Returns the tab id (`u1`, …). This is the "look at this" tool. |
| `user_browser_read` | `tab?`, `mode: snapshot \| screenshot \| text` | Reads a user-browser tab. Defaults to the tab the user is looking at. |
| `user_browser_act` | `tab?`, `action: navigate \| click \| fill \| press \| eval \| close`, plus that action's fields | Works in a user-browser tab: the same resolver as the agent browser, with selectors as well as uids. |

**Agent-opened tabs vs the user's tabs.** The preview tab store records `openedBy: { chatId, title }` on tabs a chat opens, and the tab strip shows a small agent badge with "Opened by *chat title*" on hover. Permission comes from the one permission level, through a new classification in [`permissions.mjs`](../../src/lib/permissions.mjs):

| Call | Manual | Auto | Full |
| --- | --- | --- | --- |
| `user_browser_open` | ask | allow | allow |
| `read` or `act` on a tab **this chat opened** | ask | allow | allow |
| `read` on a tab the **user** opened | ask | ask | allow |
| `act` on a tab the **user** opened | ask | ask | allow |

The user's own tabs carry their logged-in sessions, so in Auto the agent asks before touching them. This is also the answer for sign-in: the agent opens the login page with `user_browser_open`, the user signs in there, and the agent continues in that tab with `user_browser_act`. The private browser is never handed to a human.

**Not focus-stealing.** `focus: true` reveals the pane only when `canAgentRevealPreviewPanel()` allows it, i.e. the Code workspace is in front and nothing covers it. Otherwise the tab opens in the background and a toast offers **Show**.

**Availability.** These tools are offered only when the chat has a connected desktop host. Sub-agents, board agents, `minnow run` and Scheduler jobs don't get them, because they have no window to show anything in. A sub-agent that wants to show something returns the URL to its parent.

**Moving from private to visible.** To show the user what the agent's browser is on, the agent calls `user_browser_open` with that tab's URL. That's enough for dev servers and public pages. Cookies are never copied from the private browser into the user's session.

### Safety valves (not limits)

There is no tab cap the agent can run into in normal work. To stop a runaway loop from taking the machine down:

- More than 50 open tabs in one agent's browser fails new tabs with "close tabs you no longer need (`browser_tabs` close)". The status line shows the count well before that.
- If the shared process's renderers exceed a memory ceiling (default 4 GB, checked by the reaper), background tabs of idle agents are made dormant first. Their URL is kept and they reload on next use.
- Per-command timeouts stay. A command whose outcome is uncertain still fails only that tab: the tab is closed and the agent is told. The old quarantine path, which took the whole reservation down, goes away.

Navigation policy is unchanged. The permission level governs URLs, `request_browser_origin_access` stays, and the floor still applies.

## What gets deleted

| Area | Files / pieces |
| --- | --- |
| Ownership layer | `AgentBrowserService` owner/lease/revision/transfer/quarantine/control-mode/guide code in [`server/agent-browser/index.js`](https://github.com/HenriGrimm/Minnow/blob/3ea7500e4fcd6575855af5c7cf614b5f49758f2e/server/agent-browser/index.js). Runtime registration, leases, targets, guide queues and receipts in [`server/browser-agent-api.js`](../../server/browser-agent-api.js) (≈1,000 lines down to a small tool executor) |
| Native desktop host | `server/agent-browser/desktop-host.js`, `server/agent-browser/native-transport.js`, `attachNativeBrowserHost` in `ws-attach.js`, the `nativeAgentTabs` setting, the `MINNOW_NATIVE_AGENT_BROWSER` env var |
| Viewer UI | `src/agent-browser/viewer.ts`, `src/styles/agent-browser-viewer.css`, `electron/agent-browser-viewer-lifecycle.ts`, the viewer window and `AGENT_BROWSER_PRESENT`/`PICK` and `WINDOW_OPEN_AGENT_BROWSER_VIEWER` IPC in `electron/main.ts`, `preload.ts`, `ipc-channels.ts`, the `#/agent-browser` route in `src/main.ts`, `btnAgentBrowserViewer` in `preview-panel.ts`, `code-surfaces.ts` and `graphite-preview-workspace.ts`, and the viewer button in `settings-browser.ts` |
| Guide | `src/tools/agent-browser-runtime.ts`, the `pending_browser_guides` table (dropped in a sessions-DB migration), `formatAgentBrowserGuideForTranscript`, the `drainGuides` hooks in `execution-host.js` and `effector-runner.js` |
| Tool surface | `surface` on all browser tools in `builtin-catalog.js` and `agent-browser-tool-defs.js`, the `surface === 'user'` branches in `tools-middleware.js` and `src/tools/client.ts`, `AGENT_BROWSER_UNAVAILABLE_HINT`'s fallback warning |
| Tests | `test/electron/agent-browser-native-viewer`, `agent-browser-viewer-lifecycle`, `test/ui/agent-browser-viewer`, `test/tools/agent-browser-runtime`, `test/fixtures/native-agent-*`, and the guide/lease cases in `test/agent-browser/service*.test.mjs` and `test/tools/agent-browser-integration.test.mjs` |
| Docs | `documentation/plans/agent-browser-usability.md` (superseded), the viewer/Guide parts of the manual, `src/skills/browser-automation/SKILL.md` (rewritten) |

## Delivery

Each phase ships working and leaves `npm test` and `tsc` green.

**Phase 0: stop the leak today (small, before anything else).** In the current code, make `runtime.handle.close()` close the tabs that runtime owns, for both chat and sub-agent kinds, and drop the "leave open for inspection" behaviour of `browser_release_tab`. That alone ends "capacity reached". It is thrown away by Phase 2 but buys time.

**Phase 1: pool and engine.** `server/agent-browser/pool.js`: the shared process over `--remote-debugging-pipe`, a context per key, lazy acquire, idempotent release, the reaper, the startup sweep, popup → tab. Page operations come from `session.js`. Covered by unit tests with a fake CDP client, plus a live test that runs 50 acquire/release cycles and ends with zero contexts and zero extra processes.

**Phase 2: new tools, release hooks, deletions.** Swap the tool schemas and executor. Wire `release` into execution-host, effector-runner, the headless runner and shutdown. Update `CORE_TOOL_NAMES`, the lazy-tool family label, the prompt guidance (`browserActivated`) and the skill. Delete the ownership layer, native host, viewer, Guide and their tests in the same change, so there's never a period with two systems.

**Phase 3: session cache.** Encrypted save/restore, dormant tabs, the restore notice, delete-with-chat, TTL and size cap, the backup catalog entry, and the Settings switch.

**Phase 4: user browser tools.** The three `user_browser_*` host tools, the `openedBy` tab marker and badge, the permission classification, reveal versus toast, and tests through the host-capability broker with a fake host.

**Phase 5: docs.** Manual (Code app → browser), `documentation/context.md` (pool boundary, cache path, host tools), the troubleshooting entry for "no browser found", and the release notes.

## Tests that prove the user's complaints are gone

- **No leaks.** After N chat turns, N sub-agent runs, a stopped turn, a crashed turn and a server restart, the pool reports zero contexts. After the linger, no Chromium child processes remain (process list check, Windows and Linux CI).
- **Lazy.** A chat that never calls a browser tool never starts Chromium.
- **Per agent.** Two sub-agents running in parallel each log in to the same fixture site as different users, and neither sees the other's cookies.
- **Restore.** Turn 1 logs in and opens two tabs. Turn 2's first `browser_snapshot` is already logged in, and `browser_tabs list` shows both tabs.
- **No tab limit in practice.** One agent opens 30 tabs without errors.
- **Popups.** An OAuth-style popup fixture completes, and the opener sees the callback.
- **User browser.** `user_browser_open` from a server chat reaches the desktop host and opens a visible tab with the agent badge. `act` on a user-opened tab asks in Auto and runs in Full. The tools are absent for sub-agents and `minnow run`.

## Decisions to confirm

1. **Close at run end, with no grace period**, as requested. The 2-minute process linger keeps the next turn fast anyway.
2. **Save cookies between turns by default**, encrypted and per chat, with a Settings switch.
3. **Drop the Electron-native agent tabs** and require an installed Chromium-family browser (Edge always exists on Windows). The fallback if that proves wrong on macOS is an optional one-click "Chrome for Testing" download in Settings → Browser, as a separate later piece.
4. **The user's own preview tabs ask before an agent touches them in Auto**; tabs the agent opened don't.
