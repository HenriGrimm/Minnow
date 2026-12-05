# Chat v3: Phase 2 decisions

**Date:** 2026-12-04
**Inputs:** [`chat-v3-rebuild.md`](chat-v3-rebuild.md), the Phase 0 baseline ([`chat-v3-baseline.json`](chat-v3-baseline.json)), the Phase 1 rerun ([`chat-v3-phase1.json`](chat-v3-phase1.json)) and read-only counts from a copy of `sessions.db`.

## Summary

Phase 1 met the speed targets on today's engine, so speed is no longer a reason to build a second engine.

Covered Git saves no longer spawn Git. The gap between model requests on a Git save fell from about 815 ms to about 32 ms, and ten saves in Git went from 8.6 s to 0.4 s end to end. The tool list stays the same for the whole chat.

The rest of the plan's case for v3 was a simpler engine and a useful undo. Neither needs a new engine, an event-log migration or a flag-day flip. Each has a smaller, reversible path on the current engine, set out below.

**Decision:** do not build `server/chat-engine/` now. Phases 3, 4 and the migrate/flip/delete parts of Phase 6 are dropped. Do these instead:

1. **Keep the Phase 1 engine** and protect its speed with a CI gate (Phase 6, step 2, brought forward).
2. **Remove state that has no reader,** one table at a time, each with its own test (see the state audit).
3. **Build rewind on the current engine** as its own project (Phase 5). It needs a design sign-off for the blob store and its backup-catalog entry.
4. **Tool tiers:** proposed below. Nothing is removed without your sign-off.

Revisit the new-engine idea only if one of these shows up: a guarantee the current tables can't give, a speed regression the gate catches that can't be fixed in place, or a new surface that can't use the managed API.

## Measurements

These come from a scripted provider and a scratch `MINNOW_HOME` on this PC, p50 over 10 runs. The full numbers are in the two JSON files.

| Scenario | Metric | Baseline | Phase 1 | Target |
|---|---|---:|---:|---:|
| plain-chat | Send to first request | 105 ms | 60 ms | < 50 ms |
| save-git | Send to first request | 406 ms | 76 ms | < 50 ms |
| save-git | Gap between requests (p50 / p95) | 815 / 867 ms | 32 / 48 ms | < 100 / < 200 ms |
| save-git | End to end | 1,226 ms | 114 ms | — |
| save-git | Git processes per run | 37 | 0 | 0 |
| ten-saves-git | End to end | 8,613 ms | 409 ms | — |
| ten-saves-git | Git processes per run | 244 | 0 | 0 |
| deferred-tool | Send to first request | 532 ms | 139 ms | — |
| deferred-tool | Tool lists within the chat | 2 | 1 | 1 |

All of the Git, gap and tool-list targets are met. Send to first request is 60–76 ms, close to the 50 ms target but not under it. Preparation is about 5 ms of that, and the rest has not been broken down yet. The 4 Git processes in deferred-tool come from the `git_status` tool the scenario calls.

**Where the time went.** `discoverProject` (`server/chats/context.js`) ran Git about 36 times per turn. It now reuses its result while a stamp of the `.git` marker, common dir, `config` and worktree links is unchanged.

The rest came from four places:

- the Git snapshots in checkpoint effects, now removed for ordinary chats;
- a second policy resolution per write, now reused for 500 ms and refreshed after any wait;
- opening the activity ledger on every write, now a cached connection;
- the branch stamp, now read straight from `.git/HEAD`.

**Core prompt.** The fixed tool list is 18 tools, 17.4 KB of JSON. Of that, `search_tools` is 2.25 KB, because its description carries the capability index. The whole catalog is 77.5 KB. The ≤ 4k-token target is not met yet; see the tool tiers.

## State audit

The audit covers the 18 `chat_*` tables in `server/chats/schema.js`. Writers and readers come from SQL in `server/` and `src/`.

| Table | Writers | Readers | Guarantee | Decision |
|---|---|---|---|---|
| `chat_conversation_state` | repository, archive, presentation-revision, workspace-preparation, project-move | activity, sessions-repo, sub-agents, … | Per-chat state and meta | Keep |
| `chat_relations` | repository, project-move | middleware, recovery, task-repository, tool-reads | Parent/child links (sub-agents, forks) | Keep |
| `chat_execution_profiles` | repository | repository, sessions-repo | The provider/model a chat runs with | Keep |
| `chat_commands` | repository, archive, workspace-preparation | 11 modules | Idempotent sends; command ordering | Keep. This is the "client request id" the v3 plan wanted |
| `chat_executions` | repository, question-recovery, workspace-preparation | 9 modules | One row per turn; status, recovery | Keep |
| `chat_execution_leases` | repository, archive, question-recovery | repository only | One running turn per chat, with owner, epoch and expiry | Keep. This is already the plan's "one turn lock per chat" |
| `chat_cancellation_epochs` | repository, archive | repository (sub-agent subscriptions) | Stop invalidates queued child results | Keep; it is small and read on every subscription check |
| `chat_workspace_checkpoints` | checkpoints, archive | checkpoints, repository | No replay after a crash; native baseline | Keep. Ordinary chats now write only the intent row |
| `chat_tool_invocations` | repository | repository, factory-activity | Tool-call ledger for factory activity | Keep |
| `chat_requests` | repository, archive | activity, recovery, requests, tool-reads | Pending questions and approvals | Keep |
| `chat_message_identities` | repository | causality, task-repository, tool-reads | Stable message ids across compaction | Keep |
| `chat_activity_reads` | repository | activity | Unread markers | Keep |
| `chat_usage_receipts` | usage | usage | One usage record per round; no double counting on retry | Keep |
| `chat_outbox` | repository, recovery, archive | recovery, ordinary-create, archive, project-move | Results delivered after a crash | Keep |
| `chat_task_results` | task-repository | recovery, task-repository | Sub-agent results | Keep |
| `chat_task_subscriptions` | task-repository, recovery | repository, task-repository, project-move | Which chat waits on which child | Keep |
| `chat_completion_cohorts` | task-repository | task-repository | Group child results into one wake-up | Keep |
| `chat_conversation_tombstones` | middleware, sessions-repo | **none** | None: no query ever reads it | **Delete** (follow-up) |

**Findings.**

- **The plan's "one turn lock per chat" already exists.** It is `chat_execution_leases`: one row per chat, with owner, epoch, expiry and state. It also covers cross-device ownership, because a second window or a phone sees the live lease and observes instead of starting a turn. Replacing it buys nothing.
- **The command and execution tables do real work.** They provide idempotent sends, recovery after a restart and the approval flow. An event log would have to rebuild all three.
- **One table is write-only.** `chat_conversation_tombstones` is written when a chat is deleted and appears in the archive's purge list, but nothing reads it. Removing it needs a schema step that drops the table, and deleting the two `INSERT`s. This is a small follow-up, not part of this change.
- **Checkpoint rows are now cheap.** Each ordinary write records one intent row and one settle. The snapshots that had no reader are gone.

## Tool audit

The counts come from 151,809 tool calls in `sessions.db`, opened read-only and counted only. The counts were collected under older exposures, so tools that used to be deferred are under-counted.

**Current core** (`CORE_TOOL_NAMES`, `server/runner/lazy-tools.js`):

| Tool | Calls | Schema bytes | Proposal |
|---|---:|---:|---|
| `read_file` | 44,224 | 1,071 | Core |
| `execute_command` | 23,419 | 1,490 | Core |
| `grep` | 20,623 | 1,295 | Core |
| `apply_patch` | 9,492 | 773 | Core |
| `list_directory` | 3,961 | 291 | Core |
| `todo_write` | 3,438 | 654 | Core |
| `replace_text_in_file` | 3,299 | 831 | Core |
| `save_file` | 3,290 | 584 | Core |
| `find_files` | 2,488 | 601 | Core |
| `read_command_log` | 1,362 | 769 | Core |
| `load_skill` | 1,062 | 932 | Core |
| `fetch_web_content` | 798 | 840 | Core |
| `spawn_sub_agent` | 740 | 1,638 | Core; trim the description |
| `ask_question` | 731 | 774 | Core |
| `web_search` | 312 | 1,820 | **Move to deferred**: the largest schema, and the 15th of 16 by use |
| `stop_command` | 253 | 310 | Core; it pairs with `execute_command` |

**Promote candidates:** `git_status` (3,195 calls, 338 B) and `git_diff` (2,527 calls, 1,001 B). Both are used more than half the current core.

**Consolidation candidates:** `read_file_range` (2,866) overlaps `read_file`'s offset and limit window.

**Never called** (16): `chat_retry_worktree`, `action_run`, `action_cancel`, `action_command`, `release_inspect`, `release_manage`, `release_asset`, `issue_assign`, `issue_unlink`, `memory_read`, `memory_forget`, `minnow_docs_list`, `update_settings`, `get_appearance`, `update_appearance`, `upload_appearance_asset`. Several are new (the release and action tools), so zero calls is weak evidence. They already cost nothing in the prompt, because they are deferred and appear only as names in the capability index.

**Facades:** `search_tools` 471 calls; `call_deferred_tool` 0 (it is new in Phase 1); `search_mcp_tools` 306; `call_mcp_tool` 300; `recall_history` 67.

**Not applied here:**

- **The core change** (move `web_search` out, add `git_status`). `CORE_TOOL_NAMES` is the provider prompt-cache prefix, so changing it breaks the cache once for every chat. That's cheap, but it is your call.
- **Removing any tool.** Removals need your sign-off.

## Loop heuristics

Phase 1 instruments each nudge as a `nudge_<kind>` timing on the execution: `repeat_warning`, `unchanged_read`, `empty_post_tool`, `prose_question`, `intent_to_act`, `tool_use`. History has no record of earlier firings, because nudge messages are added to the provider request only and never saved.

| Nudge | When it fires | Cap | Interactive chat | Decision |
|---|---|---|---|---|
| `tool_use` | No tool call on the first round | 1 | Already off (`nudgeToolUse: false`) | Keep as is |
| `intent_to_act` | Prose like "Let me inspect…", then a stop | Capped | On | Keep. The November continuation review found that half of manual "continue"s follow this pattern |
| `empty_post_tool` | Empty answer after tool results | Capped | On | Keep. It is the other half of the "continue" cases |
| `prose_question` | A structured question asked in prose when `ask_question` exists | Capped | On | Keep; it costs one round only when it matches |
| `repeat_warning` | The same tool call repeated | — | On | Keep |
| `unchanged_read` | A re-read with the same output, in the same turn | Once in a row | On; off for agent CLIs | Scoped in Phase 1 |

Decide on removals after a few weeks of `nudge_*` timings from real use. There is no evidence today that any of them does harm.

## What changes in the plan

| Plan phase | Status |
|---|---|
| 0: Measure | Done: `scripts/bench-chat.mjs` and the baseline |
| 1: Quick wins | Done; the gains are measured |
| 2: Decide | This note |
| 3: v3 core behind a flag | **Dropped.** The current engine meets the speed targets, and the turn lock and idempotent sends already exist |
| 4: Move every surface | **Done (re-scoped).** Every chat now adopts onto the server engine on its first send; retired-engine history is read-only, and the renderer engine, `ordinary-routing`, boot resume, failed-turn recovery, undo, the JSON store and the kill switch are deleted. Original note: **Re-scoped.** No new engine is needed, but the old renderer engine (`src/chat/run-turn-chat.ts`, about 2,270 lines, plus `ordinary-routing.ts`) still runs chats that were never moved to the server (`chatCommandVersion !== 1`). Move those chats to the server engine, then delete the renderer engine and `undo-turn.ts`. This is the real "one engine" work |
| 5: Rewind | **Dropped.** Decision: no undo or rewind |
| 6: Migrate, flip and delete | The **CI speed gate** and the **docs** are done now. Migrate, flip and delete do not apply without a new engine |
