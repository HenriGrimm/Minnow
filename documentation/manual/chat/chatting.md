# Work in a chat

## Give the agent enough to start

Choose a model in the composer. Send the outcome, relevant path or error, and how to check the result. Use the attachment control or drop a file or screenshot onto the composer. For editor files, drag the file tab into the composer. For a second question about the same work without steering the main run, open **Side chat** in the surface launcher.

Start with **/ask** for read-only investigation, **/plan** for a saved plan, or **/debug** for a troubleshooting workflow. Send an ordinary prompt when you want the agent to implement a change. The [permission control](../concepts/tools-and-permissions.md) governs its actions.

## Intervene while a run is active

| You want to… | Do this |
| --- | --- |
| Change direction now | Enter a correction and press **Enter**. The agent receives it at its next step. |
| Run a separate follow-up after the reply | Use **Ctrl+Enter** / **Cmd+Enter** to queue it. Edit or delete it from the queued row. |
| Answer a question or approve an action | Open the card above the composer. **Activity → Needs you** can take you to the owning chat or agent. |
| Check a sub-agent | Open **Agents** in the surface launcher and pick the assignment. Use its conversation for a direct follow-up when supported. |
| Stop execution | Select **Stop** in the composer. Check **Diff** or the terminal before continuing. Work that already ran can leave files or other effects. |

If the Lead is waiting for another chat during a turn you started, **Enter** or the arrow on a queued message ends the wait without stopping that chat. **Waiting to steer…** appears under your message until the Lead takes it. Use **Ctrl+Enter** / **Cmd+Enter** to leave the wait alone and queue a follow-up instead.

## Check context during a turn

Select the **Context** wheel beside the model to see how much of its window this chat uses. A **~** marks an estimate. When the model reports prompt progress, the count follows the tokens it has processed, including any cached prefix. The count then grows as the model generates output. It can drop when Minnow compacts history or the model begins processing another request.

**Details** shows estimated sections, including pending drafts and attachments. **Last request** below the composer shows the latest individual request with reported usage. A turn can make several requests, and session totals count repeated history each time. The local model card tracks the server's fullest context slot, which can belong to another chat.

## Ask for a chart or diagram

Ask the agent to draw something, such as "chart these timings" or "show how a request flows through this". The drawing appears in the chat above the reply, follows your theme, and is still there when you reopen the chat. Point at it and select **Open full size** for a larger view. Drawings run in a closed frame without network access. If a chat started before you updated Minnow, start a new one to use this.

Select the copy button under a table to copy it as Markdown or CSV.

## See what the agent checked

When the agent screenshots a page, the screenshot appears in the chat under that step, including when the step is collapsed. A finished turn lists its screenshots under the reply. Select one to open the viewer:

| You want to… | Do this |
| --- | --- |
| Move between screenshots | Use **←** / **→**, the side arrows, or the strip along the bottom. The viewer holds every screenshot in the chat. |
| Zoom | Click the image to switch between fitted and actual size, use **+** / **−**, or pinch. **0** fits the image again. |
| Copy or keep one | Use **Copy image**, or **Open in new tab** to save it. |
| Close | Press **Esc** or click outside the image. |

## Follow the work and review the edits

Choose how much the chat shows under **Settings → General → Appearance → Chat view**. **Compact** fits the most conversation: each stretch of work is one line that says what the agent is doing now, then how much it did. **Full** shows every step while the agent works. In both, select **Worked for** on a finished turn to see its steps.

| You want to… | Do this |
| --- | --- |
| See the steps in a stretch of work | Select its line. Select **Working for** at the top of the chat to open every stretch of the running turn. |
| Check the agents a turn started | Select the **agents** line to list them, then an agent to open its chat. The list opens by itself when an agent needs you or fails. |
| Review the files a turn changed | Select **Edited files** under the reply, then a file to see its changes. **Open file** opens it in the editor. |
| Commit the work or open a pull request | Use **Commit** or **Create PR** on the latest turn's edited files. |

## Recover after a failed turn

When a turn fails, a card at the end of the chat says what happened and how to recover. Your message, any finished work and the text already written stay in the chat.

| Card | What to do |
| --- | --- |
| **Signed out** | Select **Sign in** to renew your Claude Code, Codex, Cursor or Antigravity login in place, then **Try again now**. |
| **Out of usage** | Select **Try again now** to try anyway, or **Try again automatically** to have Minnow try again when the allowance resets. Minnow must stay open for the automatic retry. You can also pick another model in the composer. |
| **Busy or unreachable provider** | Wait a moment, check the provider under **Models** if needed, then retry. |
| **Credentials, model or conversation length** | Fix the API key under **Models → Providers**, pick another model, or start a new chat with a short handover, then retry. |
| **Context too small for Minnow** | The card shows how many tokens Minnow needs and how many the model is running with. Load the model with a larger context or pick another one, then retry. A new chat doesn't help. |

**Try again** sends your message again, with the model now picked in the composer. When the turn already did some work, **Continue** asks the agent to pick up where it stopped, and **Start over** replaces the turn. Open **Technical details** for the provider's own error. If a command failed, copy the command and its first useful error into your follow-up. If Minnow asks you to **Confirm stopped**, verify the command has stopped on the host first.

The message menu offers **Edit**, **Try again from here** (on your message), **Try again** (on a reply), **Try again in a new chat** and **Delete message**. Edit, Try again and Delete replace the messages after the one you pick; none of them changes files in your checkout. All of them also work after a chat was compacted. Review the checkout separately in **Diff** or **Source Control**, especially after a command with side effects.

## If Minnow disconnects

If the desktop app’s local service stops unexpectedly, Minnow keeps your windows and drafts open while it reconnects. Check the chat and **Diff** before continuing an interrupted turn. A command may have changed files before the connection dropped.

If automatic recovery fails or the service keeps stopping, choose **Try again**. Choose **Keep window open** to copy unsaved work, then press **F5** to reconnect when you’re ready.

## Return to earlier work

Use the chat list to reopen a conversation. Use **Ctrl+F** / **Cmd+F** outside the editor to search chats, messages, and issues, or open **Archive** for an archived chat. Open the chat card to confirm the branch, model, and permission level before continuing. A conversation saved by an older version of Minnow that never ran on the current chat engine opens read-only; start a new chat, or fork it from the chat card, to keep working on it.
