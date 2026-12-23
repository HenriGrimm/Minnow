# Hand work to the workspace Lead

The Lead is one chat per workspace that you talk to instead of juggling chats yourself. Tell it what you want done, or ask it a question about the code. It starts chats for the work and the digging, hears when each one finishes or needs you, and reports back in its own transcript. It does not edit files or run commands itself.

## Start the Lead

1. Open the workspace in **Code**. The row with the workspace's name and **Lead** sits above the chat list.
2. Select **Start**. Minnow creates the Lead chat and opens it. Each workspace has one Lead; selecting the row later opens it.
3. Describe the outcome you want, for example “Fix the failing login test and add a test for empty passwords.”

## Follow the work

- Chats the Lead starts are ordinary chats in the chat list, marked with the Lead icon. Open one to read or continue it; **Back to Lead** at the top returns to the Lead.
- When a chat finishes, fails, stops or asks a question, the Lead gets a short update and replies with what happened. The update shows in the Lead transcript as a line per chat, such as “↳ Fix login · finished”. Select the title to open that chat.
- The Lead row in the sidebar counts the Lead's chats that are working, finished or waiting for you. An orange count means a chat needs you.

## How teammates coordinate

Chats started by the same Lead can send each other questions and findings, even in separate worktrees. For example, a chat building a form can ask the API chat which field name to use. A reply is a separate message, not an automatic acknowledgement.

Feedback from the Lead or a teammate normally joins the current turn. It appears in the transcript right away, but the model may need to finish a running command before it sees the message. If the chat cannot accept feedback mid-turn, or the sender chooses **Queue for later**, the message waits for a separate turn.

The sender needs your confirmation for each message in **Manual** and **Auto**. **Full access** skips that prompt. Messaging does not share files or transcripts, let one chat control the other, or let a chat approve work for you.

## Answer questions and approvals

A chat's questions and approvals stay with that chat. In the Lead, **Answer** or **Review approval** next to a chat opens it at the request, with the usual preview of what will run. The top of the Lead lists every chat that is waiting for you.

## What the Lead can do

- It can start chats, send them follow-ups, read them, wait for them and stop them. It can create and update issues, save memory and write plans under `documentation/plans/`.
- It cannot edit files or run commands. It reads only enough to brief a chat; questions that need investigating go to a chat too. Chats it starts work under the Lead chat's permission level, never a higher one.
- At **Auto**, starting a chat from a message you sent needs no extra approval: starting the Lead was your go-ahead. At **Manual**, each new chat asks first. Updates from its chats never start new work on their own.
- At most three of its chats work at once. After twenty automatic updates without a message from you, updates pause and the top of the Lead says so; your next message picks them up again.

## Stop using the Lead

Right-click the Lead row for the usual chat actions: copy its link or transcript, export it, archive it or delete it. Archiving or deleting the Lead removes the role; its chats stay in the list as ordinary chats, and an archived Lead stays readable under Archive. Select **Start** on the row to begin a fresh Lead.
