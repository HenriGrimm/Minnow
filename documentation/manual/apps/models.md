# Manage models, routing, and usage

Open **Models** from the command palette. To connect a provider for the first time, follow [Connect a model](../get-started/connect-a-model.md).

## Download, load, and unload a local model

1. In **Discover**, pick a recommendation or search Hugging Face, then choose **View model**. Discover selects one GGUF download based on your hardware and context size. Choose **Show all quants** to compare variants. A checkmark means the variant fits the estimated memory budget. On Apple Silicon, you can also search for MLX snapshots.
2. Review the size, memory estimate and any extra downloads. Choose **Download** and watch the download shelf. Already have the weights? Add their folder in **Storage** instead. Minnow reads them in place.
3. In **My models**, choose **Load**. Leave the engine on **Automatic (Recommended)**. If a required component is missing, Minnow asks before downloading it. No local provider setup is needed.
4. Open **Local server** to see whether the runtime is starting or ready and to inspect logs. Select the ready model in the composer. Use **Eject** to free its memory.

### How Automatic chooses an engine

On an M3 or newer Mac with macOS 26.4 or later, Minnow prefers Splash when the model passes its checks. Splash runs both GGUF and compatible MLX checkpoints directly. Its assistant is a separate download shared by models that need it. It drafts tokens for the main model to check. You don't need to choose a draft model or install MLX to use Splash.

For other GGUF files, Minnow uses llama.cpp. On Apple silicon, an MLX checkpoint that Splash can't run can use the optional MLX runtime. On Windows, use GGUF with llama.cpp. Minnow doesn't convert weights or switch to a different quantization.

Choose a default in **Models → Engine**, or open one model's **Load settings** to override it. A custom llama.cpp build or llama.cpp-specific tuning keeps that model on llama.cpp under Automatic. If a manual choice can't load a checkpoint, check the reason and select **Automatic** or the suggested engine. Eject and reload to apply changes.

With Splash, **Balanced**, **Quality** and **Performance** change how the model runs, not its weights. **Custom** lets you adjust cache precision and draft checking. Longer contexts and more simultaneous requests can require more memory. Under **Advanced**, prompt reuse stays within a chat by default. Sharing allows identical prefixes to be reused across chats. Disk caching writes prompt data to local storage. Idle unload releases the weights; the next message reloads them.

### Local server

**Local server** shows one loaded model at a time. When more than one is loaded, a strip of tabs across the top switches between them, and each tab shows its model's current speed or state.

- The live reading says whether the model is **Reading prompt** or **Generating** and gives the speed of that phase. Prompt speed runs far higher than generation speed, so the trace below plots generation speed only. While a chat in Minnow is reading its prompt, the reading also shows how far through the prompt it is.
- **Slots** lists each llama.cpp slot: what it is doing, its speed, and how much of its context it holds. Idle slots keep their last conversation cached, so a slot can be idle and still nearly full. A slot near its context limit turns amber. A queued count means every slot is busy and requests are waiting.
- **Last request** gives the prompt and generation speeds, token counts, and **Cache hit rate** for the most recently finished request.
- With Splash, **First token** includes time waiting for generation to start. **Draft acceptance** is the share of proposed tokens the main model accepted. Rejected tokens don't count as output. **Memory and health** shows the engine footprint, memory pressure, thermal state and any expert streaming.
- **Since load** shows averages and totals for this model. **Cache hit rate** is the percentage of prompt tokens reused from cache. Longer prompts carry more weight. Minnow uses the runtime's cumulative counts, including requests that finish between updates. The rate shows a request count when available, or **all prompts** when only token totals are available. On runtimes without cumulative cache counts, **sampled** means the rate covers only the requests Minnow observed with both token counts. Reloading the model starts a new average.
- **Connection** has the base URL and model id for other tools on this computer, the supported endpoints, and a ready-to-paste cURL request. **Launch settings** lists what the runtime started with; the sliders button opens the full settings.

If a llama.cpp model shows **Reload this model to see queue depth and average speeds since load**, its runtime was started without metrics. Eject it and load it again.

The sidebar card under the chat list shows the same reading for the running model: its phase and speed, one bar per slot filled by how much context it holds, and the fullest slot's context. Select it to open **Local server**.

If loading fails, keep the model selected in **Local server** while you read the log. Missing GGUF shards, an incompatible runtime, and memory exhaustion call for different fixes. For memory pressure, lower the context or load a smaller model. For a split GGUF, keep every shard together.

**Runtime log** shows up to 1,000 recent lines. **Copy recent log** copies the displayed output. **Clear view** leaves the recorded file intact. For llama.cpp, add `--verbose` under **Load settings → Advanced → Extra arguments** if you need token traces. Remove it after troubleshooting because it can produce large logs.

### Load settings

**Load settings** opens on **Basic**. The graphics memory bar shows what the model, its working memory, the image encoder and the conversation will take on your GPU, measured against the memory that is free right now. Minnow leaves a safety buffer so the desktop keeps running.

- **Context length** starts on **Auto**, which aims for 128,000 tokens, or 256,000 on a GPU with 32 GB or more. Drag it to set your own length, up to what the model was trained for (as much as 1 million tokens). The **fits** marker shows the most that stays on the GPU; past it, part of the model moves to system RAM and replies slow down. Select **Back to Auto** to undo.
- **Fast images** keeps the image encoder on the GPU when the model has vision.
- **Memory detail** sets how precisely the conversation is stored. **Compact** fits the most context, **Exact** the least, and **Auto** chooses for you.

On Apple Silicon, Auto limits Qwen4-35B to 262,144 tokens per shared pool or fixed slot and uses a micro-batch of 512. On Macs with at least 128 GB of memory, the default setup uses four slots sharing one pool. You can still set a longer context. With **Unified KV** on, a single chat can use the whole pool. With it off, each slot has a fixed share. The memory bar includes an estimate of the extra working memory for long conversations and speculative decoding.

Every change is saved as you make it and applies the next time the model loads. Anything you leave alone stays on Auto and adjusts to your hardware. **Use defaults** puts every setting back on Auto.

**Advanced** lists every llama.cpp option by section, with a search box. Each row is marked **AUTO** or **SET**. Type or pick a value to set it; an empty field shows Auto's value. To return a row to Auto, clear it, pick its **auto** entry, or select **Reset**. Beside the list, Minnow shows the exact `llama-server` command it will run, which flags you set, and why Auto chose its values.

Some models carry a large n-gram table that always runs on the CPU. **Advanced → GPU & placement → N-gram table** chooses where it lives. **disk** reads the parts each reply needs from the model file, so the model loads faster and holds no RAM; Auto picks it for tables over 4 GB. **RAM** reads the whole table at load, so no reply waits on the disk. The memory key on **Basic** shows which one is in use.

Discover includes a matching vision projector (`mmproj`) in the download size when it finds one in the same Hugging Face repository. Minnow saves it beside the GGUF weights, including split models. For an older download, select the installed variant in Discover and choose **Download vision projector** if the projector is missing. Minnow reuses the installed weights. For an imported model, place the matching projector beside the weights. Enable vision in the load settings and reload the model.

### Recommended settings for a model family

For model families with published sampling recommendations, such as Qwen, DeepSeek R1 and Gemma 4, select the model in **My models**, pick one under **Recommended preset** and select **Apply preset**. Adjust any field afterwards; **Model guidance** links to the published source. **Sampling and thinking** holds the defaults for every model, and a model's own settings override them.

A model served by another app, such as LM Studio or Ollama, uses that server's files and settings. Select it from its provider after starting the server.

## Update a model engine

Open **Settings → Updates** on the computer running Minnow and choose **Check for updates**. Under **Model engines**, select **Update** beside the installed engine, or **Update all** when several engines or CLIs have an update. Eject models using that engine first. If MLX is still running, stop it in **Models → Engine**. Reload the model after the update.

In **Models → Engine**, use **Repair** to reinstall a damaged Splash runtime, **Go back** to switch to a retained version, or **Uninstall** to remove the runtime without deleting models. **Licenses and notices** contains the installed release's license and third-party notices.

When using the optional MLX runtime, Qwen4 snapshots use MLX-VLM. Minnow installs it on first load and lists it separately in **Model engines**. Switching between MLX-VLM and MLX restarts the local server on the same port.

On Apple Silicon with macOS 14 or later, MLX supports text chat with Muse Glimmer. Choose Low, Medium, High or Extra high in the chat model menu. Glimmer 1.5 defaults to Extra high and always uses reasoning.

## Providers and subscriptions

Use **Providers** to manage API endpoints, keys, and model discovery. Use the switch on a provider row to control whether its models are available. Choose **Edit** to open the connection editor and read the full result of a connection test. Changes save automatically. Use **Subscriptions** to manage sign-in and installation for supported agent CLIs. Verify the model appears on the expected provider before selecting it. Pick it in the composer or press **Ctrl+M** / **Cmd+M**. Your selection becomes the starting choice for new ordinary chats. Existing chats keep their saved model.

Subscriptions also handle helper tasks such as chat titles and summaries, using the same account. These count toward your plan. To keep a subscription for chats only, turn off **Chat titles and summaries** under its **Enable** switch. To keep using the subscription but spend less of your plan, choose a smaller model for helper tasks in **Routing**.

Each subscription answers up to **Requests at once** messages at the same time, set in its settings (1 to 16). Chats and agents share these slots. When every slot is busy, the next message waits its turn, and the chat shows **Waiting for a free Claude slot…** (or Codex, Cursor or Antigravity), with how many slots are in use and how many messages are ahead of it.

If a subscription turns down a message because its sign-in expired or was revoked, the message fails at once with a **Sign in** button, and the subscription shows **Signed out** until you sign in again. If you signed in outside Minnow, select **Check sign-in**.

If Minnow detects that you’re signed out of a previously verified, enabled subscription, it shows a toast once per session. Select **Open Subscriptions** in the toast to sign back in.

For models with reasoning levels, the model menu lists them under **Reasoning**. Choosing a level changes only the current chat. To make a level your favorite for that model, select the star next to it. New chats, model switches, issue launches and **Default** then start on your favorite. Select the star again to clear it; the model's own default applies when no favorite is set.

## Ask an agent to set up models

Ask in a chat, for example “Add my server at http://localhost:8000 and use its model for new chats” or “Find a coding model that fits this computer, download it and start it.” The agent can add, edit, turn off and remove providers, find and download models, change load and sampling settings, start and stop local models, and choose the model new chats start with.

- Adding, changing or removing a provider and downloading a model wait for your approval at **Manual** and **Auto**. **Full access** lets them through.
- Agents never handle API keys. Enter the key yourself under **Models → Providers → Edit**, and don’t paste it into a chat. If an agent moves a provider to a different server, Minnow removes the saved key so it can’t be sent there.
- Chats started before this feature was added keep their old set of tools. Start a new chat to use it.

## Routing

Open **Routing** to assign a different model to helper tasks or sub-agents. Helper tasks include titles, prompt or issue expansion, and commit messages. Without a fixed helper model, the originating model supplies that role. Sub-agents inherit the parent model unless the delegation, agent type, or routing sets an override.

Two settings sit under **Routing → Helper tasks**. **Automatic chat titles** names new chats from their first message; turn it off to skip that request. **Suggested follow-ups** defaults to **Chat model**. Choose **Helper model only** to send the latest exchange to the configured helper model for suggestions. Minnow skips suggestions if that model is unset. Choose **Off** to skip the request entirely. On a server that keeps just one conversation cached, turning off suggestions and automatic titles can speed up the next reply.

Use **Sampling and thinking** when you need to adjust inference settings. Change one setting and repeat the same test prompt so you can tell which adjustment helped.

## Model pools

Use **Model pools** to create a named group of eligible models and set each member's concurrency slots. Select the pool in the composer like a model. For a workspace default, use **Default for new chats**. Check the actual model on the run when diagnosing capacity waits or failover.

## Usage and cost

Open **Usage and cost** to see recorded usage. Add prices for a cost estimate and use the provider bill for the charged total. See [Choose how to run and pay for models](../get-started/costs-and-providers.md).
