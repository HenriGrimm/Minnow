# Workspaces with several folders

A workspace can cover more than one folder: a `web` app in one place, an `api` in another, shared `docs` on a second drive. The folders don't need a common parent. Files, search, the terminal, Source Control, Issues, Brain and the agent see all of them, while each folder keeps its own Git, issues, memories and dev servers.

One folder is the **main folder**. It gives the workspace its place in the workspace list, and new chats, worktrees and issues start there unless you choose another folder. Relative paths such as `src/app.ts` mean files in the main folder.

## Open separate workspaces in one desktop window

Choose **Open workspace** in the sidebar or use the **+** beside the tabs. Unlike **Add folder**, this keeps each project's chats, files and terminals separate. Select **Settings → Appearance → Workspace layout** to switch layouts without closing projects.

On the New chat screen, select the workspace name under the heading to start the chat in another project. The menu lists open workspaces and recent ones, and **Open workspace…** opens a folder that isn't listed.

- **Integrated** groups chats by workspace and lists started Leads together. Select a workspace name to keep using the current app in that project, or choose a conversation to open it in Code. Select the icon beside a project to collapse or expand its chats.
- **Tabs** remembers each project's app independently. Middle-click a tab to close it. In either layout, use **Ctrl+Alt+Page Up/Page Down** (Mac: **Cmd+Option+Page Up/Page Down**) to switch projects.

Drag projects to reorder them. Right-click a workspace header or tab to change its icon, move it to its own window, or close it. **Use project favicon** resets the icon to the project's detected favicon or initials. **Close workspace** removes a project from this window without deleting chats, groups, pins or archived conversations. Reopen it from Recents.

## Make a workspace from several folders

- **New workspace:** in the workspace picker, choose **New workspace**, give it a name and use **Add folder…** for each folder. The first folder you add is the main folder. To change that, choose another folder's **Make main** button before you create the workspace. Leave the list empty to start with a new folder in your projects folder.
- **Add to an open workspace:** open the workspace menu at the top of the sidebar, or a project's **…** menu in the project list, and choose **Add folder…**. You can also use **Add folder to workspace…** in the command palette.
- **Drop a folder:** drop a folder from your file manager onto the file tree and choose **Add to workspace**. **Copy here** copies it into the workspace instead.
- **When an agent needs a folder:** if a chat asks to edit a file outside the workspace, the approval card can offer **Add api to workspace…**. Adding it lets that edit go ahead. A command outside the workspace still needs its own answer.

Minnow checks a folder before adding it. It refuses Minnow's own data folder, a drive or home folder, a folder inside one that's already in the workspace, and a folder around one that is. Before adding a folder that holds many files or repositories, it shows what's inside.

Folders are added on the computer running Minnow. A paired phone shows the workspace's folders but can't change them.

## Work across folders

- **Files:** the file tree shows one section per folder, with the folder's branch beside its name. Tabs from an added folder show the folder name, such as `api › src/server.ts`.
- **Terminal:** the new-terminal menu offers **In web**, **In api** and so on, and **New terminal here** in a folder's menu opens a shell in that folder.
- **Dev servers:** each folder keeps its own servers. The Dev servers page groups them by folder, and **Add server** has a **Folder** field.
- **Language servers:** a file is checked by the language server of its own folder, with that folder's settings and dependencies.

## Agents

The agent's instructions list the workspace's folders. Paths in the main folder stay relative. Paths in an added folder are absolute, or written as `@api/src/server.ts`. Instruction files such as `AGENTS.md` and `CLAUDE.md` are read from every folder, the main folder's first, each labelled with its folder.

The permission level treats every folder of the workspace as inside it. A folder removed during a turn is out of reach from the agent's next tool call. A folder you add during a turn can be used straight away.

Code tools such as **find symbol** and **repo map** search every folder's code index and say which folder an answer comes from. An added folder is indexed the first time a question needs it. Until then the tools say it's still indexing and suggest searching its files.

## Source Control

Source Control lists the repositories of every folder. Choose **All repositories** in the repository switcher to see the changes of all of them together and commit several repositories in one step, with one message, each in its own repository. Pull requests of all repositories are listed together. Fetch, pull and push act on one repository, or all of them from **Sync options**.

**Commit** under an agent's reply commits the files that chat changed, with a separate commit in each repository they are in. If one repository can't be committed, Minnow names it and keeps the other commits.

The branch chip shows the main folder's branch and how many other repositories there are, such as `main +2`. Hover over it to see each repository's branch.

## Issues

Issues of every folder appear together. Rows and the issue view name the folder when the workspace has more than one. Filter by folder with **All folders** in the Issues header or the side panel.

New issues are filed in the main folder unless you pick another in the **Folder** field. An issue stays with the folder it was filed in, with its number and its GitHub repository, even if that folder later leaves the workspace.

## Brain

Memory search covers every folder and says where a memory came from. A memory an agent saves goes to the main folder unless it names another. The Memories page can be filtered by folder. The Code map page has a folder switcher.

## Isolated chats

When a workspace has added folders, the composer's worktree button opens a menu. Under **Give this chat its own copy of**, tick the folders the chat should change in its own copy. The main folder always gets one. A folder without its own copy is shared: the chat works in the live folder, and Minnow asks before changing it. A folder that can't be copied, such as one without Git or without commits, says why.

All copies of a chat use one branch name. The chat card's **Folders** row sums up each copy, such as `web: 3 uncommitted · api: 2 new commits`. Open it to:

- give a shared folder its own copy, or go back to **Use the shared folder**,
- **Merge back** each repository to the branch its copy came from, or **Merge the rest** after one has merged,
- **Remove worktree…** to delete the copies. Minnow asks before discarding uncommitted work and keeps every branch.

If a copy is deleted outside Minnow, the chat stops instead of working in the live folder. Choose **Use the shared folders** on the chat card to carry on.

## Change the workspace's folders

Each folder has a menu in the workspace menu and in the file tree:

- **Rename…** changes the folder's name in this workspace only. The folder on disk keeps its name.
- **Make main folder…** makes an added folder the main one. Chats stay in the workspace, and the window reloads. Each folder keeps its own issues, memories and dev servers.
- **Open as its own workspace** opens the folder by itself.
- **Remove from workspace** takes the folder out of the workspace. Nothing on disk changes, and **Undo** brings it back. Its issues, memories and dev servers stay with the folder and come back if you add it again.

Rename the workspace itself with **Rename workspace…** in the workspace menu. Leave the name empty to use the main folder's name.

## When a folder moves

A folder that can't be found shows **Not found** with a **Locate…** button, in the workspace menu and in the file tree. Choose where the folder is now. This also works for a drive that has a new letter.

If the main folder is missing, the workspace's row in the picker shows **Locate…**. The workspace moves to the folder you choose, with its chats, settings, issues and memories. Nothing on disk moves.

## Limits

- A chat stays in the workspace it was started in.
- The same folder can be in several workspaces. Its issues, memories and dev servers are shared between them.
- A workspace can't make a main folder of a folder that already has chats of its own, has a running chat, or still has a board or an automation that points at it. Minnow names what to finish first.
