# Connect tools to a workspace

## MCP servers

1. Open **Settings → Extensions → MCP servers**.
2. Paste your service's `mcpServers` configuration and choose **Add servers**. A remote server can use a URL and headers. A local server uses a command and arguments, with optional environment variables and working directory.
3. If the server requires authorization, choose **Sign in** and complete the flow. Use **Refresh connection** when it fails to connect and **Refresh tools** if the tool list is stale.
4. From a chat, ask the agent to find and use one tool from that server. Tool calls use the usual [permissions](../concepts/tools-and-permissions.md). Disable or remove the server to withdraw the tools.

To provide Minnow tools to another agent, use [Connect other agents to Minnow](mcp-hub.md).

## Language servers

Open **Settings → Code and workspace → Language servers**. Check the server for the file's language and install its prerequisites when required. Reopen the file and try completion or go to definition. If results point to a different checkout, check the chat card and workspace.

## Browser automation

Every agent, sub-agents included, has its own private browser. It opens the first time the agent visits a page and closes when the agent's turn ends. The agent works in it out of sight and shows you what it found as screenshots in the chat. Each chat's agents have their own sign-ins and tabs, and an agent can open as many tabs as it needs. Agent browsers need Chrome, Edge, Brave or Chromium installed on this computer.

When the chat continues, the agent picks up where it left off: with **Remember agent browser sign-ins** on (Settings → Browser, on by default), Minnow keeps each agent's cookies, site storage and open tabs, encrypted, for seven days. Deleting the chat deletes them, and you can ask the agent to close its browser and forget the session.

To show you something, an agent can open a page in your **Browser** in the desktop app. Hovering a tab it opened says so. It can read and use the tabs it opened for you; under the Auto permission level it asks before it reads or acts on your own tabs. Browser navigation uses the usual agent permission setting.

## Web search and outbound webhooks

Search Settings for **Web search** to select a provider and configure its key if required. Try a concrete search in a chat. If it fails, check the provider and any local service it needs.

Search Settings for **Webhooks** to configure signed outbound events. Add the destination and events you need, then test delivery and inspect the receiving service. For trusted local extension packages, see [Plugins](../plugins.md).
