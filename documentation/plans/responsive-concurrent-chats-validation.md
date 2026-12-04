# Long and simultaneous chat validation

December 3, 2026 · [Implementation plan and original trace findings](responsive-concurrent-chats.md)

## What changed

The expensive part of the original recording was repeatedly laying out thousands of old rows while new prose arrived. The renderer now combines pending text paints and follow requests, keeps collapsed long work as a summary and builds nearby pages as the reader moves. A chat switch can restore a reading position without caching the detached transcript. No stored messages are discarded.

The managed bridge retains ordering across metadata, execution changes, append offsets and completion. The server reads the presentation tail directly, avoids duplicate project notices for embedded subscribers and bounds queued writes for slow presentation streams. A blocked client can reconnect to a fresh baseline. A saturated renderer can also pause consumption of one socket channel. Other channels remain usable. Tool dispatch stays separate.

## Matched renderer comparison

The reference machine was an Apple M5 Max running Darwin 25.6.0. Chrome 158.0.8127.108 ran a production Vite fixture at 1440 × 1000 with the Graphite styles and an 860 × 659 transcript. Both builds used the same synthetic content, main chat observer, pager, sidebar, composer markup and input driver. The comparison used revision `56ff0efa3` and the implementation checkout. The workload traversed three turns with 275 tool results each, returned to the tail, streamed for ten seconds and settled. Each build had one warmup and three measured trials. The updated numbers below use the rerun after the delayed downward-scroll fix. A later resize refinement was tested separately in the concurrency matrix. Other local tests ran during parts of the comparison.

| Measure | Compact before | Compact after | Full before | Full after |
| --- | ---: | ---: | ---: | ---: |
| Mounted transcript elements | 20,717 | 724 | 20,714 | 723 |
| Hidden tool bodies in collapsed work | 550 | 0 | 0 | 0 |
| Text receipt to updated DOM, p95 ms by trial | 38.9 / 36.2 / 45.0 | 17 / 17.3 / 16.9 | 70 / 83.5 / 83.8 | 17 / 16.8 / 17.4 |
| Style plus layout, seconds by trial | 3.41 / 3.59 / 4.08 | 0.25 / 0.26 / 0.26 | 5.56 / 6.31 / 6.39 | 0.26 / 0.26 / 0.27 |
| Median layout count | 502 | 279 | 443 | 285 |

Style and layout totals include initial rendering, traversal and settlement. Input measures an injected edit to the next animation frame. Text timing ends when the expected foreground DOM is present at an animation frame. Neither measures physical display presentation. The fixture checks each chat's text on each update and its exact final answer. Bursts arrive together and the driver waits for foreground progress before the next tick, so tick counts matter when interpreting throughput.

The short control stayed at 392 elements. One early updated run ended 87 px above the tail. A delayed downward scroll event had arrived after layout grew. The fix preserves follow in that case and has a dedicated regression test. All nine cases in the final Chrome comparison ended at the tail. Early exploratory runs with missing theme styles or a narrow fixture were discarded. Electron also exposed position drift from replaying a tool row's entrance animation on remount. Recycled pages now skip that animation.

## Electron comparison

A separate ten-second matched run used Electron 43.2.0, an isolated hidden BrowserWindow and the same fixture at 860 × 746. Long Compact text p95 fell from 51.8 to 10.0 ms and style plus layout from 4.66 to 0.42 s. Full text p95 fell from 93.9 to 9.4 ms and style plus layout from 7.09 to 0.45 s. The short control recorded a 70 ms input p95 on the old revision and 8.2 ms on the updated build. These are single trials. They include neither the user's provider nor all desktop background services.

The updated Electron check held 598 transcript elements at both 280 and 2,800 rounds per turn when the visible page boundaries matched. It also checked disclosure eviction and restoration, switching within two CSS pixels, 96 further tool rounds with separately delivered results, a larger formatted reply, and exact final answers. It met the timing bounds for the short 16-stream run.

## Concurrent rendering

Each case runs for 60 seconds. One foreground chat receives typed input. Multi-chat cases also mount an independent embedded transcript, switch the foreground every two seconds and verify each stream against its own expected text. The harness sends approximately 20 batches per second, with five cumulative updates per chat in each burst batch. The 32-chat cases are overload observations. Timing thresholds apply through 16.

The first Chrome matrix ended 23 px above the tail once, in Full with eight chats. Follow-up measurements showed a composer wrap reducing the viewport by 23 px at the end of typing. Five isolated repeats settled at the tail. Resize now consumes any queued follow immediately after layout. The check explicitly shrinks the viewport during a stream. The matrix records both the immediate offset and the offset after two frames. All ten revised Chrome cases had zero offset at both points. In an intermediate Electron run with 32 chats the first sample was within half a pixel of the tail, but a second sample was 22.5 px away while typing continued. The final harness stops accepting injected edits between those samples, waits for layout and checks the two-pixel bound without issuing a scroll. The separate live resize check remains in place.

Both final matrices passed. The table shows the higher p95 across Compact and Full for each load, in milliseconds. Each case recorded 297–299 input samples and 1,176–1,198 foreground updates. Each multi-chat case switched 29 times. All expected answers matched. At both tail samples the maximum absolute offset was 0.5 px. No steady-state long task was reported in these runs.

| Active chats | Chrome input | Chrome text | Chrome switch | Electron input | Electron text | Electron switch |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 15.9 | 17.0 | — | 8.0 | 8.8 | — |
| 4 | 15.7 | 17.9 | 19.1 | 8.5 | 9.9 | 11.6 |
| 8 | 16.1 | 18.0 | 19.2 | 8.6 | 10.0 | 12.0 |
| 16 | 16.0 | 18.0 | 19.6 | 9.1 | 10.1 | 12.2 |
| 32 | 16.1 | 18.0 | 19.5 | 8.8 | 10.0 | 12.7 |

The worst p95 animation-frame interval was 16.8 ms in Chrome and 10.3 ms in Electron. Switch timing covers a warm in-memory selection through the next animation frame. Cold hydration, continuous native scrolling, physical Stop feedback and paired network latency were not timed by this matrix.

## Endurance

The first exploratory hour used an earlier renderer and accumulated every timing sample in growing arrays. It completed 1,799 switches but retained heap rose from 25.56 to 29.15 MB, above 10% over the whole hour. That measurement includes the harness. The revised fixture uses timing histograms and adds a second visible transcript. The revised 16-chat hour passed with 66,201 batches, 17,882 input samples, 1,799 switches and matching final answers. Across 90 samples, listener count stayed at 260. Post-GC heap went from 26.10 MB at switch 19 to 26.25 MB at switch 99 and 27.14 MB at switch 1,799, a 4.0% increase overall. Input, text and switch p95 were 12.0, 20.9 and 29.6 ms. The longest observed steady-state task was 90 ms. The transcript ended at the tail. Continuous typing also grew the fixture composer and moved the top of the transcript partly outside the window. This run measures sustained delivery and retention, with separate short checks for viewport positioning.

The hour-long run started before the final scroll refinements. An additional eight-minute run on the revised code completed 239 switches, with 25.95 MB at switch 19 and 26.33 MB at switch 239. These are post-GC JavaScript heap measurements. Native process memory and GPU memory are outside this check.

## Delivery and correctness

- The production runtime fixture admits 16 distinct chats, retries one command ID, stops one held request and compares each reopened HTTP transcript with SQLite. A separate 32-chat case deliberately queues inference behind two provider slots and checks for one exact answer per chat.
- The restart suite exercises a real server process restart, child question recovery and exactly-once tool effects. Transport coverage pauses an ordered channel while another advances on the same socket. Writer tests cover drain, overflow and timeout.
- The scrolling tests cover delayed follow, reversal, zoom, disclosure restoration, late tool results, growing local and managed histories, ordinary completed turns and all 45 calls in a paged search fixture.
- Negative controls in a disposable checkout duplicated a follow call and omitted terminal delivery. The respective checks failed with two reads instead of one and a settlement mismatch.

## Build and regression checks

TypeScript, test discovery coverage, production build, bundle budgets, architecture inventory, product wiki and all ten compiled Electron host boundary tests passed. The focused renderer, transport, delivery and restart runs passed 278 tests with no skips. The full suite is red on both revisions. A comparison of distinct failing test and suite labels found 81 on the starting revision and 80 on the implementation run, with no new failing label. The removed failure was a stale paired pin assertion. The test now checks that pin metadata stays unset before acknowledgement and is recorded afterwards. The separate chat suite had the same 21 distinct failing labels on both versions. Remaining failures include worktree fixtures, model detection, provider expectations and existing UI checks.

## Scope

The browser fixture drives the renderer directly. The runtime tests exercise the HTTP service separately. Provider slots, available memory, tool contention and shared workspace conflicts still determine actual throughput. The benchmark does not certify every combination of provider, plugin, device or permission prompt. It does not establish the cause of the earlier renderer crash. No user conversation was replayed or edited.

Paging deliberately keeps exceptional and interactive rows. A history dominated by such rows, a single very large reply or many simultaneously selected pages can still cost more. Full transcript data and derived indexes also grow with history. Native find and select-all see mounted content. Minnow search can load and reveal an older indexed message.

See [commands and measurement definitions](../contributor/commands.md#concurrent-chat-regression-checks) and the [scroll contract](../contributor/chat-scroll.md).
