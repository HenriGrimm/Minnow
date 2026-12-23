# Local inference: selection, lifecycle and verification

The library id names one checkpoint. A runtime is a way to serve it, not another copy of it. The picker and saved chats use the library identity. Only a bound request needs an engine provider id, server-reported model id and loopback URL.

## Selection

| Host | GGUF | MLX snapshot |
| --- | --- | --- |
| Apple M3 or newer, macOS 26.4+ and native device check passes | Splash if accepted; otherwise llama.cpp | Splash if accepted; otherwise optional MLX |
| Other Apple silicon | llama.cpp | Optional MLX where supported (macOS 14+) |
| Windows, Linux or Intel Mac | Existing llama.cpp variant selection | Not offered |

1. `server/models/engine-resolver.js` evaluates the load choice, saved per-library choice, then the applicable global preference. A specific incompatible choice produces a refusal and alternative, not an implicit conversion. A global preference applies across formats only where it can work. Custom llama.cpp builds and llama-specific settings are preserved. Context pins, idle time and text-only choices can carry across. Existing configuration and provider records do not need rewriting.
2. `download-plan.js` groups shards, projector and snapshot files, then quotes model, assistant and runtime costs. Before installation, `splash/preinstall-families.json` is a hint based on architecture, depth and hidden size, not a whitelist. Refresh it with `scripts/update-splash-hints.mjs` against an unpacked validated release. An unknown family can still pass an installed release's checks. Approximate storage and memory figures are not admission guarantees. Optional runtime sizes are estimates.
3. `splash/inspect.py` uses the **release's** Python and installer helpers to prepare header inputs for families, device-check, model-check and vision-check. GGUF splits, auxiliary vision files, MLX configuration and tensor headers are checked, not the publisher or filename. Local cache keys cover version, target and file identities, sizes and timestamps, including the assistant when checked. A floating Hub revision expires after six hours; a pinned revision is keyed by commit. Inspection failures are distinct from a negative verdict.
4. `engine-setup.js` and the existing download queue fetch approved parts. Family metadata selects the draft repository. Its snapshot is pinned to a commit and weight SHA-256s checked before the install record is published. Drafts are shared under `models/assistants`; cleanup after deletion keeps them if a remaining dependency is uncertain. Neither MTP nor arbitrary llama.cpp drafts substitute for them. A load rechecks the actual local pair. Chat can use an installed compatible fallback before starting a turn, but never initiates an unapproved download.

## Runtime boundary

- The first install uses the [official Splash 1.9.1 release](https://github.com/incoai/splash/releases/tag/1.9.1). `splash/release.js` pins the archive size, SHA-256 and commit. Newer same-major updates require agreement between the release digest and checksum file, device compatibility and the installer/CLI contract. These are interface checks, not independent quality certification. One previous installation is retained for local rollback. The installed LICENSE and THIRD_PARTY_NOTICES are read directly, not copied into the app bundle.
- `models-runtime/splash` contains versioned files, the active pointer, data and compatibility cache. The helper sources are read from the app with Node, including inside Electron's archive, then executed with bundled Python. No system Python, compiler or package manager is part of setup. Serving uses original weights, offline mode, no web UI, an allocated loopback port and the actual identity from `/v1/models` after `/ready`.
- `serve.js` serializes Splash starts, reuses a live checkpoint, accounts for resident engines, owns records and stop/restart events, and starts the existing activity pollers. The supervisor watches its control pipe, asks the server to stop and bounds process-group cleanup. Native idle release keeps the endpoint. Process recovery is separate from request retry: an interrupted response is not replayed on a different engine. Users can decide whether to continue a failed task.
- `src/models/splash-settings.mjs` keeps Glimmer's BF16 cache, fixed verification, one lane, no ANE or disk cache, and 1.0/64/0.95/0.05 sampling with xhigh effort separate from other families. The tested 32K context can be selected explicitly. Automatic uses the family and available budget up to 128K, with larger supported manual choices. Family restrictions gate KV, streaming and state options; the release plans PLE and expert residency. Performance controls do not requantize the checkpoint. Experimental settings have not passed the Glimmer quality matrix.
- The normal runner supplies the stable tool list and message history. Prompt reuse is salted by chat, or uniquely per request when disabled or missing a chat id. Cross-chat reuse is opt-in. Only token-identical prefixes match; a compacted transcript gets no credit for removed tokens. The provider adapter preserves tool and message order, translates local parameter spellings and refuses unsupported sampler/grammar controls. Requests use existing generation streaming, cancellation and priority handling.
- `splash/activity.js` maps native status counters, cache totals, accepted drafts and `memory_governor.host_telemetry.phys_footprint_bytes`. Last-request rates use final response timings. First token is measured from local admission until a content, reasoning or tool delta, not from the first progress event. The launcher RSS is not model memory.

## Measurements on M5 Max, 40 GPU cores, 128 GiB

**Sparkle reference** (2026-12-22): 135 matched observations on Splash 1.9.1. Glimmer Q8_0, MLX 8-bit and MLX 4-bit respectively delivered 71.2, 69.2 and 108.5 pooled generation tokens/s at 33.69, 33.72 and 20.67 GiB highest sampled memory. Each passed 24/24 held-out checks. MLX 4-bit was fastest in this comparison; Q8 remains the quality reference. This does not establish lossless quantization, model equivalence or performance on other machines. Sparkle is not a runtime dependency.

**Minnow generation API** (2026-12-23): same on-disk checkpoints, 384-token outputs, fresh code excerpts and a follow-up on each excerpt. Nominal 2K / 16K / 64K are input workloads, not exact tokenizer counts (roughly 1.8–2.0K / 14.9–16.0K / 59.2–64.9K). The first request has a fresh body after a short warmup; a few shared prefix tokens can hit. Glimmer requested low effort for this throughput comparison, not the reference quality profile. Single runs, not pooled estimates. Each cell is **first delta in seconds, cold / follow-up**. Last column is **generation tokens/s at 16K, cold / follow-up**.

| Checkpoint and runtime | 2K | 16K | 64K | 16K generation |
| --- | ---: | ---: | ---: | ---: |
| Glimmer MLX 4-bit, Splash | 1.63 / 0.13 | 16.04 / 0.17 | 70.77 / 0.16 | 63.9 / 80.7 |
| Same, MLX | 2.82 / 0.78 | 27.72 / 0.90 | incomplete | 20.2 / 20.1 |
| Glimmer GGUF Q8_0, Splash | 1.66 / 0.16 | 17.51 / 0.23 | 77.12 / 0.22 | 47.1 / 48.1 |
| Same, llama.cpp | 3.02 / 0.54 | 23.51 / 0.53 | 107.21 / 0.65 | 17.6 / 17.8 |
| Qwen4 35B UD-Q4_K_XL, Splash | 0.30 / 0.04 | 2.42 / 0.04 | 10.94 / 0.05 | 169.3 / 174.9 |
| Same, llama.cpp | 1.04 / 0.14 | 9.12 / 0.15 | 40.76 / 0.17 | 105.3 / 108.3 |
| NemoChonk Nano 95B UD-Q8_K_XL, Automatic → llama.cpp | 1.57 / 0.18 | 12.76 / 0.20 | 61.74 / 0.28 | 43.3 / 43.2 |

The MLX 64K attempt returned no final usage or usable warm result. No comparison is inferred from it. The process-tree footprint samples after the 64K pairs were 19.04, 35.64 and 27.53 GiB for Splash 4-bit Glimmer, Q8 Glimmer and Qwen4 respectively; these are not peak figures. In a separate 32K Glimmer MLX 8-bit vision session, native footprint fell from 33.78 to 0.51 GiB with one-minute idle release. A solid blue test image was identified correctly. Splash reported an incompatible vision tensor in the tested MLX 4-bit snapshot; text and tools worked.

**End-to-end checks:** in a disposable home with no engines installed, setup reused the MLX 4-bit folder and installed Splash and its matched assistant, not MLX or llama.cpp. A Code chat read and searched a fixture, edited a function, ran a failing test, repaired the function and finished in 21 seconds. A follow-up and independent test run confirmed three passes. The server reported 100,160 cached tokens out of 115,462 across 11 requests (86.7%), and a 17.87 GiB engine footprint. A separate cache isolation check reused 2,368/2,400 tokens within one chat and zero across chats. Two tool calls and their results, abort, native engine crash/restart, damaged launcher repair, a separate optional MLX install, and a small Discover → download → llama.cpp load were also exercised. Glimmer Uncensored Q8 passed inspection only.

## Windows assessment

Keep Minnow's existing upstream llama.cpp selection. [ik_llama.cpp](https://github.com/ikawrakow/ik_llama.cpp) is a credible comparison candidate: Windows builds, CPU/CUDA, expert caching and DFlash. It is a divergent fork, not proof of Splash DFlash-2 assistant interchangeability or a general Windows speedup. [Windows ML's experimental GGUF backend](https://learn.microsoft.com/en-us/windows/ai/new-windows-ml/command-line/samples/language-model-benchmark) is llama.cpp-based and its GPU setup requires additional build tooling. Neither was benchmarked on Windows here. The resolver tests simulate host restrictions; actual Windows GPU acceleration, Intel and older Macs, a real second Splash release/rollback, and quality at experimental precision settings were not verified.
