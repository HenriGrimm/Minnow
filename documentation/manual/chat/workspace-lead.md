# Hand work to the workspace Lead

The Lead manages issues, reviews repository changes and assigns implementation to other chats. Each workspace has one Lead. Ask it to check what changed, organize a set of tasks or coordinate a fix and report the results.

## Start the Lead

1. Open the workspace in **Code**. The row with the workspace's name and **Lead** sits above the chat list.
2. Select **Start**. Minnow creates the Lead chat and opens it. Each workspace has one Lead; selecting the row later opens it.
3. Describe the outcome you want, for example “Fix the failing login test and add a test for empty passwords.”

## Follow the work

- **Threads** in the side panel lists every chat the Lead started, grouped into **Waiting on you**, **Working** and **Idle**. Each row shows the latest message, when it was sent and any linked pull request. The number on the tab is how many wait for you. Select a row to open that chat, at its question if it has one. **Search threads** also finds pull request numbers. The panel opens beside a Lead the first time; after that, use **Threads** at the top of the Lead chat to bring it back.
- Chats the Lead starts are ordinary chats in the chat list, marked with the Lead icon. Open one to read or continue it; **Back to Lead** at the top returns to the Lead.
- The Lead starts each editing task in its own worktree, even when only one chat is working. Checks, reviews and merges that need no separate edits run in Local. “Check and fix” gets a worktree because it may change files.
- When a chat finishes, fails, stops or asks a question, the Lead gets a short update and replies with what happened. The update shows in the Lead transcript as a line per chat, such as “↳ Fix login · finished”. Select the title to open that chat.
- The Lead row in the sidebar counts the Lead's chats that are working, finished or waiting for you. An orange count means a chat needs you.
- The Lead keeps no todo list. Its tasks are in **Issues** and in the chats it starts, which can still keep their own lists.
- If you reply while the Lead is processing an automatic update, your message waits for its own turn. You only need to send it once, even if you choose **Push now**.

## How teammates coordinate

Chats started by the same Lead can send each other questions and findings, even in separate worktrees. For example, a chat building a form can ask the API chat which field name to use. A reply is a separate message, not an automatic acknowledgement.

Feedback from the Lead or a teammate normally joins the current turn. It appears in the transcript right away, but the model may need to finish a running command before it sees the message. If the chat cannot accept feedback mid-turn, or the sender chooses **Queue for later**, the message waits for a separate turn.

The sender needs your confirmation for each message in **Manual** and **Auto**. **Full access** skips that prompt. Messaging does not share files or transcripts, let one chat control the other, or let a chat approve work for you.

## Answer questions and approvals

The Lead can answer an assignment question from your existing instructions or verified facts. The answer identifies the Lead, not you. When the choice is yours or the answer is uncertain, the original question appears in the Lead composer. Your selection goes straight to the waiting chat, including multiple choices or a typed reply.

You can also answer directly in the original chat or from **Needs you**. Only the first answer counts. In the Lead, **Answer** or **Review approval** opens the chat at the request. Approvals and mode changes stay with you. If the Lead is busy or paused, you don’t have to wait for it.

## What the Lead can do

- It can start chats, send them follow-ups, read them, wait for them and stop them. It can create and update issues, save memory and write plans under `documentation/plans/`.
- It can inspect files, history and diffs. It delegates code edits, testing and deeper investigations. Chats it starts work under the Lead chat's permission level, never a higher one.
- On your request, the Lead can commit selected tracked or staged files and merge a local branch into its own clean checkout. Open the repository root as the workspace. For a GitHub origin it can list and inspect pull requests, close one or squash-merge it. These changes need approval in **Manual** and **Auto**. The Lead has no general shell and cannot push or delete branches.
- At **Auto**, starting a chat from a message you sent needs no extra approval: starting the Lead was your go-ahead. At **Manual**, each new chat asks first. Updates from its chats never start new work on their own.
- The Lead starts with ten chat slots. Change the limit in composer settings. After twenty automatic updates without a message from you, updates pause and the top of the Lead says so; your next message picks them up again.

## Choose the Lead

Right-click any chat and choose **Make main lead**. It takes over the role and the chats the previous Lead started; the previous Lead becomes an ordinary chat and keeps its history. To use a chat from another app as the Lead, [import it](import-chats.md) first. One Lead can also cover several computers: see [Use several computers](../extend/computers.md#use-one-lead-for-all-your-computers).

## Stop using the Lead

Right-click the Lead row for the usual chat actions: copy its link or transcript, export it, archive it or delete it. Archiving or deleting the Lead removes the role; its chats stay in the list as ordinary chats, and an archived Lead stays readable under Archive. Select **Start** on the row to begin a fresh Lead.
