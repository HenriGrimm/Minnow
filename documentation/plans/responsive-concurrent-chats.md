---
name: responsive-concurrent-chats
planType: build
overview: Keep typing, scrolling, switching and Stop responsive during long tool-heavy runs. Bound transcript rendering, isolate simultaneous chats, preserve ordered delivery and verify recovery under sustained load.
---

# Responsive long-running and simultaneous chats

## Implementation status

The renderer, delivery changes, browser and Electron benchmarks, and regression tests are implemented. See the [validation report](responsive-concurrent-chats-validation.md) for measured results, remaining limitations and failures. The targets below describe the original plan. An unchecked item still needs broader validation than the available evidence supports.

## Goal and scope

A user can leave a goal running for hours, start more chats, read old work, answer an approval in another chat and return to the latest output without losing position, text or control of a run. Cost per visual update should depend on visible content and recent changes. Saving, tools and execution must continue when a window is hidden, slow or closed, subject to existing host requirements.

Start with the measured Code regression. Apply the same rules to Issues, embedded conversations, paired devices and supported local or legacy streams. Include server delivery, persistence and recovery in load testing. Keep existing provider capacity, checkout serialization, permissions and turn ownership. A queued run must be distinguishable from one generating output.

### Evidence from December 3, 2026

The active Compact chat reached 1,659 entries including 851 tool results. After a renderer crash and automatic recovery, the new renderer again occupied roughly one CPU core. Its page contained 59,193 elements, including 1,596 direct children of the transcript. The server continued making progress.

In a 4.72 s Electron recording, style and layout consumed 3.13 s. Two scroll checks on each of 11 prose updates forced about 2.19 s of that work. One pass per update recalculated styles for 11,302 elements. Composer updates also invalidated layout. The trace establishes the rendering bottleneck. It does not establish the cause of the crash, a memory leak or server saturation. Verify the contribution of Compact backfill separately.

## Decisions and constraints

- **Proposed capacity.** Support 16 simultaneously active chats per workspace with one foreground transcript and an optional second visible surface. Measure 1, 4, 8 and 16, then stress 32. These are test loads. Actual parallel inference depends on provider slots, hardware and workspace conflicts. Exercise both enough slots and deliberate queuing.
- **One source of truth.** Keep the shared engine, canonical history, ownership, revisions, acknowledgements and session format. Apply ordered state changes independently of paint. Only superseded visual work can be skipped. Preserve every tool result, command, question, approval, cancellation, completion and error. No automatic history deletion or extra model compaction for UI performance.
- **One presentation per viewport.** Share data across surfaces. Each mount owns its scroll state, focus and scheduled work. Keep chronological native scrolling and the real latest reply accessible. Never cache a detached transcript per chat.
- **Progressive delivery.** Land measurement and the duplicate layout fix first. Separate grouping, paging and delivery changes so each can be measured and reverted independently. Keep new indexes disposable and reconstructible from canonical state.

### Proposed release targets

Use a documented reference machine, production assets, fixed viewport and a local scripted provider. Record OS, Electron version, build, refresh rate, zoom, fixture seed and sample count. Run one warmup and three measured trials. Report each trial and worst per-chat percentiles so one stalled stream cannot disappear into an average. Use renderer-local monotonic timings for UI measurements. Track provider wait and transport delay separately.

| User-visible outcome | Target at 1 through 16 active chats |
| --- | --- |
| Typing and Stop feedback | p95 input to presented change ≤50 ms. Stop targets the intended execution immediately and shows pending until acknowledged. |
| Foreground streaming | p95 received text to visible output ≤100 ms, including continued progress under a burst. Final text matches the authoritative answer. |
| Chat switching | p95 selection to usable warm transcript ≤150 ms. Cold selection shows correct identity and loading feedback within 100 ms, then usable tail within 500 ms on local fixtures. |
| Scrolling during generation | p95 frame gap ≤33 ms during continuous scrolling at 60 Hz. No chat-attributable task over 100 ms in steady state. Anchor drift ≤2 CSS px after layout settles. |
| Background activity | No hidden transcript paints or token-driven updates to another composer. Visible attention, failure and completion indicators update within 500 ms of receipt. |
| Bounded work | At most one scheduled follow measurement per viewport per frame in steady streaming. Zero collapsed historical detail bodies mounted on the reference fixture. Growing settled tool history tenfold with the same visible rows adds ≤10% transcript elements. |
| Recovery and endurance | Zero lost or duplicated effects, stale controls, cross-chat edits or renderer crashes. After warmup, repeated identical switch cycles return to baseline subscription, observer and timer counts. Post-GC retained heap at fixed history grows ≤10% between cycles 20 and 100. Record native footprint separately. |

These are proposed engineering gates, not measured improvements. Keep deterministic correctness and work-count assertions in ordinary CI. Run timing gates on controlled hardware. Document and investigate misses before revising a target.

## Relevant files

| Area | Existing owners and intended change |
| --- | --- |
| Stream application | `src/chat/shared-chat-bridge.ts` applies ordered frames and currently calls follow from both `onPaint` and `paint`. Coordinate with `src/markdown/renderer.ts`, `src/ui/stream-status.ts` and `src/ui/composer-send.ts`. |
| Transcript structure | `src/chat/transcript-turns.ts`, `src/ui/messages.ts`, `src/ui/chat-work.ts`, `src/ui/chat-work-tool-groups.ts` and `src/ui/chat-surface-state.ts` own grouping, append detection and retained state. |
| Viewports | `src/ui/history-pager.ts`, `src/ui/transcript-scroll.ts`, `src/ui/chat-scroll.ts`, `src/ui/shared-chat-host.ts` and `src/boot/render-idle.ts` own paging, anchoring, host movement and suspension. |
| Concurrent delivery | `src/chat/managed-chat-bridge.ts`, `src/chat/managed-chat-view.ts`, `src/chat/shared-chat-batch.ts` and `src/state/sessions.ts` handle subscriptions, legacy publication and session updates. |
| Server | `server/chats/presentation.js`, `middleware.js`, `runtime.js` and `transcript-store.js` in that directory own publication, stream writes, execution and durability. |
| Existing evidence | Extend the coverage in [production validation](chat-performance-production-validation.md) and preserve the [scroll contract](../contributor/chat-scroll.md). The earlier four-stream painter benchmark is useful as a small control. |

## Implementation steps

### 1. Reproduce the slowdown and build a correctness oracle

- [x] Capture a repeatable baseline with the real bridge, full application CSS, composer, pager and sidebar.
- Changes: Add `scripts/benchmark-concurrent-chats.mjs` with a seeded fixture, scratch Minnow home, disposable workspaces and loopback provider. Include a small conversation, a 1,650-entry chat with about 850 tool results and a final turn spanning 500+ entries, a tenfold history variant and a single very large Markdown reply. Mix code fences, reasoning, large tool payloads, images, compaction and nested work. Use 20 updates/s per active stream for 60 seconds, bursts of 100/s for two seconds and staggered tool boundaries. Also exercise synchronized completions. Keep a separate ordered reference log of expected text, tool IDs, requests, terminal states and durable effects.
- Verify: Introduce `node scripts/benchmark-concurrent-chats.mjs --scenario baseline`. Compare short versus long, Compact versus Full, pinned versus reading, and fresh mount versus continued append. Record mounted rows, backfill depth, style/layout count and time, input latency, queue age, bytes, CPU, heap and native footprint. Show the failing regression before fixing it. Use synthetic content only. Keep trace capture separate from timing runs.

### 2. Remove duplicate layout and redundant composer updates

- [x] A burst of text produces one visible update and one follow decision per viewport per animation frame at most.
- Changes: In the shared bridge, reduce validated deltas into current state immediately. Schedule the latest visual snapshot by chat, execution epoch and mount generation. Coordinate with the existing adaptive Markdown scheduler, including its immediate short-text path. Show first output promptly. Apply prose, reasoning, phase and status writes together. Route follow through one viewport owner after actual DOM changes. Deduplicate resize callbacks and jump-chip reads. Recheck user intent at flush time. Skip unchanged phase, detail, placeholder and accessibility attributes. Refresh composer controls on relevant state transitions, including queue, permissions and Stop availability. Preserve input selection, undo and IME composition. Flush or reconcile the final snapshot before removing live rows even when a frame callback is suspended.
- Verify: Count writes and geometry reads for 100 deltas, an empty phase change, a tool boundary, completion before paint and a switch during scheduled work. Assert exact prose, no stale callback and no repeated unchanged placeholder writes. Repeat the original trace and quantify the reduction. Extend `test/chat/shared-chat-live.test.mts`, `test/ui/stream-status.test.mjs` and the scroll tests.

### 3. Derive Compact summaries before constructing detail DOM

- [x] A collapsed turn can display accurate work counts, status and replies without constructing every tool and reasoning row.
- Changes: Extend the existing turn derivation into an indexed description of visible rows, work ranges and tool/result associations. Use stable chat, branch and message identity with revision checks for legacy indices. Update touched groups on append or late results. Invalidate affected ranges on edit, retry, branch switch, rewrite, compaction or truncation. Replace DOM-dependent counting and repeated prefix serialization where measured with revision-aware checks and a safe rebuild for uncertain changes. Keep live controls, actionable failures, requests, delegated work, todos, attachments, changed files, usage and selected final reply parts available. Materialize detail in slices on expansion and release settled detail on collapse. Preserve disclosure state and valid keyboard and ARIA relationships.
- Verify: Compare incremental output with a clean full derivation after each fixture mutation. Cover failed and grouped calls, bookkeeping tools, steering, handoffs, hidden messages, multiple reply parts, late results and superseded compaction. Expand a 500-action turn, inspect the oldest and latest results, collapse and reopen. Confirm original order, counts and actions in Compact and Full. Extend `test/ui/chat-work.test.mjs` and `test/ui/chat-work-tool-groups.test.mjs`.

### 4. Bound mounted history in both views

- [ ] Opening, scrolling and appending for hours keep the mounted transcript proportional to the viewport and active interactions.
- Changes: Page over renderable groups, skipping collapsed ranges by index. Keep the existing two-viewport preload intent and six-millisecond construction slices. Bound both ends during long append and reverse scrolling, including within a single expanded turn. Retain measured space for evicted ranges and correct estimates around a stable visible anchor. Invalidate heights on width, font, zoom and disclosure changes. Protect live owners, focused controls, selection and pending interactions until safe to release. Dispose row listeners, observers, timers and card registrations. Route jumps, search hits and history actions through an ensure-mounted operation. Preserve supported find, copy, links and keyboard navigation across unloaded ranges. Use the same logic for embedded transcripts.
- Verify: Extend `test/ui/history-pager.test.mjs`, `test/ui/messages-history-chunking.test.mjs` and `test/ui/transcript-scroll-browser.test.mjs`. Traverse oldest to newest twice while streaming. Exercise wheel reversal, touch, keyboard, scrollbar drag, Jump to latest, late images, resize, zoom and view toggles. Verify the final paragraph clears the composer, upward readers stay anchored, downward return resumes follow immediately and evicted rows remain reachable. Check the tenfold DOM bound and absence of detached row accumulation.

### 5. Isolate foreground, background and embedded presentation

- [ ] Switching views never interrupts execution or lets one chat repaint another chat's controls.
- Changes: Preserve managed project summaries and full streams for mounted chats. Track actual consumers per window and surface, deduplicate same-chat subscriptions and release the last consumer on unmount. Keep the single shared composer ownership contract. Suspend hidden painting and catch up once on reveal. Coalesce sidebar and activity updates by changed chat. Keep unread state, goal evaluation, attention, notifications and completion processing independent of visibility. Release settled observer chains, obsolete frame payloads and inactive indexes. Avoid hydrating unrelated histories. Evict only safely recoverable clean state, preserving unsaved drafts, conflicts and local execution ownership.
- Verify: Alternate A → B → A during hydration, open the same and different chats in Code and Issues, switch workspace, hide and restore windows, then close a secondary window. Assert one delivery per intended consumer, independent scroll anchors, intact drafts and no background focus theft or false read receipts. Cover local streams, managed roots, children, goals, loops, paired clients and headless jobs. Extend `test/ui/stream-chat-dom-remount.test.mjs`, `test/ui/sidebar-streaming-switch.test.mjs` and `test/chats/presentation-client.test.mts`.

### 6. Bound delivery queues and recover slow subscribers

- [ ] One stalled renderer, reconnect or large transcript cannot delay unrelated chats or grow an unlimited backlog.
- Changes: Instrument per-chat pending bytes, oldest age, snapshot frequency, serialization, database time and event-loop delay. Preserve sequence, epoch, offset and rewrite checks before merging contiguous text. Scope asynchronous hydration and callbacks to the current connection and subscription. Honor stream write backpressure per subscriber. Start recovery when pending presentation data exceeds 1 MiB or two seconds of lag, allowing one authoritative snapshot to stream with flow control. Replace obsolete presentation backlog with a fresh versioned baseline and ordered continuation. Reconcile outstanding requests, receipts and offline outcomes through existing durable paths. Never discard commands or replay side effects. Bound retries, cancel obsolete reads and ensure fair service across chats. Avoid full-history broadcasts or saves on token-only updates. Verify provider queues, independent workspaces and checkout locks under contention before changing scheduling.
- Verify: Throttle one subscriber, delay one history read, inject duplicate, missing and reordered deltas, reconnect across an epoch change, and race a rewrite with a late snapshot. Confirm healthy clients meet targets, the slow client converges exactly, obsolete work drains and pending bytes stay bounded. Compare persisted history and receipts to the reference log after reload and server restart. Exercise Stop during admission, active generation and recovery, plus save conflicts and retries. Extend `test/chats/presentation.test.mjs`, `test/chats/delivery-recovery.test.mjs`, `test/chats/process-restart.test.mjs` and `test/state/session-save-backoff.test.mts`.

### 7. Prove simultaneous operation and sustained recovery

- [x] Publish comparable before and after results with explicit failures and skips.
- Changes: Add benchmark scenarios `matrix`, `soak` and `check`. Run the matrix with one and two visible surfaces, a slow paired client and both plentiful and constrained provider capacity. Drive real typing, scrolling, send, queue, steer, edit, retry, approval, denial and Stop against distinct chat IDs. Include permission prompts arriving together and a background failure while typing. Run a 60-minute 16-chat soak with repeated switches, tool bursts, reconnects and a controlled renderer restart in a scratch profile. Separate fixed-history retention cycles from growing-history measurements. At 32 chats require correct delivery, bounded queues, working controls and recovery after load drops. Report the highest measured load meeting latency targets.
- Verify: Run the new script with `--scenario matrix`, `--scenario soak` and `--scenario check`. Compare every final transcript, pending request, terminal state and effect count to the oracle after reopening. Check production Electron and browser layouts, narrow paired view and a packaged desktop smoke run. Record skipped environments as unverified. Investigate native growth or crashes independently of JavaScript heap.

### 8. Enforce the regression checks and document the contract

- [x] A future duplicate follow, eager hidden mount, cross-chat update or missed final reply fails an automated check.
- Changes: Add small deterministic tests to normal discovery and a controlled performance job with machine-readable thresholds, per-load results and a nonzero exit on breach. Require an available browser in the performance job. Keep local diagnostics opt-in and free of transcript bodies. Update `documentation/context.md`, `documentation/contributor/chat-scroll.md` and contributor commands with ownership, recovery, reproduction and measured limits. Keep dated evidence alongside this plan. Preserve bundle ceilings.
- Verify: Demonstrate the gate catches a deliberately duplicated follow and a missing terminal update in isolated fixtures. Run `npm run test:chats`, `npm run test:check-coverage`, `npx tsc --noEmit`, `npm test`, `npm run build` and `npm run check:performance-budgets`. Compare unrelated failures against the starting revision. Re-run the reference trace after all changes.

## Acceptance checklist

- [ ] The original long Compact workload meets the latency and DOM targets. Full view and expanded work stay navigable.
- [ ] The 1, 4, 8 and 16 chat runs meet the proposed gates with no lost output, duplicate effects or misdirected controls.
- [ ] Hidden, embedded, paired and reconnected views converge with the canonical transcript and preserve independent user state.
- [x] The endurance run, restart and 32-chat overload checks pass. Evidence distinguishes provider queuing from UI delay.
- [x] Regression checks run automatically and the final report lists measured capacity, limitations and remaining failures.

## Risks and open questions

The largest correctness risk is evicting a row that still owns a live interaction. Migrate those owners before eviction and test them across remounts. A single huge reply can still dominate Markdown parsing even with bounded history. Profile that fixture and incrementally parse stable blocks if it misses targets, checking final output against a clean render. If a change regresses transcript fidelity, revert that isolated presentation change and retain the measurement harness. No storage migration is planned.
