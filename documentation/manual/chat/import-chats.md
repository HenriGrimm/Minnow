# Import chats from Claude Code, Codex and Claude projects

Bring a chat you started in another app into a Minnow project and continue it here. The original stays where it is and is not changed.

Recent Claude Code and Codex chats of the open project already [appear in the chat list by themselves](claude-code-and-codex-chats.md). Import the ones that don't: older chats, chats of another folder or computer, and Claude projects.

## Import from Claude Code or Codex

1. Open the project the chats should belong to and select **New chat**.
2. Select **Import chats** below the heading. It is also in **Settings → Startup and setup** and in the command palette.
3. Choose **Claude Code** or **Codex**. The list shows the chats held in this project's folder. Choose **All projects** to see the rest, or search by title or folder.
4. Tick the chats you want and select **Import**. A single chat opens right away. Several appear in the chat list at the date they were last used.

Chats use the model you last chose for new chats. A chat that is already in this project shows **In Minnow** and an **Open** button.

If the chats are on another computer, copy the chat's `.jsonl` file over and select **Choose a file…**. Claude Code keeps these files in `~/.claude/projects`, Codex in `~/.codex/sessions`.

## Import a Claude project

The chats of a project on claude.ai are not stored on your computer, so Claude writes the chat to a file for you.

1. In **Import chats**, choose **Claude project** and select **Copy the request**.
2. Paste the request into the project's chat on claude.ai and send it. Claude answers with a file named `minnow-chat.jsonl`. It contains a summary with the project's instructions and open work, and the messages between you and Claude.
3. Download the file. Look through it if the project contains anything you don't want to bring over.
4. Back in Minnow, select **Choose the file…**, then **Import**.

Claude writes this file itself, so check that the summary covers what matters. Other threads in the project are only covered by the summary. Files you uploaded to the project are not included.

## Make an imported chat the Lead

When you import one chat, tick **Make it this project's Lead**. The chat takes over the [Lead](workspace-lead.md) role. If the project already has a Lead, that one becomes an ordinary chat and keeps its history. You can also do this later: right-click the chat and choose **Make main lead**.

## What comes over

- Your messages, the replies, and the commands and file changes with their results. Very long results are shortened.
- A summary the other app had already made of the earlier part of the chat. The model reads the summary instead of those messages, and you can still scroll up to all of them.
- Not included: images, attached files, the model's private reasoning, and the separate chats of helper agents.

Nothing in an imported chat runs again. The chat works in the open project from its next message on.

Chats can only be imported on the computer Minnow runs on, not from a paired phone or tablet.
