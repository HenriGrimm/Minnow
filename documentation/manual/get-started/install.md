# Install and open a workspace

1. Download Minnow from [GitHub Releases](https://github.com/HenriGrimm/Minnow/releases). On Windows, run the Setup `.exe`. On macOS, choose the DMG for your Mac's architecture and drag Minnow into Applications. On Linux, download the AppImage for your architecture, make it executable, and launch it.
2. On the setup screen, choose how to [connect a model](connect-a-model.md). Select **Restore from a backup** if you are moving an existing profile.
3. In the workspace picker, open the folder that contains your project files. Select **Sandbox** if you want to try Minnow with an empty folder. Code opens after you choose a workspace. To work on folders from different places together, choose **New workspace**, name it and add each folder. See [Workspaces with several folders](../concepts/workspace-folders.md).

## Setup screen

- **Subscriptions** finds Claude Code, Codex, Cursor and Antigravity. Sign in to one, then select **Use Claude Code** (or the agent you signed in to) under **Use for new chats**.
- **Run with Minnow** recommends one model that fits this computer. Select **Download and start** to download and run it, or open **Choose a different model** to pick another model that fits. To use model files you already have, open **Use existing model storage**.
- **Cloud API**: choose a provider, paste its API key, then select **Test and save**. Choose **Custom** to enter the base URL of another OpenAI-compatible service.
- **Local server** connects to LM Studio, Ollama or another server already running on this computer.

Select **Set up later** or press **Escape** to close setup. Run it again from **Settings → General → Startup and setup**.

## Open a folder

**Open folder** browses the folders on this computer. To go straight to a folder, type or paste its path in **Folder path** and press **Enter**; a path that starts with `~` starts in your home folder. Folders whose names start with a dot stay hidden until you turn on **Show hidden folders**, and Minnow remembers that choice. While the workspace opens, the picker shows **Opening** and the folder name.

To relocate an existing project, close it and select **Move project** on its row in the workspace picker. Choose an existing destination folder on the same drive, then confirm. Minnow moves the entire project folder, including uncommitted and ignored files, and keeps its chats, chat groups, issues, and project memory. Open the project again from its new location in the list. To give a project a different name, select **Rename project** on its row. Only the name changes: the folder on disk, its chats and its settings stay as they are. When you create a workspace, **Change location** chooses the folder the new project is created in, for this project only; **Change default folder** changes where new projects go by default.

If you moved the folder yourself, its row shows **Locate…**. Choose the folder's new place to keep the project's chats and settings.

Minnow does not replace an existing folder. Stop running work before moving. Projects with linked Git worktrees or automations that still point at the project cannot be moved with this action.

If you downloaded an unsigned Windows build and Windows shows **More info**, verify the source and file before choosing **Run anyway**. On macOS, follow the release notes for the specific build if macOS blocks opening it.

## Keep work running or quit

Closing the desktop window normally leaves Minnow running in the system tray. To shut down the tool server, chats, and automations, choose **Quit Minnow** from the tray. To change what the close button does, search **Keep Minnow running** in Settings.

Use **Settings → General → Updates** to check the installed version, select the Stable or Beta channel, or check for updates. Restart when Minnow shows an update is ready.

Continue with [Connect a model](connect-a-model.md) and [Make and review your first change](first-chat.md).
