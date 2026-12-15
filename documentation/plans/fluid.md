# Fluid: show and tell from the composer

**Status:** design, 2026-12-15. Nothing built yet.
**Screens:** [`fluid.html`](fluid.html) is a clickable sketch of the composer flow. Open it in a browser and press the record button.

Fluid lets you show the agent what you mean instead of describing it. Pick a window, a Minnow preview tab, a screen or a region of a screen, talk while you point at things, and send. The agent gets the recording as two tracks plus text:

- **Keyframes:** a few sharp frames, taken where the screen settled at the moments that mattered, sized so code and UI text stay readable.
- **Motion track:** cheap low-res frames, only over the stretches where the screen actually moved, so a toast that flashes for 300 ms or a janky animation is not lost.
- **Text:** your words with timestamps and, for Minnow's own surfaces, what happened in the app (the click, the console error, the failed request).

The motion track goes as real video to models that take it, and as contact sheets to image-only models. If the agent needs more, it can rewatch any stretch at a higher frame rate or resolution. A minute of recording costs about a tenth of the tokens of the same clip sent as 1 fps video, and keeps both legibility and motion.

## Principles

1. **One press once it is set up.** The first press in a chat asks what to record. Every press after that starts recording straight away.
2. **Never a surprise.** Recording only starts from your press, and while it runs you can always see it is running: in the composer, as an outline on the source, and as a pill when you leave Minnow. The agent cannot start a recording.
3. **Cheap by default.** The default send is keyframes, motion where it happened, and words. Detail is a choice you can see the price of before you send.
4. **Words lead, pixels follow.** Speech is the index into the recording. Keyframes are picked where you said "this", where you clicked, and where the screen settled after a change.
5. **Sharp where it is still, moving where it moves.** Still screens get a few readable frames. Moving stretches get a cheap low-res track. Nothing is spent on seconds where nothing changed.
6. **Calm while idle, alive while recording.** Recording is the only time anything moves. With nothing recording, Fluid runs no animation at all, because one running animation costs local models tokens per second (see `reference_ui_animation_costs_local_tokens`).

## The flow

### First press: what to record

The Fluid button sits in `#composerInsetActions` (`index.html:1584`) next to the mic, mounted the same way `ensureMicButton` mounts the mic (`src/ui/composer-voice.ts:585`). The first press in a chat opens a popover anchored to it:

- **Source tabs:** *Minnow* (preview tabs, browser tabs, editor, terminal), *Windows*, *Screens*. Each source is a live thumbnail tile. Minnow is the first tab and the preview is preselected when one is running, because Code is the product.
- **Select a region…** opens a dimmed overlay on every display. You drag a box, and the outline stays on screen during the recording.
- **Microphone** picker with a live level meter, using the device and processing settings from Models → Voice (`loadVoiceMeta`).
- **Show cursor and clicks** (on) and **Include system sound** (off).
- **Detail:** Glance, Standard or Detailed, with the cost per minute shown under the control.
- **Record.** The choice is saved on the chat.

Right-click on the button, or click the source name on the strip or the clip card, to open the popover again.

### Every press after that

The press starts recording the remembered source at once. There is no countdown. If the source has gone (the window closed or the preview tab was removed), the popover opens with a one-line note instead.

### While recording

The composer grows a **live strip** above the textarea:

- a live thumbnail of the source with a REC marker;
- a mono timer and the source name;
- your words appearing as you speak, using streaming STT where the backend supports it;
- a timeline of the whole clip so far, compressing as it grows:
  - your voice as a waveform;
  - **pips** dropping onto it at each moment Fluid notices: a click, a speech anchor, or the screen settling after a change. When two moments land within about 700 ms of each other, the pips merge, so you can watch the keyframes being chosen;
  - soft **motion bands** under the stretches where the screen moved (those become the motion track);
- for Minnow surfaces, a line of the latest context events (click, console, network);
- Pause, Discard and Stop.

The Fluid button becomes a stop square with a progress ring for the maximum length. The Send button turns into **Stop and send**. The mic button is disabled, because Fluid already has the mic.

A preview tab being recorded gets an accent outline and a "Recording" tag in its URL bar. A window, screen or region source pulls you out of Minnow, so control moves to a **floating pill** at the top of that display: dot, timer, waveform, Pause, Stop, and Stop and send. The pill is content-protected, so it never appears in the recording.

### Stop: the clip card

Stopping hands the strip over to a **clip card** in the same place. The pips that were chosen morph into a filmstrip using a same-document view transition. That morph is the one bit of choreography in Fluid, and it shows what the agent will see. The card holds:

- play (the full recording, for you), duration, source;
- the **token estimate**, with a breakdown on hover: keyframes, motion, words, events, and the same clip as 1 fps video for comparison;
- the filmstrip, in time order, which is exactly what the agent gets:
  - keyframes, each labelled with its time and why it was picked;
  - motion tiles, one per stretch, drawn the way this model receives them: as a contact sheet, or as a short clip that plays on hover;
  - hover any tile and press × to leave it out;
- the transcript. Double-click it to fix a word before sending;
- the detail switch, which re-picks frames instantly with no re-recording;
- where it goes: "Stays on this machine" or "Goes to Anthropic";
- a warning when the selected model cannot read images, saying the agent gets your words and the event log, with a model switch.

The textarea stays usable. Typed text goes with the clip.

### Send and history

The user bubble shows the clip compactly: duration, source, estimate, the filmstrip (keyframes and motion tiles) and two lines of transcript. Timestamps in the agent's reply that match `m:ss` render as chips. Clicking one highlights the nearest keyframe, or the motion tile that covers it, and seeks the player.

### Keyboard

| Key | Action |
|---|---|
| `Esc` | Stop and review (never discards) |
| `Enter` | Stop and send |
| Right-click / `Shift`+click | Change source |
| In-window shortcut (default `Ctrl+Shift+Space`, rebindable) | Start or stop for the active chat |
| Same shortcut, global | **Stop** from anywhere while recording. Global **start** is opt-in (see Open questions) |

Discard is only a button, because it is the one action you cannot take back.

### Edge cases

| Case | Behaviour |
|---|---|
| Model can't see images (`canSendModelImages` says no) | The card warns. Projection sends the transcript and events only. Switching model is one click. |
| Speech-to-text off or failing | Recording still works and the agent gets frames and events. The card says "No transcript" and links Models → Voice. Built-in STT needs no setup, so it is the fallback. |
| Chat is streaming | Send queues like any message (`composer-message-queue`). Recording while the agent works is fine. |
| Mic denied or missing | Record video only, with a one-line note on the strip. Same error copy as dictation. |
| Screen permission missing (macOS) | The popover shows a row that opens System Settings → Privacy → Screen Recording. Windows needs no permission. |
| Max length reached | Stops into the card. The ring shows the last 15 s. |
| Second recording while a clip is staged | Adds a second clip (at most 3 per message). |
| Plain browser tab (no Electron) | Uses the browser's own `getDisplayMedia` picker. No Minnow-surface tiles, region, pill or global shortcut. |
| Phone | Button hidden (mobile browsers have no `getDisplayMedia`). Clips in history still render. |

## How a clip reaches the model

### Frames, video, and what other systems do

No system sends a model "video". Every one samples frames. Native video input means the provider samples them for you: evenly spaced, around 1 fps, small, with timestamps and audio tokens. What differs is who picks the frames, how sharp they are, and whether the model can look again. Checked 2026-12-15:

| System | How video gets in | What it costs or limits |
|---|---|---|
| ChatGPT live video and screen share | Undocumented; reportedly about a frame a second. Its realtime API takes discrete images only, and the app decides which to send and when. | Daily caps |
| Gemini Live | JPEG frames at 1 fps, 768×768 recommended, `media_resolution` low/medium/high | 128k context; about 2 min of audio plus video before compression; not meant for fast-changing video |
| Gemini video API (static) | Evenly spaced at 1 fps by default (0–24 fps, start/end offsets), MM:SS timestamps | 66 tokens a frame at low, 258 otherwise, audio 32 tokens/s: about 100–300 tokens/s. Gemini 3: 70 a frame, 280 to read dense text. |
| Gemini agentic video (September 2026) | A cheap pass, then the model calls a tool to rewatch parts at a higher fps or resolution, choosing frames, audio or transcript | Up to 88% fewer tokens on long videos. Clips under 5 min can cost more because of the navigation. The docs suggest scanning the transcript first, then frames for the matching stretch. |
| Qwen3-VL (open weights) | About 2 fps; consecutive frames paired into one token group, 2×2 spatial merge, a text timestamp per group | About half the tokens of the same frames as separate images. llama.cpp added video input through `mtmd` in build b9562 (June 2026). |
| Claude | No video input; frames as images | none |
| ChatGPT Work with Apps (macOS) | No pixels: app text through the accessibility API or an IDE extension (for example the last 200 lines of a terminal) | Cannot see images |

What this means for Fluid:

- **Live products are built for presence, not reading.** At 66–70 tokens a frame a screen of code is unreadable, and Gemini needs its 280-token setting for dense text. Developer screens are mostly text, so evenly spaced low-res video cannot be the main signal.
- **Picking frames ourselves and letting the model look again is where the field went.** Gemini's agentic mode (transcript first, cheap pass, tool to zoom) has the same shape as Fluid's keyframes plus `fluid_rewatch`.
- **Settled keyframes have a blind spot: motion.** A toast that shows for 300 ms, a janky animation, a hover flicker or a jumping scroll happen exactly while the screen has not settled. Hence the motion track.
- **Agentic-only would be worse here.** Fluid clips are short, which is Google's own caveat. Every tool round trip is another prefill on a local model, and small local models are unreliable at deciding to look again. The static send carries the load, and rewatch is the fallback.
- **Live mode stays out.** Talking while the agent watches needs a hosted realtime model, costs roughly 6–17k tokens a minute, and runs out after about 2 minutes of video at Gemini's limits.

### What a minute costs

Image cost grows with pixels. Minnow's estimator uses w×h/750 (`server/runner/token-estimate-core.js:169`), and local Qwen-VL lands in the same range (28 or 32 px patches). The table assumes a 60-second clip in which the screen moved for about 20 seconds, and about 150 spoken words:

| How it is sent | Approx. tokens |
|---|---|
| 1 fps frames at 1280×800, as images | ≈ 82k |
| 1 fps native video at Gemini low resolution, with audio | ≈ 6k, but screen text is unreadable at that size |
| 1 fps native video at a size that reads text (Gemini high) | ≈ 17–19k |
| Fluid **Detailed**: ≤ 8 keyframes at 1280×800, motion up to 4 fps, words, events | ≈ 12–16k |
| Fluid **Standard**: ≤ 4 keyframes at 1024×640 (≈ 3.5k), motion (≈ 1.5–2.5k), words and events (≈ 0.4k) | ≈ 5–7k |
| Fluid **Glance**: ≤ 3 keyframes at 768×480, at most one motion sheet, words | ≈ 2–2.5k |
| Words alone | ≈ 200–350 |

Speech as text is roughly ten times cheaper than speech as audio tokens, and a transcript can be quoted and reasoned over. Native audio is opt-in for when tone or sound matters (Phase 4).

### Capture-time sampling

Two consumers share one capture stream:

1. **The recording.** `MediaRecorder` writes WebM (VP9 or AV1 where hardware supports it, Opus audio) for your own playback. Screens are captured at up to 15 fps with `contentHint = 'detail'`, so text stays sharp. UI changes rather than moves, and the lower frame rate leaves the GPU to local models. Chunks upload every 2 s, so stopping is instant and long clips never sit in memory.
2. **The sampler**, in a Worker. A cloned track goes through `MediaStreamTrackProcessor` at about 10 frames a second, fast enough to see a flash shorter than a third of a second.
   - Each frame is reduced to a 96×60 luma thumbnail.
   - The sampler diffs it against the previous one: mean difference, plus a 12×8 block grid that gives a bounding box of what changed.
   - When activity rises and then **settles** (diff under ε for 250 ms), it encodes the settled full frame as WebP (q≈0.82, at the detail's maximum size) as a **candidate**. Settled frames avoid the blurred mid-scroll and mid-transition frames that naive sampling picks up.
   - Candidates are also taken right after clicks and at speech anchors, plus one every 10 s on a static screen.
   - Memory is bounded at 48 candidates (≈ 5 MB), dropping the lowest-scored.
   - **Motion spans.** Motion is any frame-to-frame change covering at least 2% of the frame. Smaller changes do not count: a caret blink, a spinner, the pointer itself. Spans within 1 s of each other merge, and each is padded by 0.5 s on both sides so the start of a toast is caught.
   - **Low-res track.** The sampler keeps a 448 px (long edge) WebP at 4 fps for the whole recording, plus one at every detected change, so a flash shorter than the interval is still kept. That is about 15 KB a frame and 3.5 MB a minute. The motion track and most rewatch requests are served from it without decoding the video.

### Choosing keyframes

This is a pure, deterministic module shared by renderer and server (`src/lib/fluid-storyboard.mjs`, the same pattern as `src/lib/permissions.mjs`). It takes candidates, transcript segments (with word times when available), events, motion spans, duration and a budget, and returns the **storyboard**: keyframes, the motion track and the text.

1. **Always** the first frame (context) and the last frame (end state).
2. **Clicks:** the settled frame after each click. A large change also keeps the frame just before it, as a before/after pair.
3. **Scene changes:** settled frames after large changes.
4. **Speech anchors:** the frame at a deictic word ("this", "here", "that", "these", "there", "look") + 200 ms, and the settled frame nearest the end of each spoken segment (what you were looking at when you finished the thought).
5. **Merge** moments within 700 ms or below a perceptual-distance threshold. The merged frame keeps all reasons, so "click, speech" scores higher than either.
6. **Fit the budget** greedily by score per token. Over budget, the module first swaps a frame for a **crop** of its changed region (padded, at native pixels, capped at 768 px), then lowers resolution, and only then drops the lowest scores. Sizes snap to the provider's efficient grid (multiples of 28 or 32 px for Qwen-VL, of 512 px tiles for OpenAI-style), because partial tiles are paid for and wasted.
7. **Order by time.**

### The motion track

From the motion spans and the low-res track:

1. **Frame rate follows length.** Short spans get up to 4 fps, because a flash lasts a fraction of a second. Long spans drop toward 1 fps, so the total fits the budget. If a span is still over budget at 1 fps (a long scroll), the module keeps the frames with the largest change from their neighbour.
2. **Keyframes and motion do not repeat each other.** A motion frame within 300 ms of a keyframe and visually the same is dropped.
3. **Shape per model:**
   - **Native video** for models with video input (the `videoInput` capability, Phase 3). Each span is a short low-res clip encoded at stop time with WebCodecs in the renderer (VP9 or H.264, whichever the target accepts), stored with the clip and sent as its own part with its time range. Qwen3-VL groups frames in pairs, so this costs about half of the same frames sent as images, and the model sees real temporal order.
   - **Contact sheets** for image-only models: one sheet per stretch, holding up to 12 frames as 256×160 tiles, 3 or 4 across, whichever leaves fewer empty cells. A tile costs about 55 tokens, so a full 4×3 sheet (1024×480) is about 655. Glance packs every stretch into a single sheet. Each tile has a small number in its corner, and the text part beside the sheet maps numbers to times. This also matters for the Claude CLI's 12-image cap: one sheet is one image.
   - **Nothing** for text-only models. The header says how long the screen was moving.

Detail levels are budgets, not separate code paths:

| Detail | Longest recording | Keyframes (first 2 min → ceiling) | Motion track |
|---|---|---|---|
| Glance | 5 min | 3 → 6 at 768 px | at most one sheet (12 frames), ≤ 2 fps |
| Standard | 10 min | 4 → 12 at 1024 px, plus 2 → 4 crops | 24 → 96 frames, ≤ 4 fps |
| Detailed | 15 min | 8 → 24 at 1280 px, plus 4 → 8 crops and settled in-between frames for long gaps | 60 → 240 frames, ≤ 4 fps |

Budgets grow per minute past the first two (`fluidBudget`), so a long recording is not described with a short one's handful of frames. Event lines grow the same way, from 40. Motion sheets are capped too: many short movements share sheets instead of one sheet each.

### Words with timestamps

The STT stack has no timestamps today: `/api/stt/transcribe` returns `{text}` (`server/stt/middleware.js:218`), and stream `segment` events carry text only (`server/stt/stt-protocol.js:60`). Fluid needs:

- **Live:** stream segments stamped with recording-relative time on arrival in the client. This is good to about ±0.5 s and is enough for the ticker and for a first selection.
- **Final:** after stop, a batch pass that asks for segment timestamps, and word timestamps where the backend can:
  - faster-whisper has `start`/`end` per segment and `word_timestamps=True` (`server/voice/python/worker.py:478`);
  - the built-in whisper-tiny worker can pass `return_timestamps`;
  - provider STT can use `verbose_json` where offered.
- **Fallback** when a backend returns plain text: align it to the speech bursts the client already detects (the `silence-detector` level stream), splitting text across bursts in proportion to their length.

The card shows the streamed transcript straight away and swaps in the refined one when the batch pass lands. Stopping never waits on transcription.

### What the model receives

One user message with parts in time order: a header, then keyframes, motion and text as they happened. Example (Standard, Minnow preview, an image-only model):

```
[text]  Screen recording c_7f2a, the user showing you something. Preview · localhost:5173/settings,
        0:42, 1280×800. 4 keyframes and 1 motion sheet; the screen moved for 1.6 s in total.
        Times are m:ss from the start. Call fluid_rewatch to see any stretch closer.
[image] keyframe 0:00.0 (start)
[text]  0:00.0–0:04.3 said: "So on the settings page, when I click save here,"
        0:04.1 click button "Save changes" (marked [1])
        0:04.4 console TypeError: Cannot read properties of undefined (reading 'id') settings.ts:42
        0:04.5 network POST /api/profile → 500
[image] keyframe 0:04.2 (click + speech; pointer and [1] drawn on)
[text]  Motion 0:03.6–0:05.2, tiles 1–6 at 0:03.6, 0:03.9, 0:04.2, 0:04.4, 0:04.7, 0:05.0
[image] motion sheet (6 tiles)
[text]  0:04.3–0:07.9 said: "it flashes and then nothing. No toast, and the console throws an error."
…
[text]  0:11.6 end. Typed with the recording: "Also check the toggle."
```

On a model with video input, the motion sheet becomes a short video part with the same time range. On a text-only model, the projection drops all images and video and says so in the header.

### Per-provider projection

Projection is a pure function, `projectFluidClip(storyboard, { vision, apiKind, imageBudget })`, called from `projectUserContent` (`server/runner/user-content.js:20`) when a user row carries clips. Today that function emits one text part followed by all images. Clip rows need interleaving, which the converters already preserve, since they map parts in order.

| Path | Keyframes and text | Motion track |
|---|---|---|
| openai-v1, lm-studio-v0, llama.cpp local | Interleaved `text` / `image_url` parts | Contact sheets. Native video once the model reports `videoInput` (llama.cpp with `mtmd` video, Phase 3). |
| anthropic-v1 (`openai-to-core-messages.js`) | Same parts, mapped in order to AI SDK image blocks | Contact sheets |
| openai-responses (`chat-to-responses.js`) | `input_text` / `input_image` in order | Contact sheets |
| Claude Code CLI (`agent-cli/prompt.js`) | Images are appended after the transcript with `[Attached image N]` markers, so each label carries its N. Max 12 images per request, shared with history, so newer clips get images first. | Contact sheets, one image each, which is what keeps a clip inside the 12-image cap |
| Codex app-server (`codex-app-server/conversation.js`) | `inputImage` in order. `fitNativeSeed` (12 images, 8 MiB) already drops older images first. | Contact sheets |
| Cursor ACP, any model with vision false | Text only: header, transcript, events, and "images not sent" | None; the header gives the motion time ranges |

Hosted providers that take video use their own part types (`video_url`, `file`, or Gemini's native video part), so native-video projection gets one small adapter per `apiKind` when it lands.

Capability evidence stays exactly as today: `canSendModelImages` decides (`server/chats/model-selection.js:187`). If a provider rejects the images mid-turn, the existing strip-and-retry path (`server/runner/image-rejection.js`) applies to clip frames like any image.

### Later turns, prompt caching and compaction

Two facts shape this:

- Persisted user images are projected on **every** turn with no cap (`run-turn.js:571`).
- Changing an old message breaks the provider prompt cache, and the KV-cache reuse in llama.cpp, from that point on.

The rules:

- **Frozen at send.** On send the server writes the chosen keyframes, the motion track, the edited transcript and the events to an immutable `storyboard-<hash>.json`, and the message stores `{clipId, storyboard: hash}`. Projection depends only on that file and the model's `vision` and `videoInput`, so the prompt prefix is byte-stable turn after turn.
- **Demoted only by compaction.** Compaction already rewrites history once. When it folds a clip's row, the summary keeps the transcript, the events and the line "recording c_7f2a: rewatch with fluid_rewatch". Compaction reads text parts (`compaction/extract.js`), and the transcript is text, so it survives.
- No "keep frames for the last N clips" rule. That would break the cache every time a new clip arrived. See Open questions.

### On-demand detail: `fluid_rewatch`

The default send is cheap because the agent can ask for more. This is the pattern Gemini's agentic video uses, kept as the fallback rather than the main path. There is a deferred tool family, "fluid (recordings the user showed you)", in `TOOL_FAMILIES` (`server/runner/lazy-tools.js`). `CORE_TOOL_NAMES` is untouched, so the cache prefix is unchanged.

- `fluid_rewatch({ clip, from, to?, region?: {x, y, w, h} in 0–1, around_click?, detail?: "normal" | "high", fps?, size?: "low" | "full" })` returns a single moment (`to` omitted) or a stretch:
  - one moment: the sharp frame fitted to 1280 px (1920 px with `detail: "high"`), with clicks from the 1.5 s before it ringed; with `region` or `around_click`, a crop of the sharp frame enlarged to at least 640 px (never past 4×), so small text is readable;
  - a stretch: up to 12 frames as one numbered contact sheet; with `region`, each frame cropped to it, from the sharp frames when the stretch has two or more.

  The pixel work happens on the server with `sharp` (libvips), loaded lazily: candidates are stored at up to 2560 px, so a zoom shows real pixels, not an enlarged thumbnail. Derived images are stored as content-addressed assets of the clip, so the chat can show them and they go with the clip. Results go through the same tool-result image path as `browser_screenshot`; `pruneSupersededToolImages` keeps the last two tool image rows live, so this stays bounded. Without the library, rewatch returns stored frames as they are and says so.
- `fluid_events({ clip, from?, to? })` returns the full event log when the inline one was truncated.
- Both are read-only. They classify as reads in `classifyToolCall`, so they run under every permission level, including the `/ask` and `/plan` clamps. They only see clips attached to the current chat.

## The context track (instead of encoding data into the video)

The question in the brief was whether the agent should see extra information about the computer, the app or the mouse encoded into the video. **Don't encode data into pixels.** Vision encoders downscale and patch images, so small glyphs, QR codes or colour-coded bits get lost or hallucinated. They also cost image tokens to carry something a few text tokens say exactly. Models read text far better than they decode pixels.

Instead, Fluid records a **timestamped event track** beside the video and renders it two ways:

1. **As text lines** placed by time between the frames (see the example above). This is cheap, exact and quotable.
2. **As light marks drawn on the chosen frames only**, where position matters:
   - a pointer ring;
   - a filled dot for a click;
   - a faint trail from the previous frame's pointer position, so one frame shows "moved from here to here and clicked";
   - for Minnow surfaces, numbered marks on clicked elements ([1], [2]) that the text refers to (set-of-mark prompting).

   Your playback video is never marked.

What is recorded depends on the source:

| Source | Events |
|---|---|
| Preview / browser tabs | Clicks with the element under them (role, accessible name, text, selector, via the existing `preview-cdp-element-at-point.ts`); navigations; console errors and warnings; uncaught exceptions; responses ≥ 400. These are CDP events, deduplicated (`×N`) and capped at 40 lines. Query-string values are stripped by default, since URLs carry tokens. |
| Editor / terminal (Minnow panels) | File and visible line range, selection changes; terminal lines that look like errors |
| Screen or region | Pointer position (main process polls `screen.getCursorScreenPoint()` at 30 Hz, mapped through the display bounds) |
| Another app's window | Nothing in v1. Electron gives no window bounds for a capture source, and clicks in other apps need a native input hook (see Open questions). |

Is it needed? For Minnow's own surfaces, yes, and it is the most valuable part for a dev tool. "Record the bug in the preview" arrives with the failing request and the stack line. For other apps, the pointer marks cover most of it. It ships in Phase 3, after the core is proven.

## Architecture

### What exists today

- **No screen capture anywhere.** There is no `desktopCapturer`, no `getDisplayMedia` handler, no video `MediaRecorder`, no always-on-top or overlay windows, and no `globalShortcut` (the shell keeps shortcuts window-local on purpose, `electron/main.ts:976-985`).
- **Mic and STT are in place:** `composer-voice.ts` (MediaRecorder, silence detector, streaming client); built-in whisper-tiny, local faster-whisper and provider backends.
- **Preview tabs are `WebContentsView`s**, addressable by `(tabId, instanceId)` (`electron/preview-host.ts:731`), in partition `persist:minnow-preview`.
  - Guests deny media permissions (`:170`).
  - A 1 Hz JPEG frame cache and the occlusion system hide guests under overlays (`src/ui/preview-occlusion.ts`, `preview-popover-snapshot.ts`).
- **IPC is gated** by `trustedIpc` (`electron/trusted-ipc.ts:31`). The bridge is `window.minnow`.
- **Images are inline base64 in `sessions.db`** (`UserMessage.images`), capped at 20 images and 6 MB per message (`server/chats/contracts.js:325`). The only on-disk attachment store is for Issues (`server/issues/attachments-routes.js`).
- **`vision` is the only modality flag** (`server/providers/capabilities-schema.js:64`). No path supports audio, video or `file` parts. The CLI converters throw on anything but text and `image_url`.
- The shell renderer uses `session.defaultSession` with **no** permission handler.

### Electron: the capture broker (`electron/fluid-capture.ts`)

- **Sources.** `minnow:fluid:sources` (trusted IPC) returns:
  - preview and agent-browser tabs from the preview registry, with `capturePage` thumbnails;
  - Minnow panels (editor, terminal) as crops of the shell window itself;
  - `desktopCapturer.getSources({ types: ['window','screen'], thumbnailSize: 320×200, fetchWindowIcons: true })`, minus Minnow's own pill and overlay windows, with screens named through `screen.getAllDisplays()`.
- **Arming.** `minnow:fluid:arm(sourceRef)` records a one-shot grant for the requesting `webContents`, which expires in 5 s.
- **Display-media handler.** `session.defaultSession.setDisplayMediaRequestHandler` grants only when the request comes from a shell window's main frame **and** a fresh grant exists. Everything else is denied. The grant returns:
  - `{ video: desktopCapturerSource }` for windows and screens;
  - `{ video: guest.webContents.mainFrame }` for preview tabs (capturing the page itself, not screen pixels, so overlays, the composer and devtools never appear);
  - `audio: 'loopback'` only when system sound is on.
- **Keeping guests painting.** While a guest is being recorded, `webContents.incrementCapturerCount(size, stayHidden, stayAwake)` keeps it rendering at full size even when the occlusion system hides it for a menu. Phase 0 confirms this.
- **Region.** One transparent, content-protected overlay `BrowserWindow` per display returns `{ displayId, rect }`. During recording it becomes a click-through outline (`setIgnoreMouseEvents(true)`). The renderer crops the screen stream: `MediaStreamTrackProcessor` → `new VideoFrame(frame, { visibleRect })` → `MediaStreamTrackGenerator` → recorder and sampler.
- **Pill.** A small frameless, always-on-top, content-protected `BrowserWindow` with `skipTaskbar` and `focusable: false`. It loads a route of the SPA and talks to the recording renderer through main.
- **Shortcuts.** In-window by default through the input-bindings system. A global **stop** is registered only while recording. A global **start** is opt-in.
- **macOS.**
  - `systemPreferences.getMediaAccessStatus('screen')` drives the permission row.
  - The build config sets no `NSMicrophoneUsageDescription` of its own (`build/entitlements.mac.plist` grants audio input, and there is no `extendInfo`). Phase 0 checks what the packaged Info.plist carries, and Phase 1 sets a Minnow usage string.

### Renderer (`src/fluid/`, lazy-loaded)

The button is the only eager code. Popover, strip, card, recorder and worker load on the first press, which keeps `budgets.json` entry ceilings untouched.

| Module | Job |
|---|---|
| `fluid-controller.ts` | Per-chat state machine: `unset → ready → recording ⇄ paused → staged → sent`, plus `processing` |
| `fluid-popover.ts` | Sources, mic, options, detail. Marks itself with `markPreviewOccluder(root, 'menu')`. |
| `fluid-recorder.ts` | `getDisplayMedia` and `getUserMedia`, region crop, `MediaRecorder`, chunked upload |
| `fluid-sampler.worker.ts` | Thumbnails, diffs, settle detection, motion spans, WebP candidates, the low-res track |
| `fluid-motion.ts` | At stop: motion frames into contact sheets (OffscreenCanvas) and, for video-input models, short per-span clips (WebCodecs `VideoEncoder` plus a small WebM muxer) |
| `fluid-transcribe.ts` | Streaming segments with client timestamps; final timestamped pass |
| `fluid-strip.ts`, `fluid-card.ts` | Live strip and clip card. The waveform reuses `wave-rim` conventions (30 Hz cap, render-idle gate) and stops on pause or stop. |
| `fluid-history.ts` | Bubble player, filmstrip, timestamp chips in assistant markdown |

The chat's choice (`{ source, mic, detail, cursor, systemSound }`) is stored as a small chat-scoped setting through the existing chat settings route, never a whole-state write. Source refs are resolved again on each press:

- desktop capture ids are not stable across restarts, so they are matched by id, then by app name and title;
- Minnow surfaces are stored as `{ kind: 'minnow', surface: 'preview', instance, tabId }`.

### Shared pure modules (`src/lib/`)

- `fluid-storyboard.mjs`: candidate scoring, merging and budget fitting.
- `fluid-render.mjs`: storyboard → content parts per `apiKind`, `vision` and `videoInput`.
- `fluid-tokens.mjs`: per-frame estimates that agree with `estimateImageUrlTokens`.

The client estimate feeds the "Attachments (pending)" row in `src/chat/context-usage.ts`.

### Server (`server/fluid/`)

- **Store** under `~/.minnow/fluid/`:
  - `clips/<clipId>/`: `manifest.json` (chatId, source, duration, detail, motion spans), `frames/<tMs>.webp` (full-size candidates), `lowres/<tMs>.webp` (the 4 fps track), `motion/<sheet or span>.{webp,webm}`, `transcript.json`, `events.json`, `poster.webp`, `storyboard-<hash>.json`;
  - `raw/<clipId>.webm`: the playback video.
- **Routes:**
  - `POST /api/fluid/clips` creates a clip;
  - `PUT /api/fluid/clips/:id/video` appends chunks;
  - `POST …/frames` adds candidates;
  - `PATCH` sets the transcript edit, removed frames and detail;
  - `GET` the manifest, frames, poster and video (with `Range`, for seeking);
  - `DELETE` a clip.
- **Message contract.** `send` and `steer` accept `fluid: [{ clipId }]` (at most 3). `contracts.js` checks the id, that the clip exists, and that its `chatId` matches. The server freezes the storyboard. The user row stores `fluid: [{ clipId, storyboard }]` plus a `[recording: Preview 0:42]` text placeholder, the same idea as `[image: name]`, so text-only paths and `user-message-parts.ts` keep working. The 6 MB inline-image cap does not apply, because frames never travel inline from the client.
- **Projection** in preparation: frames load as data URLs through a small LRU keyed by clip and frame, so re-projecting each turn costs no disk reads.
- **Tools:** `fluid_rewatch` and `fluid_events` in the server catalog. Most requests are served from stored frames. Sharper or faster ones decode the WebM with the ffmpeg the voice runtime provisions, when it is there.
- **Capabilities:** `videoInput` (and, in Phase 4, `audioInput`) in `capabilities-schema.js`, read from llama.cpp `/props` modalities, models.dev `modalities.input` and OpenAI-style `input_modalities`, beside the existing `vision`.
- **STT:** a `timestamps: 'segment' | 'word'` option on `/api/stt/transcribe`, and a `t0`/`t1` on stream segments where the backend has them.
- **Retention:**
  - raw video is pruned after 30 days or when `raw/` passes 2 GB, oldest first;
  - frames and storyboards live as long as their chat, and deleting a chat deletes its clips;
  - clips never sent are collected after 24 h.
- **Backup:** add `{ path: 'fluid', omit: ['raw'] }` to the `chats` category in `server/backup/catalog.js`. `test/backup/catalog.test.mjs` requires every top-level entry to be classified. History survives a restore; the large playback videos stay out.

### Privacy and permissions

- Fluid is a user action, not an agent tool. There is no permission prompt for recording, and the agent cannot start one.
- Indicators are always visible. Minnow's own overlay windows are content-protected.
- Pause covers sensitive moments. Frames can be removed and the transcript edited before sending.
- The card says where the clip goes. Clips stay under `~/.minnow` like every other chat byte.
- System sound is off by default.
- The display-media handler grants only armed requests from shell frames, so plugin panels and preview pages can never use it to capture the screen.

### Performance

- Encoder at ≤ 15 fps for screens, hardware codecs, `contentHint = 'detail'`.
- Sampler at 10 fps on 96×60 luma in a worker. Candidates capped at 48. The low-res track is about 3.5 MB a minute.
- Contact sheets and motion clips are built once at stop, from frames already in memory, in well under a second for a 2-minute clip.
- Continuous animation only while recording, at most 30 Hz, stopped on pause. The popover's meter runs only while it is open.
- Stop → card in under 300 ms, since selection is pure and the transcript is already streamed. The refined transcript lands later.

## Phases

### Phase 0: spikes (answers, not product code)

1. Display-media handler plus custom picker in the shell, for a window and a screen, on Windows 11 and macOS.
2. Preview-tab capture through `WebFrameMain`, with `incrementCapturerCount`. Does it keep painting while occlusion hides the guest?
3. Region crop through `MediaStreamTrackProcessor` / `VideoFrame.visibleRect` / `MediaStreamTrackGenerator` into `MediaRecorder`.
4. `setContentProtection` on Windows 11 and on macOS 15, where ScreenCaptureKit may ignore it. If it fails there, the pill moves off the captured display.
5. Timestamps from each STT backend: built-in, faster-whisper (segments and words), streaming, provider.
6. Real per-frame cost on the providers in use (Qwen3-VL on llama.cpp, Claude, one OpenAI-compatible host) against the estimator, and confirmation that each converter accepts and keeps the order of interleaved parts.
7. Contact sheets versus separate small images: does a model tell what changed between tiles as well as between separate frames? Compare on a few recorded flashes, scrolls and animations, at 256×160 tiles and at 320×200.
8. Native video in the llama.cpp Minnow bundles: which build and flags, what frame rate `mtmd` samples a short clip at, and the token count for a 2-second 448 px clip with Qwen3-VL.
9. How `<img>` and `<video>` authenticate against `/api/*`, since they cannot send `X-Minnow-Token`. This decides between a cookie, a short-lived signed URL, or blob URLs (not acceptable for video seeking).

### Phase 1: show and tell, inside Minnow

Fluid button, popover and per-chat memory. Sources: preview tabs, Minnow panels, windows and screens; mic. Live strip with motion bands; stop → clip card; keyframe selection (edges, clicks in Minnow surfaces, settled scene changes, speech anchors, merging, budget, crops); the motion track as contact sheets (works on every image model); timestamped transcript (streamed, then refined); chunked upload, clip store, routes, retention and backup entry; message contract; interleaved projection for every `apiKind`, plus the text-only path; history bubble and player; estimate in the context ring. It stays behind a setting until done.

**Done when:**

- recording the preview while talking, then sending, gets a reply that cites timestamps and what was on screen;
- a flash of under half a second (a toast that appears and goes) reaches the model through the motion track, and the reply mentions it;
- a text-only model gets a useful text-only version;
- the Phase 1 tests pass;
- the bundle budgets are unchanged.

### Phase 2: away from Minnow

- Region overlay and the floating pill.
- Stop from anywhere while recording, and the opt-in global start.
- Pointer marks for screen, region and Minnow sources.
- Pause.
- System sound (Windows loopback first).

### Phase 3: context track, rewatch and native motion video

- CDP events for preview and browser tabs: clicks with elements, console, network, navigation.
- Editor and terminal events, and set-of-mark labels.
- The `fluid_rewatch` and `fluid_events` tools.
- The `videoInput` capability flag. The motion track goes as native video to models that have it: llama.cpp with `mtmd` video (build b9562 or later) first, then hosted adapters (`video_url`, `file`, Gemini's video part).
- Timestamp chips that seek the player.
- Editing frames and transcript on the card.

### Phase 4: native audio and invitations

- The `audioInput` capability flag and opt-in native audio (`input_audio`) for when tone or sound matters.
- An opt-in "send the whole clip as video" for video-capable models, for recordings where everything moves (a game, an animation pass).
- A "Show me" question kind: the agent asks, and the user presses to record with the chat's source.

## Testing

| Area | Tests |
|---|---|
| Selection (`fluid-storyboard.mjs`) | Synthetic candidates, transcripts and events → expected frames per budget; merging; settle preference; crop fallback; determinism |
| Motion | Span detection on synthetic frame diffs: a 300 ms flash is kept, a caret blink, a spinner and pointer-only movement are not; adaptive fps fits each budget; keyframe and motion de-duplication; contact-sheet layout and tile-to-time mapping are deterministic |
| Projection (`fluid-render.mjs`) | Golden parts per `apiKind` × `vision` × `videoInput`; CLI marker numbering; image-cap fitting with sheets; frozen storyboard gives byte-identical output across turns |
| Contracts | `fluid` on send/steer: id format, existence, chat ownership, max 3, placeholder text |
| Store and routes | Chunked upload, Range reads, path safety, size caps, retention, delete-with-chat |
| Backup | `catalog.test.mjs` with the new `fluid` root; restore keeps clips and leaves out raw video |
| STT | Timestamp options per backend; burst-alignment fallback |
| UI (happy-dom) | First press opens the popover, later presses record; Esc stages and never discards; source-missing path; text-only warning; reduced motion turns off the morph and waveform |
| Shell | Phase 0 spikes become a smoke script: arm → capture → deny when unarmed |
| Lazy tools | `fluid_*` stay deferred; `CORE_TOOL_NAMES` unchanged; read classification under `/ask` |

## Decisions this design makes

1. The model sees **two tracks plus text**: sharp keyframes where the screen settled, a cheap motion track only where it moved, and timestamped words and events. It does not get evenly spaced video unless the user opts into it on a model that supports it.
2. **The motion track adapts to the model:** native video where the model takes video, contact sheets where it only takes images, nothing where it takes neither.
3. **Static first, rewatch second.** The send carries the load. `fluid_rewatch` is there for the moment the model wants a closer look, the pattern Gemini's agentic video uses, but not the main path for short clips and local models.
4. **Words travel as text** from local STT. Audio tokens are opt-in.
5. **Clips live on disk; messages carry references**, and the projection is frozen at send, so prompt caches stay valid.
6. **No data encoded into pixels.** A timestamped event track plus pointer and set-of-mark drawing on the chosen frames does that job.
7. **Minnow surfaces are captured as pages**, not screen pixels, and come first in the picker.
8. **The agent can't start a recording.** It can ask (Phase 4) and can look closer at what it was given (`fluid_rewatch`).
9. **No live mode.** Watching while you talk needs a hosted realtime model and costs several times more per minute. It is out of v1, not ruled out forever.

## Open questions

1. **Shortcut.** `Ctrl+Shift+Space` collides with IME switching and with editor parameter hints. Pick another default? Should a global *start* be on by default, given that the shell has had no global shortcuts so far?
2. **What stops do.** The sketch: the Fluid button stops into the card for review, and Send stops and sends. Should there be a "send when I stop" preference for talk-and-go?
3. **Retention.** Are 30 days and 2 GB for raw video right? Should raw video ever be included in backups?
4. **Clicks in other apps** need a global input hook (`uiohook-napi`, a native dependency in the packaged app). Worth it, or are pointer marks enough?
5. **Length.** Settled: 5 minutes for Glance, 10 for Standard and 15 for Detailed, with budgets that grow past the first two minutes.
6. **Older clips.** Freeze-and-compaction-only (recommended), or demote frames after N turns and accept one cache break per new clip?
7. **Name in the UI.** "Fluid" in the popover header and the tooltip, or plain "Record"?
8. **Motion thresholds.** Are 2% changed area, 1 s merging and 0.5 s padding right for real dev screens (hover states, syntax-highlight reflows, a terminal scrolling)? Phase 0 spike 7 should settle the numbers.

## Not in v1

- Live, continuous streaming to a realtime model.
- Camera input.
- OCR of frames: models read text in frames well enough, and OCR doubles the tokens.
- Editing the playback video.
- Clips in Automations or headless `minnow run` (clips in history still project there).
