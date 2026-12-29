# Go back and forth with Claude Code and Codex

Chats you hold in Claude Code or Codex in the open project's folder appear in Minnow's chat list by themselves. Continue one in either app: what you say in one place shows up in the other.

The chats have a small Claude or OpenAI mark in the list. Minnow shows the chats of the last 30 days, up to 50. Chats that a script started are left out. To bring over older chats or chats of another folder, [import them](import-chats.md).

## Continue a chat in Minnow

Open the chat and send a message. Any model you use in Minnow can answer. When the reply is finished, Minnow adds your message and the reply to the chat in the other app, and you find them there the next time you resume it.

What happens in the other app appears in Minnow within a few seconds. A chat that you rewind or that is summarized there changes here too.

## When a chat is open in both

Claude Code and Codex read a chat only when they open it, so close it there before you continue in Minnow, and resume it when you go back. If you don't, nothing is lost. A line above the message box tells you what happens:

- **The other app is working.** Your message waits and is sent when it is done.
- **The chat is open there but idle.** Your message is sent, and the reply stays in Minnow until you close the chat there. Then both are added. Codex takes about a minute after you close it.

## Change, delete or keep a chat

- **Rename:** the name you give a chat in Minnow stays in Minnow.
- **Edit or go back to an earlier message:** the other app keeps what was said there, so your chat becomes a separate copy. The original appears in the list again.
- **Delete:** the chat disappears from Minnow and stays in the other app.
- **Make main lead:** the chat becomes the project's [Lead](workspace-lead.md) and from then on lives only in Minnow.

## Turn it off

Turn off **Settings → Startup and setup → Show Claude Code and Codex chats**. Chats you only looked at disappear from the list. Chats you continued in Minnow stay, as copies.

## Limits

- This works on the computer Minnow runs on, with chats saved there. Projects on claude.ai can only be [imported](import-chats.md#import-a-claude-project).
- An old Codex chat that Codex has compressed can be continued in Minnow, but the replies are not added to it.
