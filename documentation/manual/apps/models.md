# Manage models, routing, and usage

Open **Models** from the command palette. To connect a provider for the first time, follow [Connect a model](../get-started/connect-a-model.md).

## Download, load, and unload a local model

1. In **Discover**, pick a recommendation or search Hugging Face, then choose **View model**. Discover selects one GGUF download based on your hardware and context size. Choose **Show all quants** to compare variants. A checkmark means the variant fits the estimated memory budget. On Apple Silicon, you can also search for MLX snapshots.
2. Download the variant and watch its progress in the download shelf. To use an existing model file, add its folder in **Storage** and check **My models**.
3. In **My models**, open the model's **Load settings**. Auto picks the context, memory detail and GPU placement for your hardware, so you can select **Load model** without changing anything.
4. Open **Local server** to see whether the runtime is starting or ready and to inspect logs. Select the ready model in the composer. Use **Unload** to free its memory.

If loading fails, keep the model selected in **Local server** while you read the log. Missing GGUF shards, an incompatible runtime, and memory exhaustion call for different fixes. For memory pressure, lower the context or load a smaller model. For a split GGUF, keep every shard together.

### Load settings

**Load settings** opens on **Basic**. The graphics memory bar shows what the model, its working memory, the image encoder and the conversation will take on your GPU, measured against the memory that is free right now. Minnow leaves a safety buffer so the desktop keeps running.

- **Context length** starts on **Auto**, which aims for 128,000 tokens, or 256,000 on a GPU with 32 GB or more. Drag it to set your own length, up to what the model was trained for (as much as 1 million tokens). The **fits** marker shows the most that stays on the GPU; past it, part of the model moves to system RAM and replies slow down. Select **Back to Auto** to undo.
- **Fast images** keeps the image encoder on the GPU when the model has vision.
- **Memory detail** sets how precisely the conversation is stored. **Compact** fits the most context, **Exact** the least, and **Auto** chooses for you.

Every change is saved as you make it and applies the next time the model loads. Anything you leave alone stays on Auto and adjusts to your hardware. **Use defaults** puts every setting back on Auto.

**Advanced** lists every llama.cpp option by section, with a search box. Each row is marked **AUTO** or **SET**. Type or pick a value to set it; an empty field shows Auto's value. To return a row to Auto, clear it, pick its **auto** entry, or select **Reset**. Beside the list, Minnow shows the exact `llama-server` command it will run, which flags you set, and why Auto chose its values.

Some models, such as Qwen4-35B-A3B, carry a large n-gram table that always runs on the CPU. **Advanced → GPU & placement → N-gram table** chooses where it lives. **disk** reads the parts each reply needs from the model file, so the model loads faster and holds no RAM; Auto picks it for tables over 4 GB. **RAM** reads the whole table at load, about 11 GB for Qwen4, so no reply waits on the disk. The memory key on **Basic** shows which one is in use.

### Qwen4-35B-A3B

Select upstream **llama.cpp** in **Models → Engine**. If you have an older install, choose **Upgrade** to get Minnow’s Qwen4-capable build. In **Discover**, open **Qwen4-35B-A3B** or search for `unsloth/Qwen4-35B-A3B-GGUF`. **UD-IQ4_XS** uses about 32 GB of disk across two shards. Leave the load settings on **Auto**: on a 24 GB GPU it keeps every weight on the card and plans about 94,000 tokens of context, and on a 32 GB GPU about 260,000.

For image input, enable vision in the load settings. Minnow can attach Unsloth's `mmproj-F16.gguf` from the repository root in the Hugging Face cache. For a standalone copy, place the projector beside both model shards and reload.

With vision on, Auto runs the image encoder from system RAM whenever keeping it on the GPU would cost context. Images then take 10–20 seconds to read instead of under a second. Turn on **Fast images** to keep the encoder on the GPU; Auto plans less context to make room for it, about 32,000 tokens on a 24 GB GPU.

Select **Low**, **High**, or **Extra high** for thinking. **High** is the model default. Turn thinking off for quick replies. Minnow uses Qwen's recommended sampler defaults for each mode and keeps customized values that differ from the shared sampler baseline.

| Setting | Thinking | Off |
| --- | ---: | ---: |
| Temperature | 1.0 | 0.7 |
| Top P | 0.95 | 0.80 |
| Top K | 20 | 20 |
| Min P | 0.0 | 0.0 |
| Presence penalty | 0.0 | 1.5 |
| Repetition penalty | 1.0 | 1.0 |

The UD-IQ1_S, UD-IQ1_M, and UD-IQ2_XXS defaults use Min P **0.01** and presence penalty **1.5** in both modes. Qwen4's native context is 1,048,576 tokens. Local chats use the loaded context size, and hosted chats use their provider's limits and supported sampler settings. See the [Qwen model card](https://huggingface.co/Qwen/Qwen4-35B-A3B#best-practices) and [Unsloth’s GGUF guide](https://unsloth.ai/docs/models/qwen4).

The second shard in Unsloth's Qwen4 GGUF contains its bundled n-gram table. Keep both shards together for the default load. To use a separate Unsloth table, add `--ple "C:/path/Qwen4-35B-A3B-engram-Q8_0.gguf_file"` in **Load → Advanced → Extra arguments**. Minnow budgets the separate table in place of the bundled table. llama.cpp handles the table reads. The [Unsloth GGUF guide](https://unsloth.ai/docs/models/qwen4#engram-table-swaps) lists the supported table variants.

You can also select Qwen4 from the **Unsloth Studio**, **Ollama**, or **LM Studio** provider after starting that server. Unsloth's default port is 8888 and its API requires the server's key. Ollama's published tags include `qwen4` and `qwen4:35b-a3b`. LM Studio uses the reasoning levels reported by its model catalog. Its model-specific **Inference → Custom Fields** also exposes reasoning controls. When an external server loads the model, it manages the model files and n-gram table.

## Providers and subscriptions

Use **Providers** to manage API endpoints, keys, and model discovery. Use the switch on a provider row to control whether its models are available. Choose **Edit** to open the connection editor and read the full result of a connection test. Changes save automatically. Use **Subscriptions** to manage sign-in and installation for supported agent CLIs. Verify the model appears on the expected provider before selecting it. Pick it in the composer or press **Ctrl+M** / **Cmd+M**. Your selection becomes the starting choice for new ordinary threads. Existing threads keep their saved model.

Subscriptions also handle helper tasks such as chat titles and summaries, using the same account. These count toward your plan. To keep a subscription for chats only, turn off **Chat titles and summaries** under its **Enable** switch. To keep using the subscription but spend less of your plan, choose a smaller model for helper tasks in **Routing**.

If a subscription turns down a message because its sign-in expired or was revoked, the message fails at once with a **Sign in** button, and the subscription shows **Signed out** until you sign in again. If you signed in outside Minnow, select **Check sign-in**.

If Minnow detects that you’re signed out of a previously verified, enabled subscription, it shows a toast once per session. Select **Open Subscriptions** in the toast to sign back in.

For models with reasoning levels, the model menu lists them under **Reasoning**. Choosing a level changes only the current thread. To make a level your favorite for that model, select the star next to it. New threads, model switches, issue launches and **Default** then start on your favorite. Select the star again to clear it; the model's own default applies when no favorite is set.

## Routing

Open **Routing** to assign a different model to helper tasks or sub-agents. Helper tasks include titles, prompt or issue expansion, and commit messages. Without a fixed helper model, the originating model supplies that role. Sub-agents inherit the parent model unless the delegation, agent type, or routing sets an override.

Under **Routing → Helper tasks → Options**, **Suggested follow-ups** defaults to **Chat model**. Choose **Helper model only** to send the latest exchange to the configured helper model for suggestions. Minnow skips suggestions if that model is unset. Choose **Off** to skip the request entirely. On a server that keeps just one conversation cached, turning off suggestions and automatic titles can speed up the next reply.

Use **Sampling and thinking** when you need to adjust inference settings. Change one setting and repeat the same test prompt so you can tell which adjustment helped.

## Model pools

Use **Model pools** to create a named group of eligible models and set each member's concurrency slots. Select the pool in the composer like a model. For a workspace default, use **Default for new chats**. Check the actual model on the run when diagnosing capacity waits or failover.

## Usage and cost

Open **Usage and cost** to see recorded usage. Add prices for a cost estimate and use the provider bill for the charged total. See [Choose how to run and pay for models](../get-started/costs-and-providers.md).
