# Chat v3: one lean, fast chat engine

**Date:** 4 December 2026
**Status:** Phases 0–2 done; one-engine work (re-scoped Phase 4) done; rewind dropped
**Baseline revision:** `3a252d882`

> **Status (2026-12-04):** Phases 0–2 are done. Phase 1 met the Git, gap and tool-list targets on the current engine, so Phases 3–4 (a new engine) and the migrate/flip/delete parts of Phase 6 are dropped. The CI speed gate is in, and rewind remains its own project. See [`chat-v3-decisions.md`](chat-v3-decisions.md).
>
> **Update (2026-12-04, later):** The re-scoped Phase 4 is done. Every chat runs on the server engine; empty renderer roots adopt on their first send, chats with retired-engine history are read-only. The renderer engine (`run-turn-chat.ts`, `ordinary-routing`), boot resume, failed-turn recovery, undo, the branch picker, the JSON session store and the execution kill switch are deleted. Phase 5 (rewind) is dropped by decision: Minnow will not offer undo or rewind.

## Why

Minnow's chat grew in layers. Each layer was reasonable when it landed: the renderer loop, the server execution move, Orchestrator V2's journal-and-reconcile style, per-write recovery snapshots, lazy tools, and a stack of loop heuristics. Together they make a turn slow and hard to reason about. A large share of that machinery now has no reader.

What was measured on 4 December (Windows, i9-14900K, RTX 4090, Qwen4-35B-A3B on llama.cpp):

- **Overhead outside inference:**

  | | Minnow (browser) | Pi |
  |---|---:|---:|
  | Time outside inference per turn | about 1.2 s | about 0.33 s |
  | Same small save, wall time | 5.98 s | 2.82 s |
  | Prompt tokens for that save | 8,987 | 5,258 |

  Cold prefill costs about 0.36 ms per prompt token on that rig.
- **A tiny save in a Git repo waits about 944 ms between model requests.** Two full-repository Git snapshots take 611 ms of it; the write takes about 1 ms. On the Minnow checkout a single snapshot costs about 627 ms.
- **Nothing reads those snapshots.** Their SHAs are never restored, never shown, and are unreferenced commits that `git gc` can delete. Only the row state (`executing`, `uncertain`) acts as a barrier.
- **One failed write blocks the whole checkout.** Any write that throws marks its row `uncertain`. That blocks every chat's writes in that checkout until a person resolves it.
- **Each write resolves live policy twice,** and each resolve starts Git processes for project discovery.
- **Lazy tool loading breaks the prompt cache and forgets loaded tools.**
  - Loading a tool appends it to the live tool list, which invalidates the cached prompt on local models.
  - Loaded tools reset every user turn, because `alwaysLoadedToolNames` is never passed.
  - Models calling a tool they used earlier got "tool is not loaded or available" 87 times in stored history.
- **Per-turn context invalidates the cache too.** Goal, delegation and surface context are appended to the system prompt, ahead of the whole history. On a local model every change forces the conversation to be re-processed.
- **The "Unchanged" read stub makes agents loop.** It fired 706 times across 235 chats, and 14% were followed directly by another stub. The stub is saved into history, so it outlives the result it points to.
- **There are two chat engines:** a server path for managed chats and a 2,270-line renderer loop for everything else, joined by a promotion protocol. The core server loop (`turn-runner.js`, 2,030 lines) is hand-maintained esbuild output.
- **Durable state spans 18 `chat_*` tables:** commands, executions, leases, epochs, outbox, cohorts, tombstones and more.
- **The tool catalog is far bigger than what agents use.** 122 built-in tools, 151,809 historical calls; the top ten tools take about 80%. Sixteen tools were never called, and 21 fewer than ten times.

The peer harnesses each made one simple choice per concern:

| Harness | Prompt and tools | Safety model | Undo |
|---|---|---|---|
| Pi | Four tools; prompt and tools under 1k tokens | Trust the user | None |
| OpenCode | A server owns sessions, behind HTTP and SSE | Allow/ask/deny rules | Captured once per step, outside the user's Git |
| Codex | Small tool set | An OS sandbox plus an approval policy | None |
| T3 Code | Wraps Codex | Codex's | One Git ref after each turn |
| Claude Code | Mid-sized | Allow/ask/deny rules | File backups for its own file tools, per prompt |

None of them puts two synchronous repository snapshots, two Git-backed policy checks and a workspace-wide recovery barrier in front of every write.

## Goals

1. **Speed:** a turn competitive with Pi on the same model.
2. **One engine,** owned by the server, used by every surface: desktop, phone, headless, Scheduler, sub-agents, agent CLIs and native Codex.
3. **A prompt the model can cache:** a system prompt and tool list that never change within a chat.
4. **Simple, strong safety:**
   - the existing permission floor and clamps;
   - one permission decision per call;
   - writes never replayed after a crash;
   - no workspace lockout for ordinary file tools.
5. **Useful undo:** rewind to a message, for the chat, the files or both, with a preview that shows conflicts.
6. **Less code,** where every remaining piece has a reader.

## Non-goals

- Changing the product surface (apps, settings layout, skills system).
- Rewinding shell commands, Git operations, installs, messages or deployments. These are shown as untracked.
- Multi-user collaboration.
- An OS sandbox for shell commands. It's worth doing later, but it's separate work.

## Targets

These are measured on the benchmark harness with a scripted provider on this PC, and become a CI gate before v3 is the default.

| Metric | Today | Target |
|---|---:|---:|
| Warm Send to first provider request (p50) | not yet measured (~1.2 s of total overhead) | < 50 ms |
| Gap between model requests for a tiny save in Git (p50 / p95) | 944 ms / not yet measured | < 100 ms / < 200 ms |
| Git processes per covered save | ~20 | 0 |
| Core prompt (system prompt + tool schemas) | ~9k tokens | ≤ 4k tokens |
| Tool list changes within a chat | every load, every turn | 0 |
| Silent overwrites, replayed effects, false "fully restored" | — | 0 |

## Design principles

1. **The server owns the chat; everything else is a view.** This is the OpenCode and T3 Code shape, and it's what Minnow's cross-device sessions need anyway.
2. **The cache comes first.** The system prompt is built once per chat and the tool list never changes. Per-turn context goes in the user message.
3. **One cheap check per action.** Permission rules are evaluated in memory, once per call, and re-checked only after a real wait (approval, lock).
4. **Record what we'll read.** Every durable record must have a reader. No forensic data "for later".
5. **Fail locally.** A failed file tool is an error result, not a lockout. A barrier exists only where we can't know what happened: native CLI turns and background processes.
6. **Readable source.** No generated code in the core loop. Heuristics are opt-in per surface and backed by measurements.

## Target architecture

### Overview

    clients (desktop, phone, headless, Scheduler)
            │  HTTP: send / stop / approve / rewind
            │  SSE:  /events?after=<seq>   (append-only)
            ▼
    server/chat-engine/
      routes.js       API + stream, auth, idempotent sends
      loop.js         one turn: stream → parse → effects → append → repeat
      prompt.js       prompt snapshot, built once per chat
      effects.js      permission decision, receipts, barriers
      file-journal.js per-file backups, restore plans
      store.js        event log + per-chat turn lock
      adapters/       openai-v1 / local, agent-cli, native Codex
            │
            ▼
    sessions.db (events, locks)   +   chat-history blob store (file backups)

### Storage

- **Event log, one per chat.** An append-only table `chat_events (chat_id, seq, type, payload, created_at)`.
  - Event types: user message, assistant message, tool call, tool result, receipt, turn started or finished, compaction, prompt snapshot, rewind.
  - Appends are small transactions. Nothing ever rewrites history in bulk.
- **One turn lock per chat:** owner, epoch and heartbeat. This replaces the command, execution, lease, fence and epoch machinery, unless the state audit (phase 2) shows a guarantee the lock can't give. A second window or a phone sees the lock and observes; it doesn't run a second turn.
- **File backup store,** kept outside `sessions.db` so the main database stays small and plaintext backups never carry file contents.
  - Blobs are deduplicated by hash.
  - Retention is 7 days or 512 MiB per project, plus a global cap. Data needed by a pending restore is pinned.
  - It gets its own entry in the backup catalog.

### A turn, end to end

1. **The client sends** a message with a client request id, so a resend creates no duplicate turn.
2. **The server takes the chat's turn lock** and appends the user message.
3. **Prompt.** On the first turn only, `prompt.js` builds the system prompt and fixes the date. Each turn adds its context to the user message for the provider request only; it's never saved as visible text.
4. **The loop streams the provider response.** Live events go out as they arrive: thinking, writing arguments (tool name, file name, size), waiting for approval, running, waiting for the model. Text deltas are appended, never resent whole.
5. **Each tool call goes through `effects.js`:**
   - one permission decision;
   - an approval prompt if needed, with a re-check after the wait;
   - a receipt intent;
   - the file journal records the old bytes for Minnow's own file tools;
   - the tool runs and the result is recorded.

   Read tools skip the receipt.
6. **The loop repeats** until the model stops calling tools, then appends the answer and releases the lock.

### Tools

- **One fixed exposure for every provider:**
  - a small core set;
  - `search_tools`, which returns schemas in its result;
  - `call_deferred_tool`, which runs any permitted tool by name;
  - the MCP pair.

  Constrained output (structured tool calls on local models) works because the list is fixed.
- **Direct calls run.** If the model calls a permitted deferred tool by name, it runs. No "not loaded" error.
- **Catalog tiers,** decided from real usage: core, deferred, plugin, remove. Likely consolidations:
  - `read_file` with `read_file_range` and `search_in_file`;
  - `run_javascript` and `run_python` against `execute_command`;
  - moving `web_search` and `spawn_sub_agent` (the two largest schemas) out of core.

  Removals need your sign-off.

### Permissions and crash safety

- **Permission decision:** `decidePermission` from `src/lib/permissions.mjs`, once per call. The floor (`.key`, secret stores) and the `/plan` and `/ask` clamps stay exactly as they are.
- **Receipts:** a tool call id never runs twice. On restart, a pending receipt becomes an "outcome unknown" result the model sees, and the conversation continues.
- **Barriers** apply only to native CLI turns (which keep their real Git baseline and proof the writers have stopped) and to background processes. Ordinary file tools never lock the checkout.

### Rewind

- **Granularity:** one boundary per user message. Modes: chat only, files only, or both.
- **Preview first.** It shows affected turns, per-file diffs, conflicts, untracked shell paths and irreversible effects.
- **Restore rules:**
  - only continuous changes are reversed;
  - a human edit after an agent edit is a conflict, left untouched and offered as a manual diff;
  - symlink or junction swaps, mode changes and unknown writers refuse.
- **Chat rewind** branches the event log and puts the original prompt back as an unsent draft. It never runs automatically, and it invalidates provider resume handles.
- **Redo** is another reviewed restore, valid only while paths still match.

### Providers

One adapter contract (stream in, events out):

- OpenAI-compatible APIs and local servers;
- agent CLIs (Claude Code, Codex, Cursor) with `cliTurnContext`;
- native Codex execution as a barrier effect.

Normal provider resume continues on untouched chats.

### Background inference

Titles and suggestions queue behind user turns. They're skipped on a busy single-slot local backend and cancelled when stale. Your explicit routing settings are kept.

## What gets deleted

| Today | Replaced by |
|---|---|
| `src/chat/run-turn-chat.ts`, its resume and recovery helpers, `ordinary-routing.ts` (promotion protocol) | v3 client over the server API |
| `src/chat/undo-turn.ts` (renderer Git-snapshot undo) | v3 rewind |
| `server/chats/checkpoints.js`, the per-write Git snapshots, the workspace-wide `uncertain` lockout | Receipts in `effects.js`; barriers only for native and background |
| `server/chats/execution-host.js`, managed preparation and presentation | `loop.js`, `prompt.js`, `routes.js` |
| `server/runner/turn-runner.js` (generated extract) | `loop.js` (readable source; reuses the existing stream and tool-call parsers) |
| Command, execution, lease and outbox tables found redundant by the audit | Event log and turn lock |
| Duplicate renderer tool-batch and parallel-policy modules | Server versions only |
| Lazy tool list mutation, per-turn tool reset | Fixed exposure plus `call_deferred_tool` |
| Persisted "Unchanged" stubs across turns | Same-turn-only stub, or removed if the data says so |
| Eight dead `src/chat` modules (see appendix) | Nothing |

## Phases

Each phase ships on its own and leaves the product working.

### Phase 0: Measure (about 2–3 days)

Nothing is cut without a number.

- **Benchmark harness, `scripts/bench-chat.mjs`:**
  - an isolated `MINNOW_HOME`;
  - `scripts/fake-model-server.mjs`, extended to replay scripted tool calls;
  - sends through the real managed API;
  - checks exact file bytes.
- **Scenarios:** plain chat, a save in a plain folder, a save in Git, ten saves, a deferred tool, a 50-turn history.
- **Reported per scenario:** p50 and p95 for Send to first request, the gap between model requests, end to end, prompt size and Git process count.
- **Server timing:** phase spans (admission, preparation, policy, checkpoint, tool, receipt), a per-execution Git spawn counter in `server/process-runner.js`, and counters for each loop nudge and repeat-guard trigger.
- **Exit:** a committed baseline (`chat-v3-baseline.json`), with Send to first request broken down by phase.

### Phase 1: Quick wins on today's engine (about 1 week)

These are low-risk, reversible, and keep every current guarantee. They bring most of the speed before the rebuild.

1. **Remove the Git snapshots from checkpoint effects.**
   - Keep the lock, identity checks, intent row and no-repeat check.
   - Native execution keeps its baseline.
   - A failed file tool becomes a terminal `failed` row and a normal tool error, not a lockout.
   - Drop the stale mode-tool names from the coordination list.
2. **Resolve policy once per write.** Re-check only after an approval prompt, a lock wait or a policy change.
3. **Use a fixed tool exposure for every provider:**
   - generalise the agent-cli branch of `createToolExposure`;
   - stop `search_tools` from pushing onto the tool list;
   - run direct calls to permitted deferred tools;
   - remove the per-round reload.
4. **Move per-turn context into the user message,** and fix the prompt date per chat.
5. **Scope the "Unchanged" stub** to the current turn: never for agent CLIs, never twice in a row.
6. **Delete the verified dead modules.**

Exit: the benchmark shows the Phase 1 gains, written up beside the baseline. Expected, not yet measured:
- the Git save gap falls from ~944 ms to roughly 150–300 ms;
- zero tool-list changes within a chat;
- no "not loaded" errors.

### Phase 2: Decide (about 3–4 days, mostly reading)

These are short research notes, so the build needs no design decisions mid-way.

- **State audit.** For each chat table: its writers, its readers, the guarantee it serves, and whether to keep it, fold it into the event log or delete it. The audit should also confirm whether one turn lock per chat covers cross-device ownership.
- **Tool audit.** Usage per tool from `sessions.db` (counts only), with a proposed tier for each. Target: the core under 10 KB of schema. Removals go to you for sign-off.
- **Loop heuristics review.** Using the Phase 0 counters, measure how often each nudge fires and whether its extra model round produced a tool call. Decide keep, unattended-only or remove, per surface (interactive chat, sub-agent, board).
- **v3 spec.** Event schema, lock rules, API and stream protocol, adapter contract, file-journal format and retention, migration mapping.
- **Exit:** the spec is agreed.

### Phase 3: Build the v3 core behind a flag (about 3–4 weeks)

All new code lives in `server/chat-engine/`, off by default (`meta.features.chatEngineV3`).

1. Store and turn lock.
2. Prompt snapshot.
3. Effects: permission decision, receipts, barriers.
4. Loop. It reuses `sse-parse`, `stream-parse`, the XML and Harmony tool-call parsers, `inline-thinking`, constrained output, compaction and the tool batch.
5. File journal, hooked into the raw writers in `server/runtime/tools-middleware.js` and `server/tools/apply-patch.js`. The journal shares the writer's read, and a failed capture stops the write.
6. Routes and SSE stream, mounted next to the current chat middleware when the flag is on.

Exit: with the flag on, the benchmark passes the `save-git` and `plain-chat` scenarios on v3, with exact bytes and zero Git processes per save.

### Phase 4: Move every surface (about 2–3 weeks)

- **Desktop and phone:** a v3 client in `src/chat/v3/`, using the existing conversation renderer, with reconnect from `seq`.
- **Headless and Scheduler:** these must still bundle for plain Node (`dist-headless`).
- **Sub-agents:** their own event logs, linked to the parent. A parent never holds a lock while it waits for a child.
- **Agent CLIs and native Codex** as adapters. Native keeps its baseline and proof the writers have stopped.

Exit: every surface runs on v3 with the flag on, and the existing suites for those areas pass.

### Phase 5: Rewind (about 1–2 weeks)

Preview and apply API; Rewind on a message and Undo last edit in the code-change strip; redo.

Exit: rewind restores exact bytes, conflicts are reported and left untouched, and redo works only while paths still match.

### Phase 6: Migrate, flip and delete (about 2 weeks)

1. **Migrate existing chats into the event log.** Idempotent, keyed by row hash, and checked per chat: message and FTS counts must match or that chat is skipped and reported. Old tables stay read-only until verified.
2. **A CI speed gate** on the benchmark using the targets above, run on Windows and Ubuntu. Then make v3 the default.
3. **Delete the legacy engines and tables** (the "What gets deleted" table).
4. **Update** `documentation/context.md`, the manual (rewind, permissions), `AGENTS.md` and the architecture inventory.

Exit: a fresh profile and a migrated profile both run on v3 only; legacy code is gone; the speed gate is green.

**Rough total: 10–13 weeks,** with Phase 1 shipping in the first two.

## Testing strategy

- **Benchmark as a gate.** The Phase 0 harness becomes a CI test before the flip, with 30 runs per scenario and p50/p95 compared against the targets.
- **Behaviour parity.** The cases in `test/runner/run-turn.test.mjs` (tool round trip, parallel reads, abort, compaction, deferred tools, constrained output) are ported to `loop.js`, and they assert the saved event sequence.
- **Crash and fault tests for the journal and receipts.** Each must fail safe and visibly:
  - a crash before intent, after intent, between files, after a write but before settling, and during a restore;
  - concurrent human edits;
  - permission revoked during a wait;
  - a branch switch;
  - symlink and junction swaps;
  - case aliases;
  - a full disk;
  - duplicate sends;
  - restarts.
- **Every surface, both ways.** Desktop, phone, headless, sub-agent, agent CLI and native, each with and without reconnect.
- **Migration test** on a fixture `sessions.db` with ordinary, managed, compacted and interrupted chats, then on a copy of a real profile in a scratch home.
- **All work runs against a scratch `MINNOW_HOME`.** A dev server shares the live `~/.minnow`.

## Risks

| Risk | Mitigation |
|---|---|
| The audit finds the lease and fence machinery protects something the turn lock can't | Phase 2 decides before any build; keep the specific mechanism, not the whole stack |
| Losing data during migration (the August history wipe) | Additive migration, per-chat count checks, old tables kept until verified, never a whole-history write |
| Native execution safety regresses | Native keeps its Git baseline and proof the writers have stopped; it moves last, as a barrier effect |
| Removing loop heuristics hurts weaker local models | Decide from measured fire counts; keep the useful ones for unattended surfaces |
| The tool list fixed at chat start misses newly installed MCP or plugin tools mid-chat | Discovery goes through `search_tools` and `call_deferred_tool`, so new tools are reachable without changing the list |
| Two engines running at once for longer than planned | The flag is temporary; Phase 6 has a fixed exit; no new features land on the legacy engine after Phase 3 starts |
| The file journal's blob store grows or leaks secrets | Retention caps, a separate store excluded from plaintext backups, secret and ignored-path rules applied before capture |

## Decisions needed from you

1. **Build approach:** a new module behind a flag (recommended), or rewriting in place.
2. **Native Codex execution:** keep it in scope, moved last (recommended), or drop the experiment.
3. **Existing chats:** migrate them with full history (recommended), or start fresh with old chats read-only.
4. **Tool removals:** sign off the Phase 2 tool tiers before anything is removed from the catalog.
5. **Loop heuristics:** accept removal for interactive chat if the counters show they rarely help.

## Appendix: evidence

- **Snapshots without a reader:**
  - `server/chats/checkpoints.js:96-112` takes the pre and post snapshots;
  - `repository.js:924` only returns `executing`/`uncertain` rows;
  - the renderer never reads `.checkpoints`;
  - `snapshotRestore` is called only from `src/chat/undo-turn.ts`;
  - native only checks `baseline.sha` exists (`native-execution.js:257`).
- **The workspace lockout:** `checkpoints.js:49-55` and `:114-119`.
- **Double policy check:** `execution-host.js:244` and `:263`. Discovery runs Git in `context.js` `discoverProject`.
- **Lazy tool list mutation:** `lazy-tools.js:118-123`. `alwaysLoadedToolNames` has no caller (`run-turn.js:501`, `:924`).
- **Per-turn system prompt suffix:** `preparation.js:611-623`. Date: `src/chat/prompts/base/default.full.md:14`.
- **"Unchanged" stub:** `server/runner/read-context.js`, applied at `turn-runner.js:1806`.
- **Two engines:** `src/chat/messaging.ts` (the `chatCommandVersion === 1` branch) and `src/chat/ordinary-routing.ts`.
- **Prior snapshot cost on the Minnow checkout:** `documentation/plans/chat-performance-production-validation.md:32`.
- **Dead modules** (only their own tests reference them): `src/chat/conversation-view.ts`, `src/chat/experts/create-expert.ts`, `src/chat/experts/expert-user-ops.ts`, `src/chat/experts/seed-context.ts`, `src/chat/managed-chat-archive.ts`, `src/chat/stop-all-agent-activity.ts`, `src/chat/super-plan/plan-library.ts`, `src/chat/super-plan/spare-chat.ts`.
- **Tool usage** (151,809 calls):
  - Top: `read_file`, `execute_command`, `grep`, `apply_patch`, `list_directory`, `todo_write`, `replace_text_in_file`, `save_file`, `git_status`, `read_file_range`.
  - Never called: `chat_retry_worktree`, `action_run`, `action_cancel`, `action_command`, `release_inspect`, `release_manage`, `release_asset`, `issue_assign`, `issue_unlink`, `memory_read`, `memory_forget`, `minnow_docs_list`, `update_settings`, `get_appearance`, `update_appearance`, `upload_appearance_asset`.
- **Core tool schemas:** 16 tools, 14.7 KB. Largest: `web_search` (1.8 KB), `spawn_sub_agent` (1.6 KB), `execute_command` (1.5 KB).
