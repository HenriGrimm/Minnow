# Headless tool set

The shared turn runner accepts a tool list from its caller. The default headless
catalog is `DEFAULT_HEADLESS_TOOL_IDS` in [`tool-set.js`](tool-set.js).
Sub-agent types can narrow it with their allow/deny lists. Tools must still pass
the normal workspace, permission, and dispatch checks.

Renderer-only tools, such as the clipboard and appearance tools, are not in the
default. An interactive host can explicitly supply an `AskCapability` to add
`ask_question`; unattended runs omit it. Browser tools in the default set use
the server's Agent Browser and the execution's own tab ownership.
