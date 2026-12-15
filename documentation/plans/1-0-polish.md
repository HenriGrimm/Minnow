# Minnow 1.0 polish plan

Status: built (2026-12-15). All nine workstreams are on main; see Outcome for results and what is still open. Source: the 1.0 readiness review (live testing as a new user, a junior developer, a senior developer and a vibe coder, plus security, engine, data-integrity and Git/Issues/Automations code reviews).

## Goal

Close every open issue from the review and design the polish items properly. Minnow should feel calm, predictable and professional on day one for someone who has never coded and for a senior developer probing its edges.

## Principles every fix follows

1. **Quiet by default.** Nothing red or urgent appears unless the user has something to do. First run shows no errors about things the user never set up.
2. **Every state has a next step.** A card that finishes one action offers the next one, or says plainly that the work is done. No dead ends, no buttons that do nothing.
3. **Words, not ids.** Users see names and verbs ("Stopped the dev server"), never UUIDs, internal role names or engine jargon ("eviction").
4. **One name per thing.** A model, an app, an action and a permission button each have one label everywhere.
5. **Errors are advice.** Every failure says what happened, what was kept and what to do, with a button for it where possible.
6. **Never lose work silently.** If Minnow rolls back, skips or refuses something, it says so.
7. **Safe on shared machines.** Secrets and the session token stay with the signed-in user; the agent asks before reaching private networks or credential files.

## Already done (on main)

| Commit | What |
|---|---|
| `0e31bc8ae` | Security review fixes: permission floor, shell unwrapping, credential commands, grant verbs, issue XSS, SVG attachments, git setup, `/v1` base URLs, interval automations, stopped issue chats |
| `8d1fe359e` | `npm test` is a regression signal again (63 failures to 1); chat preparation bundle race |
| `905bebca3` | Agent edit tools and the editor refuse to rewrite non-UTF-8 files |
| `529a52a6a` | First run is quiet: provider errors only for providers the user relies on; notices wait for setup |
| `5811e7347` | Serve list first-load race; a test that wrote into the real `~/.minnow` |
| `971cd753e` | Subscriptions run helper tasks (chat titles, summaries) by default |

## Workstreams

Each workstream is designed first, then built in its own worktree and merged onto main in order. Each design below comes from that stream's own investigation: live testing on a scratch home plus a code read.

### W1 · Engine and streaming

**A provider that ignores streaming still works.**
- Some proxies answer a streaming request with one plain JSON body. The runner found no `data:` lines and failed with "The model returned no output".
- The relay checks the first byte of the body, not the content-type:
  - A JSON completion becomes one streamed chunk plus `[DONE]`, so the reply arrives all at once and tool calls work.
  - A JSON error is classified like any failed response, so retry and failover still apply.
  - Real SSE labelled `application/json` still streams live.

**A cut-off reply keeps its text.**
- A stream with text and `[DONE]` but no `finish_reason` counts as finished. One diagnostic is logged per provider and model.
- A stream that stops without `[DONE]` keeps the partial prose in the transcript and says: "The model's reply was cut off before it finished. The partial reply was kept." Before, the text was thrown away.

**A broken tool call never runs.**
- Tool arguments that aren't valid JSON used to run the tool with `{}`. One test chat called `read_file({})` 41 times.
- Now no tool runs, and the model is told why: the call looks cut off after N characters, plus "split large content" when the output hit its token limit.
- Double-encoded arguments are unwrapped once. Empty arguments still mean `{}`. Identical bad calls count toward the repeat guard.

**Smaller fixes.**
- Fast mode reaches interactive Claude. It was dropped because the CLI was given two `--settings` flags.
- Prompt files lose Windows line endings, so a Windows build sends the same system prompt as any other.
- Long replies stop hitting the replay cap at about 45k tokens:
  - per-read overhead is charged per slab;
  - in-process generations get a 128 MiB cap;
  - the 512 MiB global cap stays.
- Upstream failure dumps go to `MINNOW_HOME`, so tests stop writing into the real home.

### W2 · Subscriptions and the model picker

**Signed out, said once and fast.** Today "Signed in" comes only from `cursor-agent status`, which reads a local file and can be wrong. A runtime auth failure never reaches the status cache, and an ACP handshake auth error falls back to a full replay (about 19 s) and marks ACP unavailable for 30 minutes.
- An explicit sign-in failure (not logged in, login required, token expired, `invalid_grant`; never a bare 401/403) records a failure keyed by the credential file's stamp.
- Detection and verification report **Signed out** while that stamp is unchanged.
- The next send fails at once with "You're signed out of Cursor" and **Sign in**. There is no replay and ACP is not poisoned.
- The record clears when the stamp changes, Minnow's own sign-in succeeds, a turn succeeds, or the user presses **Check sign-in**.
- Interactive Claude's sign-out text joins the same classification, so it gets the same card.

**Update badge counts only what's used.** The badge, toast and popover count Minnow plus enabled subscriptions. Settings → Updates lists other installed CLIs under "Installed, not used in Minnow". Background polls skip them.

**No phantom default model.** A new home no longer inherits a default from another home's localStorage. With no default, the picker reads **Choose a model**. A stale default shows its proper name plus "· not connected".

**One row, one name, one logo per model.**
- Claude's alias row (which follows the CLI default) is labelled with the model it resolves to, and the duplicate pinned row is hidden. Old bindings to the pinned row keep working.
- The maker's own subscription name wins across providers ("GPT-6-Luna").
- Rows show the maker's logo, falling back to the provider's.
- Subscriptions cards use the picker's provider logos.

**Enter picks the first match.** While a search query is non-empty, the first row is highlighted (command-palette convention) in both pickers.

**Plain words.** For example, "Chats pick up where they left off, even after Minnow restarts" replaces "resume after eviction or restart". "Not installed on this computer" replaces "Not found on PATH". "Requests at once" replaces "Concurrent runs". Raw fallback reasons move into a tooltip.

**Helper tasks are a visible switch.** It sits in the card body under Enable:
- label: "Chat titles and summaries"
- hint: "Uses this subscription and counts toward your plan. Choose a smaller model for these in Routing →"

"Helper tasks" is the one term in Subscriptions, Routing and errors.

### W3 · Chat transcript and approvals

**Steps say what happened.**
- 45 tools put a UUID or "agent" into their step label. Id arguments and id-shaped values never become a label now.
- A per-session lookup remembers readable names as earlier steps finish: a command's text, a tab's host and path, an agent's title.
- Examples: "Stop `npm run dev`", "Screenshot localhost:5173/settings", "Click #submit", "Cancel agent Fix login tests". When the name is unknown, the plain verb: "Stop command".

**The changes card follows git, not a flag.** After Commit, the card used to hide its buttons for good, even after later edits. Its state is now derived from git on every sync:

| State | The user sees |
|---|---|
| Uncommitted changes | [Create PR] [**Commit**]. Create PR only when a GitHub remote, `gh` and sign-in exist |
| Committed on a branch, no PR | "✓ Committed to feat/x" + [**Create PR**] |
| Committed on main | "✓ Committed to main" |
| PR exists | "PR #42 · Open", opening the pull request |

New edits after a commit bring Commit back. A PR is recorded only from real `gh pr create` output.

**The card shows real changes only.**
- A file the agent created and then deleted, such as a temporary `pr-body.md`, drops out.
- Header totals add up the rows shown.
- The agent's own commit no longer double-counts a file.
- A pure deletion reads "Deleted".
- Non-git folders show no branch row ("Branch not recorded" is gone).

**Undo is gone for good.** The hidden "Undo last agent turn" button, its CSS and its dead helper are removed, and a guard test keeps them out.

**Titles drop commands.** A draft reads "how is the build", not "/ask how is…". The first server title drops the `[skill: ask]` tag.

**One approval card, one vocabulary.**
- [Allow once] (↵) · [Allow for this chat] · [Deny] (Esc), the same in every layout and at every risk level.
- Caption: "Allow for this chat skips this prompt for `npm run test`."
- No raw tool names, no literal backticks, and "chat", never "thread".

### W4 · First run and the folder picker

**Setup says each thing once.**
- The Subscriptions step had two headings and two intros. It now has one heading, one intro, a "Use for new chats" picker below the list, and compact rows with a **Use Claude Code** button that turns the agent on and selects it.
- **Run with Minnow** shows one recommended model with "Download and start (15.1 GB)". Other models that fit sit behind "Choose a different model". There are no quant names or fit badges up front, and no "Ready" pill before anything is installed.
- Cloud API shows Base URL only for a custom endpoint. Its intro: "Paste an API key from your provider. Minnow keeps it encrypted on this computer."
- Escape still closes setup, and then says how to reopen it: "Setup closed. You can run it again from Settings → General → Startup and setup."

**A clean console on a fresh home.**
- A missing config file or issue list answers 200 `null` instead of 404.
- The service worker registers only in a plain browser.
- Local model probes go through the server (`/api/providers/local-probe`) instead of hitting ports 1234, 11434 and 8085 from the page.

**Setup survives a reload.**
- The setup owner id is kept per window, so a reload re-claims its own lease.
- Another window's stale lease is retried when it expires.
- An existing user with unloaded chats is no longer shown setup again: the check uses each chat's message count, not its unloaded history.

**Opening a folder feels like something is happening.**
- Open folder, recents and Sandbox share one progress line: "Opening demo…", then "Still opening demo…" after 8 s, with errors in the same place.
- Dot-folders are hidden behind a remembered "Show hidden folders" toggle.
- A "Folder path" field accepts typed or pasted paths, including quoted Windows paths and `~`.

**Dead setup steps are deleted.** Eight unused step files and their tests go. The two pieces they alone covered (desktop zoom, the GitHub device flow) keep their tests in `test/ui/`.

### W5 · Issues

**An empty board teaches the next step.**
- With zero issues: "Start tracking work", the line "An issue is a bug, task or idea you want done. Write it down, then hand it to an agent from the issue's **Work on this** panel.", and three starters.
  - The starters are **Report a bug**, **Plan a feature** and **Add a task**.
  - Each opens a pre-filled New issue form; nothing is created until the user submits.
- **New issue** (C) is always shown. **Import from GitHub** appears only with a GitHub remote.
- When filters hide everything: "No issues match these filters." and **Clear filters**.
- The copy no longer points at Quick capture, which the layout hides.

**AI is named where AI runs.**
- The buttons are **Expand with AI** and **Create and expand with AI**. Their tooltips list the fields it fills.
- A muted line reads "AI: {model}. Nothing is saved until you create the issue."
- With no model set, the buttons are disabled and point at Settings → Model routing → Utility tasks.
- The agent-driven variant is renamed **Research with agent**, so the two features have different names.

**Links in issues open things.**
- `[foo](src/foo.ts#L12)` opens the file in Code at that line. It is rendered without an `href`, so the browser never sees a URL, and paths that escape the workspace stay plain text.
- Code and issue mention chips in comments work too. Ctrl/Cmd-click opens links in the editable description.
- An issue from another workspace says which workspace the file is in.
- Attachment links in comments download through an authenticated fetch on any click, including middle-click. They no longer open a tokenless URL that returns 401.

**Saves scale and fail loudly.**
- A save sends only the issues that changed. A test proves the result equals a full save.
- The PUT has an explicit 64 MiB cap.
- A failed save shows "Issues couldn't be saved ({reason}). Your changes are still in this window." with **Retry**, and retries with backoff.

### W6a · Data integrity

**A damaged chat history is never silent.**
- The damaged database moves to `sessions/quarantine/<time>/` with a manifest: what was found, sizes, hashes, and which copy was restored. Up to three are kept, and an unacknowledged one is never deleted. Quarantine stays out of backups and survives restores.
- A notification stays until dismissed:
  - with a snapshot: "Minnow found a problem with your chat history and restored it from a copy saved 2 hours ago. Chats changed after that may be missing. The damaged file was kept."
  - with no snapshot: "…couldn't restore it. The damaged file was kept."
  - buttons: **Show file** and **Dismiss**.
- A running host also snapshots every six hours, not only at boot, plus before schema migrations. Copies are skipped while the store is unchanged.
- The three kept copies are spread over time: the newest, the oldest up to a day behind it, and the oldest up to four days behind it. With the newest three only, a running host would rotate out every copy older than a few hours, and a silent loss (a valid store missing chats) would reach all of them.

**One atomic write helper, and a safe sweep.**
- About 45 writers invent their own temp names, in nine shapes. `writeFileAtomic` uses one name shape, an exclusive open, fsync, rename with retry and cleanup in `finally`. The worst writers move to it first: capabilities (also now locked across its probe), the vector store, the secret box, profiles and providers.
- A boot sweep removes a temp only when all of these hold:
  - its name matches the shape;
  - it is more than 24 hours old;
  - its writer is gone;
  - the real file exists beside it.
- Backups skip every temp shape.

**Settings never fall back to defaults by accident.**
- `detectConfigServer()` returned a truthy string either way, so 29 sites always assumed the server. It now returns nothing, and callers ask `isServerStorageMode()`, which makes the old pattern a compile error.
- Settings saves send patches, check the response, and never cache defaults after a failed load.
- Skills and tools gain PATCH routes. Rules gain ETag / If-Match.

**config.json updates can't be lost.** Fifteen read-modify-write callers move to `updateConfigJson` with pure mutators. Every key is serialized, and re-entry throws instead of deadlocking.

**Agent and editor saves can't truncate a file.**
- `replaceUserFile` writes a temp beside the real target, then renames it over the original. It keeps symlinks, hard links (writes in place plus fsync when `nlink > 1`), file modes and read-only refusals.
- If the file is held open, it falls back to an in-place write plus fsync.
- Trade-off accepted: on Windows, ACLs set directly on a file, alternate data streams and creation time don't survive a save.

### W6b · Automations, hosts and tools

**Two Minnows can't run one data folder's automations.**
- The host lock is claimed with an exclusive create and re-checked before boot recovery.
- An owner that looks stale but is alive gets one heartbeat to prove itself.
- Each host has a boot id. Recovery, the tick and Run now act only while this host owns the home.
- Losing the lock, or failing to write it, pauses Automations with a banner instead of running twice.
- Running jobs are stamped with their host, so recovery only reaps another host's leftovers.
- The packaged app says "Minnow is already running with this data folder…" instead of "backend exited (code 1)".

**Long prompts and Stop work on Windows.**
- Prompts reach the runner over stdin, not the command line. That removes the 32k-character `ENAMETOOLONG` failure and keeps prompts out of process listings.
- Stop and timeouts close stdin first. The runner then cancels its server-side turn, so the agent's tools and CLIs stop too.
- After 15 s of grace (3 s at shutdown), the runner's own process tree is killed. The UI shows "Stopping…" while it waits.
- The scheduler never force-kills a Claude CLI. The agent-CLI abort path and the sign-in verify timeout stop the CLI gracefully, with the grace extended once if Claude is mid-way through refreshing its sign-in.

**Downloads check the right disk honestly.**
- Free space is measured as space available to the user, on the drive the files actually go to (MTPLX's cache included).
- Space owed to other downloads on that drive is subtracted.
- Messages give sizes and a next step: "This model needs 18.2 GB, but only 9.6 GB is free on the drive with your models (D:\Models). Free up 8.6 GB, then try again."
- A full disk mid-download pauses the download and keeps the data, with Resume.

**Smaller fixes.**
- `gh` installed with winget is found without restarting Minnow. The install hint matches the OS.
- An empty repository shows "main · No commits yet" instead of a branch named "No commits yet on main".

### W7 · Security

**Pairing codes can't be guessed.**
- Wrong codes count globally, not per address. Ten wrong codes burn every live code; QR and approve-on-host keep working.
- Failures add a global backoff of up to 30 s. Two burns in an hour turn code entry off for 15 minutes.
- Only one code is live at a time, and it lasts 5 minutes. The host sheet shows when a code was burned and offers "Make a new code".

**The session token isn't handed to anyone who asks.**
- GET / no longer embeds the token for every loopback request.
- The desktop app proves itself with a header that only Electron's main process adds, for the app's own origin.
- A browser tab opens through a single-use launch ticket in a private redirect file.
- Source-checkout preview tooling can opt back in with `MINNOW_DEV_TOKEN_IN_HTML=1`, which packaged builds refuse.
- Shell commands that fetch Minnow's own loopback port ask first.

**Fetch tools can't reach private networks unasked.**
- Web fetches resolve and pin DNS, re-check every redirect, and refuse URLs with userinfo.
- Localhost and LAN targets are elevated: Auto asks once per origin per chat.
- Cloud metadata and link-local addresses are high risk and are never granted for the chat; Full access allows them.
- Search-result deep reads stay public-only.

**Credential files and history ask first.**
- A labelled table covers about 30 more tools' credential files, plus shell history files.
- Shell commands are resolved after `cd` and environment-variable spellings, so `cd ~/.ssh && cat id_rsa` is caught.
- Minnow's own copies of CLI credentials join the floor.

**Read-only GitHub commands run without prompts.**
- `gh pr view`, `gh run view --log-failed`, GET `gh api` calls and their `glab` equivalents run in Manual, `/ask` and `/plan`.
- `--web`, pagers, redirects and every write verb are excluded. In Auto, writes such as `gh api --method POST`, `gh pr ready` and `gh secret set` now ask ("Writes to GitHub").

**Symlinks can't escape the workspace.** Path checks resolve the real path of the nearest existing ancestor. A link inside the project that points outside it is treated as outside.

### W8 · Docs, naming and consistency

**One word: chat.**
- The Code surface and the phone said "thread" while everything else said "chat". Untitled conversations were even named "New chat" by a "New thread" button.
- "Chat" wins: it is about 10:1 in the shipped UI and already used in routes and the manual's folders. "Thread" also collides with CPU threads, PR review threads and comment threads.
- About 45 strings, 21 manual pages, the glossary and the README change. Internal ids stay.

**Automations, not Scheduler.**
- Every user-visible "Scheduler" becomes "Automations". That includes the public comment Minnow posts on GitHub issues and the backup category label.
- "Permission mode" becomes "permission level".
- The model-facing app list stops naming apps that don't exist.

**Docs match the app.**
- Stale settings paths are fixed: Tools, Keyboard shortcuts, Devices, Backups.
- The two keyboard-shortcut pages become one. It adds Shift+Tab (permission level), Ctrl+↑/↓ (previous or next chat), Ctrl+Tab (recent apps) and Ctrl+scroll (zoom).
- The `?` sheet stops listing launcher keys that don't exist.
- PRODUCT.md describes one agent with `/ask` `/plan` `/debug`, Manual / Auto / Full access, Automations, and Brain as project memory and code index (no retired wiki claims).
- The Qwen-specific Models section becomes a short general one about per-model presets.
- `minnow run`, `backup` and `restore` get a full reference in the contributor docs. An installed build has no `minnow` command, so the manual stays out of it.

**Small consistency fixes.**
- The rail says "Source Control" like everywhere else.
- The dead app picker, including its "on the way" copy, is deleted.
- Automations rows honour the density setting.

## Decisions for the owner


These are decided with a default so the build can go ahead. Each one is easy to reverse.

| Decision | Default chosen | Why |
|---|---|---|
| How long a recorded subscription sign-out blocks sends | Until re-login, success, or **Check sign-in** | A false positive is never permanent, and a real sign-out fails in under a second instead of 19 s |
| Show unused installed CLIs in Settings → Updates | Yes, in a quieter group | The Subscriptions page links there while a CLI is being set up |
| Picker row for a Claude alias | Follows the CLI default | That's what "opus" means; pinned bindings still work |
| Whose model name wins | The maker's own subscription | "GPT-6-Luna" is OpenAI's own spelling |
| Enter in model search | Picks the highlighted first row | Command-palette convention, same in both pickers |
| Recovered chat history notice | Notification that stays until dismissed, no salvage action | Honest without blocking work; salvage from a corrupt DB can return stale rows |
| Create PR before committing | Stays as the secondary button, only when GitHub is set up | One click from edits to PR; no dead button without `gh` |
| PR link on the card | Minnow's Source Control view when it can deep-link, else the browser | Keeps the build loop in Minnow |
| New-chat consent button | Keeps "Create chat" | It confirms an action, not a permission |
| "Chat" or "thread" | Chat | Majority term, matches routes, docs and the untitled name; "thread" collides with other meanings |
| Brain in PRODUCT.md | Project memory, code index, skill proposals; no Notion/Obsidian claim | The wiki was retired, so the claim was no longer true |
| Where the `minnow` CLI is documented | Contributor docs only | An installed build has no `minnow` command, and the manual describes what ships |
| Qwen4 notes in the Models manual | Replaced by a general per-model presets section | Hardware-specific numbers go stale with each Auto change |
| Running chat-store snapshots | Every six hours, three copies spread over four days | A real store is 3.8 GB; hourly copies were heavy, and the newest three spanned only hours |
| Atomic saves of user files on Windows | Accept loss of file-level ACLs, data streams and creation time | A crash can no longer truncate a source file, which matters far more in a dev workspace |
| `[DONE]` with no `finish_reason` | Counts as a finished reply | Several proxies omit it; a missing `[DONE]` still counts as cut off |
| Line endings for prompt files | Normalized at load; no `.gitattributes` change | A `.gitattributes` change would show phantom edits in existing checkouts |
| Per-generation replay memory | 128 MiB for in-process generations, 512 MiB global unchanged | Lifts the cap from about 45k to well past 131k output tokens |
| Empty Issues board | A fuller "Start tracking work" block, only with zero issues | Boards with issues keep the quiet one-line copy |
| Show the AI model on Expand | Yes, in a muted line | The user should know which model and plan a click uses |
| File link to another workspace's issue | A toast naming the workspace; no automatic switch | Switching workspace from a link would surprise people |
| Issues save size cap | 64 MiB | About five times a 1,200-issue board, with headroom |
| Dot-folders in the folder picker | Hidden behind a remembered toggle | A Windows home folder has dozens of them |
| Escape during setup | Closes, then says how to reopen | Matches every other overlay without stranding the user |
| workspace / folder / project wording | Unchanged for now | The owner's project-based workspaces work will settle it |
| Lost or unwritable host lock | Pause Automations with a banner; the app still boots | Chat and editing are safe; only scheduled work needs one owner |
| Stop grace for automations | 15 s (3 s at shutdown), shown as "Stopping…" | Long enough for a CLI to close cleanly |
| Disk full mid-download | Pause and keep the data | Resume after freeing space beats starting over |
| Refreshed PATH for `gh` | Only for `gh` and its children | Changing the global PATH mid-session would surprise terminals |
| Session token in the page | Header-proven injection in Electron, a launch ticket for browser tabs | Lowest-risk change that still closes the leak; browser tabs don't survive a server restart |
| Cloud metadata under Full access | Allowed | Full means no prompts; the floor still applies |
| Shell history files | High risk | They often contain pasted tokens |
| gh writes in Auto | Ask ("Writes to GitHub") | Auto used to run `gh secret set` and `gh api --method POST` silently |
| Pairing limits | 5-minute codes, 10 wrong guesses burn them, 15-minute lockout after two burns | Guessing odds per code stay near 1 in 100,000 |

## Verification

- `npx tsc --noEmit`, `npm run test:check-coverage`, `npm run test:product-wiki`.
- Each stream's new tests fail on the old code and pass on the new code.
- A full `npm test` run on the merged result with `MINNOW_HOME` pointing at a scratch home.
- A live pass on a scratch server with an empty home: first run, a subscription chat, commit and PR, Issues, Automations.

## Outcome (2026-12-15)

All nine workstreams were built in their own worktrees and merged in the order W1, W5, W4, W3, W2, W6b, W7, W6a, W8. Three fixes were added during integration:

- **Chat-store snapshots:** a running host copies the store every six hours, not hourly. Rotation keeps three copies spread over four days (see W6a).
- **Settings that did not save:** the server now keeps the goal evaluator, prompt expander and Design blocks that `PUT /api/config/meta` used to drop.
- **Context-document probes:** a missing AGENTS.md or `documentation/context.md` answers 204 for an `ifExists=1` read, so a fresh project no longer logs 404s on every chat.

**Checks on the merged result:**

- tsc, test coverage, the product wiki and the architecture inventory all pass.
- The full `npm test` run with a scratch `MINNOW_HOME` ran 13,555 tests: 13,509 passed and 43 were skipped. Of the three failures:
  - Two are `test/lsp/resolve-command` path assertions that fail only in a worktree, whose `node_modules` is a junction.
  - The third was `test/headless/managed-chat-boundary`, now fixed: it did not allow `minnow run`'s new GET of the recovery notice.

**Live pass:** a scratch server with an empty home, in a browser tab. It covered:

- Signing in with a launch link.
- The setup dialog.
- The folder picker, including a bad path.
- Opening a project into Code.
- A chat and two follow-ups against a stub model.
- A server restart: the stale tab says how to reopen Minnow.
- The 204 probes.

A subscription chat, commit and PR, and Automations were checked by tests only, because the live pass never runs the real Claude CLI.

**Still open (not regressions):**

- The Cursor sign-in pre-flight check was dropped (W2).

**Closed in the follow-up pass (2026-12-15):**

- **Issues images.** Images load through the authenticated `fetch` and show from a `blob:` URL (`src/issues/attachment-images.ts`). No `<img>` or attachment link in Issues, or in a chat's issue card, carries the token.
- **Whole-block settings saves.**
  - Prompts, voice and terminal now send only the fields that changed. The terminal's per-workspace shell map goes out only when the user changed it.
  - The terminal and the file panel no longer write the defaults shown after a failed read.
  - Tool security, routing and profiles already sent patches the server merges.
  - The experts settings module had no callers and was deleted.
- **Before-update snapshot.** A new build first runs its schema code in a rolled-back transaction (`schemaCodeWouldChangeStore`), and copies the store only when that would change a table, index or row.
- **POSIX stop.** The escalation was already there: a SIGTERM to the run's process group, then SIGKILL. It now also kills descendants that outlive the run's main process, and the logic is testable on every platform.
- **Settings reference.** §2 says there is no Apps page. The page table matches `SETTINGS_NAV_GROUPS`.
- **Plugin catalog polling.** The idle "twice per cycle" was the plugin UI watcher's 3 s poll read against the 5 s sync. The real duplicate was the Settings → Plugins poll, which ran on its own 3 s timer. Pollers now share one read in flight or a read under 2 s old (`src/plugins/package-catalog.ts`). Measured live: 5 requests in 15 s with Settings → Plugins open, down from 10.
- **Launch link on the sign-in screen.** A hash-only launch link now reloads the tab, which trades the ticket.
