# Keyboard shortcuts

**Mod** is **Ctrl** on Windows and Linux and **Cmd** on macOS. Keys written with **Ctrl** use Ctrl on every platform. Press **?** outside a text field for Minnow's shortcut sheet, which also lists any bindings you changed.

## Everywhere

| Key | Where to use it | Action |
| --- | --- | --- |
| **Mod+K** | Outside the editor | Open the command palette, or focus search when Settings or the manual is open. |
| **Mod+Shift+P** | Workspace | Open the command palette. |
| **?** | Outside a text field | Open the shortcut sheet. |
| **Ctrl+Tab** / **Ctrl+Shift+Tab** | Workspace | Switch to the next or previous recently used app on the sidebar. |
| **Ctrl+scroll wheel** | Desktop app | Zoom the interface in or out. |
| **Mod+I** | Outside a text field | Capture an issue. |
| **Esc** | Overlay or menu | Close the active overlay or menu. |

## Chats and the composer

| Key | Where to use it | Action |
| --- | --- | --- |
| **Mod+N** | Workspace | Start a chat. |
| **Ctrl+↑** / **Ctrl+↓** | Code chat | Open the previous or next chat in the sidebar. |
| **Mod+F** | Code, outside the editor | Search chats, messages, and issues. |
| **Mod+M** | Code chat | Open the model picker. |
| **Enter** | Composer | Send, or steer the current run at its next step. |
| **Mod+Enter** | Composer during a run | Queue a separate follow-up. |
| **Shift+Enter** | Composer | Insert a newline. |
| **Ctrl+Shift+M** (**⌘⇧M** on macOS) | Composer | Change the permission level: Manual, then Auto, then Full access. Minnow asks before any less safe level. Shift+Tab moves focus as usual. |
| **/** | Start of the composer | Open the skill picker. |
| **1 / 2 / 3** | Pending tool approval | Choose the action shown on the card. |

## Code

| Key | Where to use it | Action |
| --- | --- | --- |
| **Mod+.** | Code chat | Open the chat card. |
| **Mod+J** | Code chat | Toggle the side panel. |
| **Ctrl+`** | Code chat | Toggle Terminal. |
| **D T F B A P I S** | Focused surface launcher | Open Diff, Terminal, Files, Browser, Agents, Pull request, Issue, or Side chat. Entries depend on the chat. |

## Editor

| Key | Action |
| --- | --- |
| **Mod+S** | Save. |
| **Mod+W** | Close the active file tab. |
| **Mod+K** | Open Quick Edit on the selection. |
| **Mod+F** / **Mod+H** | Find, or find and replace, in the file. |
| **Ctrl+Space** | Show completions. |
| **Tab** / **Shift+Tab** | Accept a suggestion, or indent and outdent. |
| **Mod+→** | Accept the next word of a suggestion. |
| **F12** / **F2** | Go to definition, or rename a symbol. |
| **Shift+Alt+F** | Format the document. |

## Issues

| Key | Action |
| --- | --- |
| **c** | Create an issue, outside a text field. |
| **j** / **k** or the arrow keys | Move the focused issue. |
| **Enter** | Open the focused issue. |
| **s**, **p**, **u**, **l**, **g** | Change status, priority, assignee, labels, or project. |
| **Alt+↑** / **Alt+↓** | Move the issue's rank within its group or column. |
| **Shift+←** / **Shift+→** | Move the card to the neighbouring board column. |

For a menu or picker, use the arrow keys to move and **Enter** to select. Use **Tab** to move between controls.

## Change a shortcut

Open **Settings → General → Keyboard shortcuts** and search by action, group or input. Select a binding and press the replacement key or chord. You can also click a mouse button, scroll the wheel, or use a connected gamepad button or stick direction while Minnow has focus. **Record another shortcut** adds a key that is not in the list, such as a shortcut in a focused view or the editor.

Changes save automatically on this device. **Disable** removes a shortcut, **Reset** restores its default, and **Reset all shortcuts** restores every default after confirmation. A shared shortcut changes everywhere it is used: remapping **Ctrl+K** affects both Quick Edit and the command palette. Ctrl and Cmd are separate entries.

Minnow warns before a replacement takes over an existing key, and asks before reusing another custom input. To assign Escape, select **Use Escape** while recording. Escape cancels recording, and recording stops after 15 seconds or when the window loses focus.

An unmodified replacement key does not fire while you type unless **Allow unmodified input while typing** is on. The controls on the Keyboard shortcuts page always keep their own keys, so you can undo a conflicting mapping.

Bindings work inside Minnow only. They do not remap system shortcuts, text editing in fields, terminal keystrokes, or keys inside embedded web pages. Gamepad inputs fire once per press.
