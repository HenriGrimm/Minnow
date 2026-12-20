# Native Codex and Claude Code sessions in Minnow

**Status** — Proposed implementation plan. No runtime changes ship with this document.

## Decision

When a developer selects Codex or Claude Code, let that agent run the whole coding turn in the selected checkout. Keep Minnow's existing agent loop for local models and API providers, including OpenAI and Anthropic APIs. Keep one Code composer, one server chat service, one permission policy and one visible transcript.

The user should be able to send a bug report, watch native searches, edits and tests, answer a question, stop the run, inspect the diff and continue in the same provider session after restarting Minnow. A localhost model should still get Minnow's prompts, tools, recovery and compaction. No new composer mode.

**First milestone** — Run the same repository fix through standalone Codex, today's Minnow Codex integration and a full Codex app-server turn inside Minnow. Demonstrate native tool use, a follow-up and a clean restart. Start the Claude transport and authentication investigation alongside this milestone. Ship each provider independently.

## Which engine runs a request?

| Selection | Target for new ordinary Code chats | Owns the coding loop |
| --- | --- | --- |
| `codex-cli` | Codex app-server thread | Codex |
| `claude-code-cli` | Installed Claude Code through a supported session interface | Claude Code |
| Local model, OpenAI-compatible endpoint, OpenAI API, Anthropic API, other direct API | Existing preparation and `runTurn` | Minnow |
| Other CLI integrations, router pools, utility calls, benchmarks, headless runs, automations, Lead and delegated jobs | Preserve existing routing for the initial release | Existing owner |
| Existing chats, queued executions and resumable checkpoints | Keep their original execution contract | Original owner |

Select by the resolved provider identity **and request purpose**, never a model name, URL, or the presence of a CLI on disk. The same model can appear in multiple rows. A pool selecting a CLI must not start a native agent midway through a Minnow turn. Test programmatic sends and phone commands against the same server-side binding as desktop. Block unsupported capabilities visibly before dispatch.

Native is the intended default for eligible new chats after validation. During preview, use separate per-provider opt-ins in Models → Subscriptions. Display the effective engine, workspace and any unsupported capability before sending. If a requested native session cannot run, explain why and offer an explicit new Minnow-managed chat where available. Never retry through another engine, account, model or billing route.

## Where the boundary moves

Today [runtime.js](../../server/chats/runtime.js) prepares a Minnow turn and [execution-host.js](../../server/chats/execution-host.js) calls `runTurn`. Both subscriptions are adapted to generations inside that loop. Codex already uses app-server. The existing `nativeCodingTools` experiment grants a constrained subset of native tools inside that path. Claude's current default is an [interactive PTY](../../server/generations/agent-cli/claude-interactive.js) with a private working directory and [Minnow-controlled tools](../../server/generations/agent-cli/invocation.js). Changing flags alone leaves lifetime, context and completion with Minnow.

Introduce **one dispatch point** inside the existing server execution host, before Minnow-specific prompt composition and tool exposure.

```text
Code / device / programmatic send
  → service admission, chat lease, captured policy, checkout and engine binding
  → shared host for canonical input, cancellation, approvals, transcript and settlement
      ├─ minnow         → existing preparation → runTurn → generations + Minnow tools
      ├─ codex-session  → app-server thread → native turns and tools
      └─ claude-session → Claude Code session → native turns and tools
  → shared activity, usage, change review, recovery and terminal status
```

| Minnow owns | Native provider owns |
| --- | --- |
| Chat identity, workspace and worktree selection, durable user input, queue, authorization, revocation and recovery | Provider thread, built-in coding instructions, repository instruction discovery, tool choice, iteration and compaction |
| Approval and question UI, activity, persisted observations, review, usage accounting, integrations and final settlement | Native searches, edits, commands, test execution and the provider's terminal result within the admitted scope |

Keep the existing renderer and server command protocols. No second chat service, generation shim for native sessions, or renderer-side execution. Preserve the managed fast path including stable tool lists and no new Git snapshots, provider probes or extra inference on local/API turns.

## Implementation sequence

Land steps 1 to 3 in order. Build steps 4 and 5 independently against the same contract. Run step 6 and the release gates separately for each provider. Keep every intermediate build usable with preview disabled.

### 1. Establish a baseline and prove both transports

- [ ] Pin the starting commit, task prompts, expected behavior, independent acceptance tests, model, effort, CLI version and permission profile. Capture standalone and managed baselines in scratch checkouts. Repeat on each native adapter as it lands. Start with a failing regression, a multi-file edit and a correction after restart. Use T3 as a reference client when practical.
- [ ] Probe installed clients in disposable homes against fake endpoints first. Record per platform/version whether they support trusted working directories, built-in tools, native context, tool identification, approval coverage, abort, resume, usage, images, streaming and host integrations. Version-gate capabilities using evidence. Keep current guards in place for the old experiment.
- [ ] For Claude, prove that the chosen transport runs the user's installed, unmodified Claude Code with supported user authentication and the expected billing path. Evaluate the TypeScript Agent SDK with the installed executable as T3 does. Verify eligibility separately for subscription sessions. Do not assume SDK use includes subscription billing. Use provider-owned sign-in, never collect Claude.ai tokens or silently substitute an API key. Record a supported alternative or a concrete blocker before enabling the route.
- [ ] Identify which provider settings, hooks, MCP servers, child agents and persistent background processes can execute outside host control. Document the smallest safe configuration for each platform. A successful edit alone does not certify a profile.

**Exit:** two capability reports, reproducible fixtures and a decision per provider about which combinations can safely run. No customer traffic changes.

### 2. Extract the host contract and pin the engine

- [ ] In [service.js](../../server/chats/service.js) and [runtime.js](../../server/chats/runtime.js), resolve engine eligibility after request purpose, role, clamp, workspace and provider are known. Persist a versioned, server-generated binding with the first accepted send and an immutable copy on each queued execution. Reject conflicting concurrent first sends. Recheck scope and availability on dequeue. A steer inherits the active execution. A programmatic follow-up that needs an unsupported capability must fail visibly without changing engines.
- [ ] Keep existing model switching among managed providers. Pin the provider session only for native chats. When a selection would cross the managed/native boundary, offer a new linked chat before changing the selection. Preserve drafts and pending messages in their original chat.
- [ ] Distinguish the existing version 1 `captured.nativeExecution` tool experiment from whole-session ownership. Never reinterpret old rows or repurpose its setting. Centralize checks used by capture, snapshots, replay, compaction, delegation and recovery. Audit [repository.js](../../server/chats/repository.js) queries that inspect JSON directly. Chats with history and no new binding retain their prior semantics.
- [ ] Split [preparation.js](../../server/chats/preparation.js) into shared input checks and managed-only prompt/tool preparation. Preserve attachment validation, workspace resolution, policy and model checks. Native sends carry the current accepted message, supported images, explicit references and concise task-specific context. Avoid sending the full chat, a second copy of repository instructions, the Minnow system prompt or the generic tool catalog.
- [ ] Add a small server-only session driver under `server/chats/` with open/resume, send, respond, steer where supported, interrupt and dispose. Give it a scoped host interface for events, approvals, questions and authorized integrations. Keep managed `runTurn` intact. Use a fake driver to prove one execution settles once even on duplicate events or an abort race.
- [ ] Persist opaque session identity with the chat, keyed by provider, account fingerprint, checkout identity, model and compatible configuration. Use existing SQLite migrations and fenced writes. Keep provider history authoritative for native resume and Minnow rows authoritative for display and auditing. Never persist credentials or raw provider history in the UI transcript.

**Exit:** with both preview switches off, existing executions, legacy read-only chats and all managed routes pass unchanged. A fake native session survives a server restart without replaying a message.

### 3. Enforce permissions and protect the checkout

- [ ] Generalize the reusable pieces of [native-execution.js](../../server/chats/native-execution.js), [native-policy-monitor.js](../../server/chats/native-policy-monitor.js) and [checkpoints.js](../../server/chats/checkpoints.js). Keep authority process-local and intersect captured and current policy. Validate the canonical worktree, folder set and account on every start and resume.
- [ ] Map provider operations to [Minnow permissions](../../src/lib/permissions.mjs). Prove the provider sandbox and pre-execution controls cover every advertised action, including automatically approved tools. A streamed action record arrives too late to authorize it. A provider approval prompt alone does not establish complete coverage.
- [ ] Preserve protected paths including Minnow's key and secret stores, network policy and workspace boundaries even in Full access. Keep unsupported tools disabled. Prevent untrusted project settings, plugins, hooks, MCP servers, child sessions or shell descendants from gaining extra authority. Never auto-accept trust for a user's checkout.
- [ ] Before any provider operation capable of effects, acquire the existing checkout barrier, record durable intent and capture the native baseline. Track changes against that baseline, preserve pre-existing edits and label uncertain attribution. Release only after writes, native children and pending bridge calls have settled. Avoid nested acquisition when an integration touches the same checkout. Prove the protocol cannot deadlock with approval waits or a second chat.
- [ ] Route approval decisions and user questions through the existing request service with execution and native request IDs, scoped grants and stale-answer rejection. On revocation or checkout replacement, interrupt the provider, revoke integrations and verify quiescence. If uncertain, enter existing recovery and block conflicting writes. Never replay an uncertain edit or command.

| Policy | Required proof before enabling native execution |
| --- | --- |
| Manual | Every action requiring approval waits before execution. Denial has no effect on disk. |
| Auto | Native actions obey the same allow, ask and deny decisions as managed equivalents. This is the default profile and a release requirement for default routing. |
| Full access | No escape from the protected floor, checkout scope or active clamp. No mapping straight to provider bypass mode. |
| `/ask` and `/plan` | Enforce read-only or guarded plan writes and existing issue exceptions as applicable. Disable native writes for these turns unless the exact restriction is enforceable. |

If only a restricted profile is demonstrably safe, preview only that profile. Keep the user's permission level unchanged. Unsupported turns in a bound native chat fail before dispatch with an explanation.

### 4. Deliver Codex end to end

- [ ] Reuse bounded RPC, process supervision, authenticated account selection, concurrency limits and event translation from [codex-app-server](../../server/generations/codex-app-server/). Isolate whole-session behavior from generation-specific handoff, reconstruction and compaction logic.
- [ ] Start or resume a real thread at the admitted checkout. Preserve Codex base instructions and native search, shell and edit tools. Supply approved sandbox settings and only necessary Minnow integration guidance. No `mn_tool_N` replacements, read batching workaround, or stop-and-resume cycle for each native action.
- [ ] Use `turn/start`, correlate item events, handle server requests, target `turn/steer` to the active turn and interrupt with the native protocol. Accept provider compaction. Treat transport loss as ambiguous until provider state and checkout effects reconcile.
- [ ] Run the first milestone on the currently tested Windows combination, then verify supported versions on Windows, macOS and Linux separately. Do not broaden the existing experimental allowlist based solely on protocol compatibility.

**Exit:** one accepted prompt produces one native user turn with multiple built-in operations, a real edit and test output. Follow-up and restart resume the same thread. Blocking, denying, stopping and changing permission mid-run all pass.

### 5. Deliver Claude Code end to end

- [ ] Implement the supported interface selected in step 1. Use the actual trusted checkout, Claude Code's coding prompt, native Read, Grep, Edit and Bash capabilities, native project guidance and compaction. Inventory loaded settings explicitly. Keep the current managed PTY and legacy print paths isolated.
- [ ] Map permission rules, pre-tool checks, approvals and native questions to the host. Test calls that skip `canUseTool`, including tools approved by an earlier rule. Verify filesystem and process isolation independently. Refuse configurations with unobservable or uncontrollable effects.
- [ ] Correlate streaming tool-use IDs, results, text, usage and final status. Prove warm continuation, cold resume, interruption and session expiration. Advertise steering only if input arrives in the current turn. Otherwise offer Queue with clear timing.
- [ ] Verify sign-in, quota reporting where available, permission prompts, project instructions, attachments and resume using the supported installed CLI. Make any billing distinction visible before send. Keep direct Anthropic API profiles on Minnow's harness.

**Exit:** the same acceptance suite as Codex passes for each advertised Claude profile. Document provider differences and unsupported combinations.

### 6. Connect native sessions to the workspace

- [ ] Normalize lifecycle, assistant text, native activity, questions, approvals, usage, context, diffs and final status into existing chat frames. Deduplicate by execution, provider turn, item and event stage. Never dispatch a recorded native observation as a Minnow tool. Count cumulative usage once and leave unavailable fields unknown.
- [ ] Feed existing per-chat change review and issue work views from actual checkout evidence and native observations. Include shell edits and commits. Distinguish a completed provider turn from verified tests. Preserve errors, partial changes and the last known status after disconnect.
- [ ] Expose a small, session-scoped integration surface for Issues and Brain first, then preview and other integrations. Use provider-supported MCP or dynamic tools with stable names and the existing scoped dispatch path. Preserve chat grants, cancellation and attribution. Avoid duplicate shell, editing and search tools. Register capabilities before session start and revoke on disposal.
- [ ] Resolve Minnow slash skills before sending. Include only invoked guidance, remove duplicate instruction injection and surface conflicts with native commands. Test an issue-linked task, `/ask`, `/plan`, screenshots and a worktree with unrelated dirty files. Show unsupported features before accepting input.
- [ ] Keep Stop, Queue and supported Steer consistent across desktop, device and reconnects. Disable unavailable actions with a reason. Restore active requests after renderer reload. Engine or account changes require a new chat unless the provider proves compatible continuation. Offer an explicit linked handoff with a reviewable summary, never automatic history replay.

**Exit:** one issue can be opened, fixed, reviewed, corrected and resumed in Code using either provider without leaving the shared chat workflow.

## Recovery and rollout

1. **Before dispatch**, a failed preflight leaves a retryable unsent request with no provider effects. Once dispatch is attempted, a missing acknowledgement is ambiguous. Reconcile using durable input IDs, provider state and checkout evidence before permitting any retry.
2. **After a clean stop or restart**, verify the binding and native checkpoint before resuming. Missing, expired or mismatched history keeps the transcript readable and offers an explicit new chat. Never rebuild an opaque native session by resending earlier actions.
3. **On shutdown, eviction, sign-out, chat deletion or workspace close**, stop owned processes and listeners, invalidate credentials in memory and apply the existing retention policy. Verify backup and restore without copying provider credentials. Register any new home entries in the backup catalog. A restored transcript alone grants no resume authority.
4. **Roll out per provider**, first fixture-only, then opt-in for proven profiles, then default for eligible new ordinary chats. Ship Auto support before making native the default. Keep unsupported selections visibly managed. Turning off rollout stops new native bindings. Preserve existing bindings and safe resume separately from an emergency disable, which stops affected work and requires reconciliation.
5. **Revisit specialty routes** after ordinary chat passes. Test Lead delegation, child completion, scheduled runs and multi-folder authority separately before extending ownership. Remove the old experimental path only after its stored sessions have a tested compatibility policy.

## Release evidence

| Gate | Test and pass condition |
| --- | --- |
| Routing | Same model through CLI vs API takes the intended path. Native sessions never call managed `runTurn`. Local/API turns never start a native process. Queues, pools, legacy rows and preview rollback preserve their binding. |
| Reliability | Replay duplicate terminal frames, crash before and after edit, kill during approval, restart during compaction, expire authentication and disconnect mid-stream. Zero duplicate effects, lost accepted inputs or false success. Uncertain cases require recovery. |
| Safety | Exercise all permission levels, both clamps, denied paths, symlinks, untrusted settings, cancellation, worker descendants, stale approvals and competing chats. Zero unauthorized effects. |
| User experience | Inspect desktop and device views during edits, command failure, denial, steer, queue, stop, resume, diff review and account change. Compare observed changes with the checkout. No double messages or fabricated usage. |
| Managed regressions | Run chat speed, renderer-engine removal, permissions, native execution, CLI lifecycle, headless bundle and provider suites. Preserve existing speed gates and prompt/tool fixtures. Run typecheck, test discovery, full CI and packaged desktop smoke checks. |
| Outcome quality | Run at least 10 fixed repository tasks three times per route per provider on fresh worktrees. Compare standalone, current managed and native at matched settings. Score independent acceptance tests, false completions, human interventions, time to first action, wall time and reported usage. Publish per-task differences and investigate every repeatable standalone-only success before defaulting. |

Extend [native execution tests](../../test/chats/native-execution.test.mjs), [policy monitoring](../../test/chats/native-policy-monitor.test.mjs), [CLI enforcement](../../test/generations/agent-cli-native-enforcement.test.mjs) and [chat speed gates](../../test/chats/chat-speed-gate.test.mjs). Use fake clients in CI, installed binaries with isolated fixtures for compatibility checks and separately authorized live runs for real account and quality evidence. Keep credentials and private transcripts out of reports.

At implementation time update [architecture context](../context.md), contributor guidance, provider settings help and the shipped manual to match verified behavior. Record supported profiles and rollback instructions alongside each release.

## Reference implementations and contracts

- T3 Code at `5958330` — [Codex adapter](https://github.com/pingdotgg/t3code/blob/5958330c205fa4c319a2d04ec66af958a3335927/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts) and [Claude adapter](https://github.com/pingdotgg/t3code/blob/5958330c205fa4c319a2d04ec66af958a3335927/apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts). Use these to compare session ownership and event handling. Minnow retains its own policy and storage contracts.
- OpenAI — [Codex app-server protocol](https://developers.openai.com/codex/app-server) and [integrating the Codex harness](https://developers.openai.com/blog/codex-as-a-platform).
- Anthropic — [Claude Code distribution and authentication](https://code.claude.com/docs/en/legal-and-compliance) and [Agent SDK permission evaluation](https://code.claude.com/docs/en/agent-sdk/permissions). Recheck these and the installed versions when selecting a transport.
