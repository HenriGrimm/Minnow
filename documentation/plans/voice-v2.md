# Voice v2: dictation and read-aloud that just work

**Status:** Phases 0–4 built, 2026-12-15 (uncommitted). See "As built" below for where it differs from the design.
**Replaces:** the Python voice runtime, built-in whisper-tiny dictation, Models → Voice and Settings → Audio.

Voice in Minnow is two features: **dictation** (talk, and your words appear in the composer, Fluid or anywhere else that takes text) and **read aloud** (Minnow speaks a reply). Today both are slow, fail most of the time, and need setup that most people never finish. This plan replaces the whole stack with one on-device engine that ships with the app, needs no Python, GPU or account, is ready before you need it, and has one settings page with a handful of plain controls.

## As built (2026-12-15)

What changed from the design once it met real numbers and code:

- **Shortcut is Mod+Shift+D**, not Ctrl+Shift+Space: Ctrl+Shift+Space switches input methods on Windows and Linux. Hold to talk, tap to toggle.
- **Kokoro is fp32** (`kokoro-multi-lang-v1_0` files pinned to Hugging Face commit `f7b96bb`), 354 MB. Only the 27 English voices are offered: the phonemizer that ships (the `phonemizer` package, eSpeak NG in WASM) is English only. Kokoro always gets phonemes; plain text without a lexicon crashes the process.
- **No Piper.** Kokoro produced first audio about 1.2 s after opening a cold engine on the dev machine (model load included), so the weak-CPU fallback was not needed for this pass.
- **First download is about 462 MB** for English (108 MB Parakeet 110M archive + 354 MB Kokoro), not 230 MB. The multilingual model is a 488 MB archive, 672 MB on disk. The 110M model comes from the k2-fsa GitHub release archive; its Hugging Face repo is empty.
- **Defaults picked:** background download 60 s after boot once onboarding is complete; Parakeet 110M for English and 0.6B v3 for other languages or Higher accuracy; voice clone and voice design dropped.
- **Read aloud is voiced in pieces sized to the audio still queued**, not "a short first chunk then whole sentences": Kokoro fp32 runs at about 0.35× real time plus about 0.25 s per piece, so a 40-word first sentence took 3.9 s to first sound and a long sentence after a short one left a gap. The first piece is about 7 words (0.36 s to first sound); later pieces are cut to what the measured seconds-per-word can finish before the queued audio runs out. No gaps in either case.
- **Measured (dev machine, i9-14900K, 4 threads):** engine ready in 40 ms, first listen session ready at 660 ms with the 110M model, finals carry word times. An engine killed mid-dictation restarted and the replayed utterance landed within 4 ms of its original time.
- **Not yet done from Phase 0:** packaged-build checks on macOS (hardened runtime and `DYLD_LIBRARY_PATH`) and Linux, the mid-range laptop numbers and the WER clip set. The engine host sets `DYLD_LIBRARY_PATH`/`LD_LIBRARY_PATH` for the child; whether the macOS hardened runtime keeps it is unverified.

## Principles

1. **Works on a fresh install.** No runtime to install, no model to pick, no provider to connect. Turning voice off is the only setup.
2. **The mic is never gated.** Pressing the mic starts capturing at once. Nothing you say is lost while the engine wakes up, loads or downloads.
3. **Words appear as you speak.** Interim text shows within half a second, and the final text lands within a few hundred milliseconds of the end of a sentence. Dictation never waits for a pause before it shows anything.
4. **Voice never touches the GPU.** The GPU belongs to the chat model. llama.cpp plans its layout to a measured VRAM margin (see `project_local_inference_bench_2026_12`), and a voice model on CUDA either fails or makes the chat model thrash. The engine runs on the CPU with a capped thread count.
5. **One engine, one protocol, every surface.** The composer, Fluid, read-aloud, the phone companion and a future voice mode all use the same two streams. No surface has its own transcription path.
6. **Failures are visible and fixable where they happen.** The mic and the speaker button show their own state. An error says what happened and offers the one action that fixes it. No error sends you to another app.
7. **Settings say what you get, not how it works.** No beam sizes, compute types, compression ratios or runtime buttons. Engine choice is there for people who want a provider, collapsed by default.

## What is wrong today

The stack has three engines behind four backends, split across two settings pages.

| Path | What it is | Default? |
| --- | --- | --- |
| Built-in dictation | `@xenova/transformers` 2.x (deprecated) running whisper-tiny in a worker thread of the tool server (`server/voice/builtin-worker.js`). Batch only. | Yes, for dictation |
| Local voice | A Python venv with CUDA torch, `transformers==4.57.3`, faster-whisper, an unpinned Git fork of qwen-tts patched in place after install, an attempted flash-attn compile and imageio-ffmpeg (`server/voice/provision.js`). One `http.server` process on a random port (`server/voice/python/worker.py`). | No, but it is what "set up voice" leads to |
| Provider | OpenAI-compatible `/v1/audio/transcriptions` and `/v1/audio/speech` through Providers. | No |
| System voice | `speechSynthesis` in the renderer. | Yes, for read-aloud |

### Why it breaks

1. **The mic waits for the server.** `SttStreamClient.start()` opens the WebSocket, waits for `ready`, and only then starts capturing (`src/voice/stt-stream-client.ts:166`). `ready` needs the Python worker spawned, torch imported, CUDA initialised and Whisper loaded. Cold, that can take longer than the 20 s `STT_READY_TIMEOUT_MS`, and then the first press fails with "did not become ready in time", and everything said while it tried is gone.
2. **The worker is started on demand and never supervised.** The first mic press spawns Python (`runtime-manager.js:286`). If it crashes (the dev machine's `voice-worker.log` has a `0xC0000005` exit), nothing restarts it; the next press pays the cold start again.
3. **"Streaming" is an energy gate, not streaming.** The worker's `SttStreamSession` (`worker.py:830`) treats any incoming chunk with RMS above a fixed `0.012` as speech and transcribes only after 0.55 s below it. It never sends partials. A quiet mic, AGC or noise suppression keeps speech under the threshold and nothing comes back. A fan or a noisy room keeps it above the threshold and everything comes back in one lump at Stop. Transcription runs on the request thread under a global lock shared with TTS.
4. **The install is a moving target.** The qwen-tts fork is installed from a Git URL with no commit pin, then two source patches are applied to its files in `site-packages` so it works with the pinned transformers. torch is installed twice (once, then force-reinstalled to "pin" it). Any upstream change breaks a fresh install, and repair re-runs the whole thing. On the dev machine the venv is 13 GB and the voice models another 3.2 GB.
5. **Built-in dictation downloads after you have spoken.** whisper-tiny is fetched from the Hugging Face hub (`allowLocalModels = false`) when the first recording is submitted, so the first dictation waits on a download, and fails outright offline or when the hub is unreachable.
6. **Every status check rescans the disk.** `loadVoiceConfig()` (`server/voice/config.js:17`) runs hardware detection and `listInstalledVoiceModels()` with `rebuildFromDisk: true` on every `/api/stt/status`, `/api/tts/status`, transcription and stream start, and the mic does a status round trip before it opens.
7. **Voice competes with the chat model for VRAM.** Qwen3-TTS in bf16 and faster-whisper on CUDA load next to llama.cpp, which plans to the MiB.
8. **The system voice cannot see your voices.** Two causes:
   - Chromium's `speechSynthesis` on Windows lists only **SAPI 5** voices. On the dev machine that is David and Zira. Voices added in Windows Settings → Time & language → Speech are **OneCore** voices (Mark, on the same machine), registered under a different key. Chromium never enumerates them. Narrator's natural voices are in neither store; Windows does not expose them to apps through a public API.
   - Our picker reads `speechSynthesis.getVoices()` once, synchronously (`src/voice/settings-form.ts:1115`). Chromium fills that list asynchronously and announces it with `voiceschanged`, which nothing listens for. Opened early, the picker shows only "System default".

### Why it is slow

- **Cold start in the critical path:** Python spawn, torch import, CUDA init and model load all happen after the press.
- **Batch dictation waits twice:** first for 2.5 s of silence (`silenceTimeoutSeconds`), then for WebM decode → WAV → upload → full transcription. Nothing appears until all of that is done.
- **Qwen3-TTS is a language model that speaks.** It generates codec frames autoregressively, then decodes them. First audio takes seconds on a GPU and is slower than real time on a CPU.
- **Read-aloud waits for the whole reply** and sends it as one request.
- **Capture runs on the main thread** through a deprecated `ScriptProcessorNode`.

### Fluid

Fluid does not use the system voice. It uses the same STT path as the composer (`src/fluid/engine/transcribe.ts`): the live stream when the local backend is up, plus two-minute audio pieces that are transcribed in batch after Stop. The batch pass is why it works more often than dictation: it does not depend on the stream becoming ready or on the energy gate. It is inaccurate for two reasons: the model is whisper-base (yours) or whisper-tiny (the default), and none of the backends return timestamps, so `splitTextAcrossBursts` spreads the text over speech bursts by length and guesses where each word fell.

### Settings

Voice settings live in two places: Models → Voice (`src/ui/models/voice-panel.ts`, 1,331 lines, plus `src/voice/settings-form.ts`, 1,172 lines) and Settings → Audio (devices). Models → Voice exposes about 40 knobs, among them Whisper beam size, compression ratio threshold, log-prob threshold, compute type, attention implementation, `torch.compile`, Qwen sampling, voice design prompts and voice cloning, plus Install / Repair / Start / Stop for the Python runtime.

## The new design

### Shape

```
 Renderer (composer, Fluid, read-aloud, phone)            Tool server                        Voice engine (child process)
 ┌─────────────────────────────┐   /api/voice/listen   ┌───────────────────────┐   IPC    ┌──────────────────────────────┐
 │ VoiceInput                   │ ─── PCM 16 kHz ─────▶ │ voice/hub.js           │ ───────▶ │ VAD → segmenter → recognizer │
 │  AudioWorklet, ring buffer   │ ◀── partial/final ─── │  sessions, routing     │ ◀─────── │  partials, finals, word times│
 ├─────────────────────────────┤   /api/voice/speak    │ voice/engine-host.js   │          │ sentence splitter → TTS      │
 │ VoiceOutput                  │ ─── text (streamed) ▶ │  spawn, warm, restart, │ ───────▶ │  PCM 24 kHz per sentence     │
 │  AudioWorklet player, queue  │ ◀── PCM ───────────── │  idle unload           │ ◀─────── │                              │
 └─────────────────────────────┘                        │ voice/models.js        │          └──────────────────────────────┘
                                                        │  pinned catalog, store,│
                                                        │  background download   │
                                                        │ voice/provider.js      │──▶ OpenAI-compatible audio APIs
                                                        └───────────────────────┘
```

Three pieces, each small:

- **Voice engine:** a Node child process that owns the native speech runtime and the models. It does nothing but turn audio into text and text into audio. A native crash takes down only this process.
- **Engine host and hub (tool server):** spawns the engine, keeps it warm while voice is in use, restarts it after a crash, unloads it when idle, and routes each session to the engine or a provider.
- **VoiceInput and VoiceOutput (renderer):** one capture class and one playback class that every surface uses.

### The engine

**Runtime: [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) through `sherpa-onnx-node`** (2.0.4, December 2026, Apache-2.0). One native addon covers VAD, offline and streaming recognition, and TTS. It ships prebuilt binaries as optional dependencies for win-x64, win-arm64, darwin-x64, darwin-arm64, linux-x64 and linux-arm64, so there is no compiler, Python or CUDA on the user's machine. The win-x64 package is 24.5 MB: the addon, the sherpa C API and its own `onnxruntime.dll`.

It runs in its own process for three reasons:

- A native crash kills only the engine. The host restarts it, and the user sees at most one lost utterance.
- Its `onnxruntime.dll` never shares a process with the copy the server loads for embeddings (`@xenova/transformers` → `onnxruntime-node`). Two copies of one DLL name in one Windows process is how you get a load-order crash.
- macOS needs the library path set for the child, which a child process makes easy (see Phase 0).

The child is `process.execPath` with `ELECTRON_RUN_AS_NODE=1` in packaged builds (see `reference_packaged_node_children_electron_run_as_node`) and plain Node in development. `sherpa-onnx-*` goes in `asarUnpack`.

**Models**

| Job | Default | Size | Why |
| --- | --- | --- | --- |
| Voice activity | Silero VAD (`silero_vad.onnx`) | 0.6 MB, **ships in the installer** | Cuts speech into utterances and finds the end of a sentence. Under 1 ms per 30 ms chunk. MIT. |
| Dictation, English | Parakeet TDT 110M, int8 (`sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8`) | 103 MB | Open ASR leaderboard average WER 7.49. whisper-tiny is around 12 and whisper-base around 10. Punctuation and capitals included. Small enough to re-decode the open utterance every 400 ms for live text. CC-BY-4.0. |
| Dictation, other languages, or "Higher accuracy" | Parakeet TDT 0.6B v3, int8 (`sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8`) | 466 MB | 25 European languages with automatic language detection; average WER 6.34. About 17–30× faster than real time on desktop CPUs, by one project's own figures. CC-BY-4.0. |
| Read aloud | Kokoro-82M v1.0, int8 (`kokoro-int8-multi-lang-v1_0`) | 126 MB | Best quality at this size: 54 voices, 8 languages. Apache-2.0. |
| Read aloud on weak CPUs | Piper `en_US-lessac-medium`, int8 | 20 MB | Under 200 ms to first audio. Picked automatically when Phase 0's check says Kokoro cannot keep up on this machine. |

The first download is therefore about **230 MB** (English dictation plus Kokoro). A non-English locale, or turning on Higher accuracy, adds 466 MB.

**How recognition works.** Parakeet is an offline model, so the engine streams it the way the leaderboard models are best used:

1. Silero VAD splits the incoming audio into utterances.
2. While an utterance is open, the engine re-decodes it about every 400 ms and sends the result as a partial.
3. When VAD finds the end of the utterance, the engine decodes it once more, sends that as final, and keeps the word timestamps that TDT gives.

Decoding whole utterances matters. Cutting audio into fixed chunks instead (2.4 s in one study) roughly doubles Parakeet's WER.

**Pronunciation for Kokoro.** sherpa-onnx 2.0 removed eSpeak NG to drop a GPL dependency, and its English lexicon fallback **silently drops words it does not know**. That is fatal for a developer tool: product names, identifiers and file names would vanish from what it reads. The engine therefore converts text to phonemes itself with eSpeak NG (the `phonemizer` package, eSpeak NG compiled to WASM; GPL-3.0, which is fine under AGPL) and passes them to sherpa through `GenerationConfig.phonemeCodepoints`. Before that step, a small normaliser spells out what eSpeak reads badly: `camelCase` and `snake_case` are split into words, paths are read by their last part, and code blocks are already skipped by `extractSpeechText`.

**Thread budget.** Recognition and TTS each get at most `min(4, cores / 4)` threads, so a dictated sentence does not take the CPU away from a llama.cpp model that is spilling experts to RAM.

**Download.** sherpa publishes its models as `.tar.bz2`, and Node has no bzip2 decoder. Minnow publishes the unpacked files of each pinned model as assets of a `voice-models-v1` release in its own repository. That is the primary URL; the upstream Hugging Face mirror is the fallback. Every file has a SHA-256 in `server/voice/models.js`. Downloads go into a staging directory, check free disk space first, and survive interruption (the logic in today's `server/voice/download.js` that already does this is kept).

**Licences.** Parakeet's CC-BY-4.0 needs attribution, which goes in Settings → About → Licences. Phase 0 must check the licence of the Piper voice. Excluded because of their licences:

- TEN VAD: Apache-2.0 plus a clause against uses that compete with Agora.
- Kroko streaming models and Moonshine's non-English models: non-commercial.
- Supertonic: OpenRAIL-M use restrictions.
- Pocket TTS stock voices: some are CC-BY-NC.

**Ruled out**

- **Whisper.** It is slower than Parakeet at every size and has a fixed 30 s window, so it cannot give live partials cheaply.
- **transformers.js in the renderer.** It would compete with the UI for the main thread and the GPU.
- **`webkitSpeechRecognition`.** It does not work in Electron. The cloud mode has no API key, and Electron stubs the on-device mode.
- **`Windows.Media.SpeechRecognition`.** It needs MSIX package identity, which an NSIS install does not have, and its dictation is online with a 10 s limit.
- **macOS SpeechAnalyzer.** It would need a Swift helper process and adds nothing that sherpa does not already do on every platform.

### Dictation, step by step

1. **Press.** `VoiceInput` calls `getUserMedia` and starts an AudioWorklet that downsamples to 16 kHz mono Int16 and writes 20 ms frames into a ring buffer. It opens `/api/voice/listen` at the same time. No status request comes first: the renderer already knows voice state from the server's push feed.
2. **Warm-up.** Frames go out as soon as the socket opens. The hub queues them until the engine is ready, so a cold engine costs latency, never words. If the model is still downloading, audio is kept (capped at the session limit) and transcribed when it lands. The mic shows `Getting dictation ready… 42%` as its tooltip.
3. **Speech.** The engine's VAD finds speech. While an utterance is open, the engine re-decodes it every ~400 ms and sends `partial`. The composer shows it in the interim style (`DictationRange` already does this).
4. **Pause.** When the VAD sees ~500 ms of silence, the engine decodes the utterance once more and sends `final` with word timestamps. The composer commits the text. Long utterances are cut at the quietest point after 20 s so partials stay cheap.
5. **Stop.** Click the mic, press the shortcut again, or (if enabled) stay silent for the pause length. The engine flushes the open utterance and sends `done`. With finals already committed per utterance, Stop takes one short decode.

Dictation no longer stops itself after a pause by default: with live text there is no reason to. "Stop listening when I pause" stays as an option.

### Read aloud, step by step

1. **Press** the speaker on a reply, or, with **Read replies automatically** on, send a message.
2. `VoiceOutput` opens `/api/voice/speak` and sends text. For a finished reply that is the whole text. For a reply that is still streaming, it sends each new chunk (`speak.append`) and ends with `speak.end`.
3. The engine splits text into sentences (`extractSpeechText` already strips markdown and code), synthesises the first sentence, and streams its PCM back. It synthesises sentence n+1 while sentence n plays.
4. Stop, another speaker press, or starting dictation cancels playback and the queued sentences.

### Protocol

Two WebSockets, the same shape for every engine, on the per-boot session token like every other `/api/*` route.

`/api/voice/listen`

| Direction | Message | Meaning |
| --- | --- | --- |
| → | `{ type: 'start', purpose: 'dictation' \| 'fluid', language?, timestamps?: 'none' \| 'word' }` | Open a session. Audio may follow at once. |
| → | binary | 20 ms frames, 16 kHz mono Int16 LE |
| → | `{ type: 'stop' }` / `{ type: 'cancel' }` | Flush and finish, or drop everything |
| ← | `{ type: 'state', engine: 'downloading' \| 'loading' \| 'ready', progress? }` | Engine state while the session waits |
| ← | `{ type: 'partial', utterance, text }` | Interim text for the open utterance |
| ← | `{ type: 'final', utterance, text, t0, t1, words? }` | Committed text, times in ms from session start |
| ← | `{ type: 'done', text }` / `{ type: 'error', code, message, action? }` | End of session |

`/api/voice/speak`

| Direction | Message | Meaning |
| --- | --- | --- |
| → | `{ type: 'speak', id, text, voice?, speed? }` | Speak this text |
| → | `{ type: 'append', id, text }` / `{ type: 'end', id }` | Stream more text, then close the input |
| → | `{ type: 'cancel', id }` | Stop now |
| ← | `{ type: 'audio', id, sampleRate }` then binary PCM | Audio for the next sentence |
| ← | `{ type: 'done', id }` / `{ type: 'error', … }` | End |

`error.action` is one of `open-voice-settings`, `retry`, `allow-microphone`, `download`, so every surface can render the same fix button.

The hub pushes `voice.state` (engine phase, download progress, active engines) on the existing multiplexed live feed, so the mic and the settings page never poll.

### Providers and the system voice

- **Provider dictation** keeps the OpenAI-compatible `/v1/audio/transcriptions` call. The engine still runs VAD (a 2 MB model, loads in milliseconds), and the hub uploads each utterance as a WAV when it ends. Provider dictation gets per-utterance finals instead of one result at Stop, but no partials.
- **Provider read-aloud** keeps `/v1/audio/speech`, called per sentence so playback starts after the first one. Anyone who wants a heavier local voice (Qwen3-TTS, a voice clone) runs it as an OpenAI-compatible server and adds it as a provider. Minnow no longer installs one.
- **System voice** stays as a read-aloud choice. The picker listens for `voiceschanged`. On Windows it says that apps only get the older SAPI voices, not the ones added in Windows Settings or Narrator's natural voices, and points to the on-device voices. On Linux it needs speech-dispatcher and often lists nothing, so it is hidden when the list is empty. It is also the automatic fallback while the on-device voice is still downloading, so read-aloud works in the first minute after install.

### Settings → Voice

One section in Settings, replacing Models → Voice and Settings → Audio. `#/app/models/voice` and `#/app/settings/audio` redirect here.

```
Voice
Dictation and read-aloud run on this computer. Nothing you say leaves it.

┌──────────────────────────────────────────────────────────────────────┐
│ ● Ready · on-device · English                          [ Try it ]   │
│   (or) ◐ Getting voice ready · 112 of 230 MB            [ Pause ]   │
│   (or) ✕ Voice could not start: <reason>                [ Retry ]   │
└──────────────────────────────────────────────────────────────────────┘

DICTATION
  Dictation                         [ On ]
  Language                          [ English ▾ ]      (from the system locale; others add a 466 MB model)
  Higher accuracy                   [ Off ]            (466 MB, a little slower)
  Stop listening when I pause       [ Off ]   after [ 2 s ▾ ]
  Shortcut                          Ctrl+Shift+Space   hold to talk, tap to toggle

READ ALOUD
  Read aloud                        [ On ]
  Voice                             ( Heart ▶ ) ( Michael ▶ ) ( Emma ▶ ) ( George ▶ ) …
  Speed                             ───●─── 1.0×
  Read replies automatically        [ Off ]

MICROPHONE AND SPEAKER
  Microphone                        [ System default ▾ ]  ▁▃▅▇▅▃
  Speaker                           [ System default ▾ ]
  ▸ Audio processing                echo cancellation, noise suppression, auto gain

▸ USE A PROVIDER INSTEAD
  Dictation                         [ On-device ▾ ]  → provider + model when chosen
  Read aloud                        [ On-device ▾ ]  → system voice, or provider + model + voice

STORAGE
  Voice models                      230 MB                                [ Remove ]
  Old voice runtime                 16.2 GB, no longer used               [ Remove ]   (only when found)
```

- **Try it** opens an inline panel: talk, watch the words appear, then hear them read back. It is the whole health check.
- The **Voice** row is a row of chips. Each plays a short sample on click and selects on a second click.
- The status card is the only place that shows engine state. Download progress also appears in the mic tooltip, never as a toast.
- Settings search keeps working: the catalog entries move from `models.voice.*` and `audio.*` to `voice.*`.

### The mic and the speaker button

| State | Mic | Tooltip |
| --- | --- | --- |
| Idle | mic icon | Dictate (Ctrl+Shift+Space) |
| Listening, engine ready | level bars driven by the worklet | Listening. Click or press Ctrl+Shift+Space to stop |
| Listening, engine warming | level bars with a slow ring | Getting dictation ready… 42%. Keep talking. |
| Finishing | short spinner (under 300 ms) | Finishing |
| Error | brief red accent, then idle | What happened, plus the fix as a button in the status line |

The ring and bars animate only while listening; idle shows no animation, as with Fluid (see `reference_ui_animation_costs_local_tokens`).

While a reply is read aloud, its speaker button becomes a stop button and a small **Reading** pill with Stop and speed sits above the composer, so playback can be stopped from anywhere.

### Configuration

`config.voice` becomes:

```jsonc
{
  "version": 2,
  "dictation": {
    "enabled": true,
    "engine": "device",            // device | provider
    "language": "en",              // default from the system locale; non-English uses the multilingual model
    "highAccuracy": false,         // true uses the multilingual model for English too
    "stopOnPause": false,
    "pauseSeconds": 2,
    "provider": { "providerId": "", "model": "" }
  },
  "readAloud": {
    "enabled": true,
    "engine": "device",            // device | system | provider
    "voice": "<default voice id>",
    "speed": 1,
    "autoRead": false,
    "system": { "voiceUri": "" },
    "provider": { "providerId": "", "model": "", "voice": "" }
  },
  "audio": {
    "inputDeviceId": "", "outputDeviceId": "",
    "echoCancellation": true, "noiseSuppression": true, "autoGainControl": true
  }
}
```

Model files, the session limit (30 min for dictation, the recording length for Fluid) and thread counts are not settings.

**Migration** (`normalizeVoiceConfig` reads v1 once and writes v2):

| v1 | v2 |
| --- | --- |
| `stt.backend` `builtin` or `local` | `dictation.engine: 'device'` |
| `stt.backend` `provider` | `dictation.engine: 'provider'`, keeps provider id, model, language |
| `tts.backend` `local` | `readAloud.engine: 'device'` |
| `tts.backend` `browser` with a chosen `voiceUri` | `readAloud.engine: 'system'`, keeps the voice |
| `tts.backend` `browser` with no voice chosen (the old default) | `readAloud.engine: 'device'` |
| `tts.backend` `provider` | `readAloud.engine: 'provider'`, keeps provider id, model, voice, speed |
| `audio.*` | `audio.*` unchanged |
| `limits.silenceTimeoutSeconds` | `dictation.pauseSeconds`; `stopOnPause` stays off |
| everything else (Whisper and Qwen knobs, clone prompts) | dropped |

At boot the server kills a voice worker left running from v1 (its pid is in `~/.minnow/voice/meta.json`). It does not delete the old venv or models on its own; Settings → Voice → Storage offers that, with the size.

### Fluid

Fluid's transcriber becomes a `listen` session with `purpose: 'fluid'` and `timestamps: 'word'`:

- Finals carry real word times, so keyframes land on the actual "this" and `splitTextAcrossBursts` is only the fallback for provider dictation.
- The two-minute audio pieces and the batch "refined" pass go away for on-device dictation: each final is already a full-quality decode of its utterance. The pieces stay only for provider dictation, which needs files to upload.
- The 270 s stream rotation goes away; a Fluid session lasts as long as the recording.
- Pause sends `stop` and Resume opens a new session, as today.

## What goes, what stays

**Deleted**

- `server/voice/python/`, `provision.js`, `runtime-manager.js`, `preload.js`, `local-stt.js`, `local-tts.js`, `builtin-stt.js`, `builtin-worker.js`, `builtin-audio.js`, `download.js` (its staging and recovery logic moves to `models.js`), `stt-catalog.js`, `tts-catalog.js`, `refs.js`, and their routes in `server/voice/routes.js`
- `server/stt/` and `server/tts/` (replaced by `server/voice/hub.js`, `provider.js` and the two sockets), `~/.minnow/tts-cache`
- `src/ui/models/voice-panel.ts`, `src/voice/settings-form.ts`, `catalog-stt.ts`, `catalog-tts.ts`, `voice-fit.ts`, `voice-session.ts`, `stt-stream-client.ts`, `tts-stream-client.ts`, `recorded-audio.ts`, most of `src/config/voice-meta.ts`
- Models → Voice section, its section id and its settings-registry entries; Settings → Audio
- `@xenova/transformers` stays a dependency only if embeddings still need it; voice stops using it
- Tests for all of the above (`test/voice`, `test/stt`, `test/tts`, voice parts of `test/ui` and `test/os/models-app`)

About 12,800 lines of source go, plus their tests. The replacement should be around 3,000.

**Kept**

- `DictationRange` (interim and final text in the composer), `extractSpeechText`, the silence detector's level stream (for the meter)
- The provider calls in `transcribeWithProvider` and `synthesizeWithProvider`, moved into `server/voice/provider.js`
- The robust parts of the model downloader: staging directory, disk-space check, manifest lock, recovery after an interrupted download
- `voice` in `NEVER_BACKED_UP` (`server/backup/catalog.js`); the new models live under `models/voice/`, which the `models` backup category already covers

## Performance budgets

Measured by `scripts/bench-voice.mjs` against recorded clips, on the reference CPU, engine warm unless stated. A test fails CI when a budget is missed, in the style of `test/chats/chat-speed-gate.test.mjs`.

| Measure | Budget |
| --- | --- |
| Press → capturing | < 50 ms (no network round trip before capture) |
| Speech → first partial | < 500 ms |
| End of speech → final | < 300 ms for utterances up to 10 s |
| Stop → `done` | < 300 ms |
| Cold engine start (spawn + load), hidden by buffering | < 2 s |
| Read-aloud press → first audio | < 400 ms |
| Engine idle memory after unload | 0 (process exits) |
| GPU memory used by voice | 0 |
| Accuracy on the bundled English clips | WER at or below the spike's measured baseline, recorded in the test |

## Phases

### Phase 0: spike and measure

- **Packaging:**
  - Load `sherpa-onnx-node` in an `ELECTRON_RUN_AS_NODE` child (see `reference_packaged_node_children_electron_run_as_node`) from a packaged, signed build on Windows x64, macOS arm64 and Linux x64, with `sherpa-onnx-*` in `asarUnpack`.
  - On macOS, the hardened runtime strips `DYLD_LIBRARY_PATH`. Either rewrite the addon's rpaths to `@loader_path` in an `afterPack` hook and re-sign, or add the `allow-dyld-environment-variables` entitlement. Prefer the rpath fix.
- **Recognition:** measure on the dev machine and on a mid-range laptop: load time, RSS, time to first partial, end of speech → final, and WER on 20 recorded clips. The clips cover a quiet room, fan noise and developer vocabulary ("npm", "TypeScript", "useEffect", "Minnow", "llama.cpp"). Candidates:
  - Parakeet 110M and 0.6B v3.
  - Cohere Transcribe 2.0 Nano. Added to sherpa on 2026-12-12; claims 5.22 WER in English; Apache-2.0; 492 MB.
  - Nemotron streaming 0.6B at 560 ms. True streaming; 443 MB.

  Decide whether 0.6B v3 is fast enough on the laptop to be the default for everyone.
- **TTS:**
  - Kokoro first-audio time on x86 with a short first chunk, with eSpeak NG phonemes passed in.
  - The Piper threshold check.
  - Pocket TTS with a CC0 or CC-BY voice, as a low-latency candidate.
  - The Piper lessac voice's licence.
- **Isolation:** confirm the voice engine and the server's own ONNX runtime (embeddings) never share a process.
- **Exit:** model choices and budgets filled in from numbers, not estimates. The latency figures in this plan are estimates from published benchmarks; none were measured on x86 desktops for these exact files.

### Phase 1: engine, host and protocol

- `sherpa-onnx-node` and `phonemizer` as dependencies, `sherpa-onnx-*` in `asarUnpack`, `silero_vad.onnx` under `build/` or a resources folder so it ships in the installer.
- `server/voice/engine/` (child entry, recognizer, VAD segmenter, TTS sentence pipeline with the eSpeak NG phonemizer and the identifier normaliser), `engine-host.js` (spawn, IPC with `serialization: 'advanced'`, warm, crash restart with replay of the open utterance, idle unload after 10 minutes), `hub.js` (sessions, routing, queueing while warming), `models.js` (pinned catalog with SHA-256 per file, Minnow-owned release mirror as the primary URL and the upstream URL as fallback, background download).
- `/api/voice/listen` and `/api/voice/speak`, `voice.state` on the live feed, `provider.js`.
- Config v2 and migration in `server/config/validators.js`, with the partial-save tests.
- Tests: protocol, segmenter on recorded clips, migration, host restart with a fake engine, provider adapters with a stub server.

### Phase 2: renderer and surfaces

- `src/voice/input.ts` (AudioWorklet capture, ring buffer, socket) and `src/voice/output.ts` (worklet player, sentence queue, output device).
- Composer dictation on the new input: no pre-press status call, warming state, interim text, shortcut (window-local, registered in `shortcut-catalog.ts`).
- Read-aloud on the new output: per-sentence streaming, the Reading pill, system-voice fallback while downloading.
- Fluid on `purpose: 'fluid'` with word times.

### Phase 3: Settings → Voice

- New section with the layout above; Try it; voice chips with samples; storage rows; redirects from Models → Voice and Settings → Audio.
- Settings catalog, search index, registry manifest and product-wiki entries.

### Phase 4: delete and migrate

- Remove everything in "Deleted", the old routes and the old tests.
- Kill a running v1 worker at boot; the Storage row for the old runtime.
- Background download of the default models after onboarding (with a visible Skip), and for existing installs on the first idle minute after updating.
- Docs: `documentation/manual/extend/voice.md` rewritten as the user manual page for Settings → Voice, `documentation/context.md` (voice architecture, storage, routes), `documentation/manual/apps/settings.md`, `AGENTS.md` scoped suites (`test:voice`).

### Phase 5: later, separately

- **Hands-free voice mode:** talk, the agent answers out loud, talk again. The two sockets already support it; it needs barge-in (dictation cancels playback) and echo handling.
- **Windows installed voices:** a small helper that uses the WinRT `SpeechSynthesizer`, which sees OneCore voices (the ones added in Windows Settings → Speech) and, unlike speech recognition, should not need package identity. Verify that first. Worth doing only if the on-device voices are not enough. Narrator's natural voices stay out of reach either way.
- **Project vocabulary:** bias recognition toward the open workspace's identifiers (file names, symbols), if the chosen recognizer supports hotwords.
- **Global push-to-talk** for dictating into other apps.

## Open decisions

1. **When the default models (about 230 MB) arrive.** Recommended: download them in the background after onboarding, with Skip, and for existing installs on the first idle minute after updating.

   Alternatives:
   - **Bundle them in the installer.** It grows by about 230 MB, but voice works offline from the first second.
   - **Download on first use.** No disk is used by people who never use voice, but the first dictation waits for the download. Captured audio is kept meanwhile, so nothing is lost.
2. **Default dictation model.** Recommended: Parakeet 110M for English locales and 0.6B v3 for everything else, unless Phase 0 shows 0.6B v3 is fast enough on a mid-range laptop to be the only default.
3. **Whether to keep voice clone and voice design.** Recommended: drop them from Minnow and leave them to providers.
