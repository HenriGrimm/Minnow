# Tools and permissions

Choose how independently the agent can work using the permission control in the composer. This setting applies across chats and agent tools, including shell commands, browser actions, MCP servers, and plugins.

| Choose | Use it for |
| --- | --- |
| **Manual** | Review edits, commands, and actions outside the workspace as they come up. Routine local reads and searches can run. |
| **Auto** | Let routine in-workspace work proceed. Minnow asks about actions it classifies as risky, destructive, remote, or outside the workspace. |
| **Full access** | Run authorized actions without approval prompts. Hard limits, such as secret-store protection and turn restrictions, still apply. |

Minnow asks before you move to a less safe level: from **Manual** to **Auto**, or to **Full access**. Moving to a safer level applies right away. In the composer, **Ctrl+Shift+M** (**⌘⇧M** on macOS) cycles the levels.

The limit captured for a running turn or delegated agent still applies. Send a new turn to use a higher level. For one task with narrower scope, start the turn with **/ask** for read-only work or **/plan** to allow plan writes under `documentation/plans/`. Issue tools can still manage issues during **/plan**, with deletion blocked.

## Follow a tool call

**Preparing** means the model is generating the tool arguments. When the provider streams them, the character count includes formatting and other arguments. The file can still be waiting to be written. **Pending** means the call is waiting to run, which can include an approval. **Running** means Minnow has dispatched it. Short calls and providers that deliver complete calls can skip visible stages.

**Load tool schemas on demand** in **Settings → AI and agents → Tools** keeps common tools available and lets the model discover others as needed. Subscription CLIs can show `call_deferred_tool` for these calls. The underlying tool keeps its normal permissions. If a model struggles with discovery, turn the setting off for subsequent turns. Subscription CLIs still discover external MCP tools separately.

Select a finished call to open it. A command shows its output with the last lines in view, a read shows the file with line numbers, a search lists matches by file, and an edit shows the lines that changed. Select a file name or a match to open it. **Show more lines** expands long results in place, and the copy button copies what the call returned.

## Decide on an approval

1. Read the requested action and reason. A file write shows its first 20 lines, a text replacement shows the lines it removes and adds, a patch shows its changes, and a command shows the folder it runs in. Expand **Details** for the full request. Check the command, path, URL, or integration and which checkout owns the request.
2. Select **Allow once** for the immediate call or **Deny** if the request differs from what you asked. When offered, **Allow for this chat** grants the displayed scope for the rest of that conversation. With the card focused, **1**, **2** and **3** choose the buttons in order.
3. To redirect the agent, use the feedback field on the card when available, or follow up with a narrower action. In a delegated run, **Activity → Needs you** opens the conversation that owns the request.

If a tool is missing, check its prerequisites. Browser tools need the desktop host. An MCP or plugin tool needs an enabled connection. Some tools load on demand, so tell the agent what capability to use. Use [Settings](../apps/settings.md) to find integration, shell sandbox, and filesystem controls.
