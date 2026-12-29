/** The last part of a folder path, whichever slashes it uses. */
export const checkoutName = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/**
 * What to ask in a project's chat on claude.ai. Those chats are not on this computer
 * and have no export, but Claude can read its own conversation there.
 * The file format is read by server/chat-import/chat-file.js.
 */
export const CLAUDE_PROJECT_REQUEST = `Please write this project down as a file so I can continue it in Minnow, another app.

Make a UTF-8 text file named minnow-chat.jsonl. Every line is one JSON object, in this order:

1. {"type":"minnow-chat","version":1,"title":"<the project's name>","source":"Claude project"}
2. {"type":"summary","text":"..."}
   A handover for whoever continues: the goal, the project's instructions word for word, everything in the project's memory that still matters, the decisions we made, each open piece of work with its state and links, and how I like to work. Up to about 3,000 words. Leave out passwords, keys and other secrets.
3. One line for each message between me and you in this project's main chat, oldest first:
   {"type":"message","role":"user","text":"...","at":"2026-01-31T09:00:00Z"}
   Use "user" for my messages and "assistant" for yours, word for word. Leave out tool output and automatic notices. If there are more than 200 messages, write the latest 200 and cover the earlier ones in the summary.

Read the whole chat first instead of writing it from memory. Write the file with a script so the text is escaped correctly, then check that every line is valid JSON. Attach the file to your reply so I can download it.`;
