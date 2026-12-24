# Use several computers

Connect your computers once, then see and continue their chats from any of them. Chats, files and agents stay on the computer they run on. Nothing is stored in a cloud service.

## Connect two computers

1. On the computer you want to reach, open **Settings → General → Devices → Connect a computer**. Choose **Anywhere** or **On my Wi-Fi**, then copy the link.
2. On the computer in front of you, open **Settings → General → Devices → Add a computer** and paste the link.
3. Check the name and choose **Connect**.

A connected computer can use the other one's files and terminal. Connect only computers you control. **Anywhere** is encrypted and works from any network. Home Wi-Fi is not encrypted, so use it only on a network you trust.

Minnow must be running and the computer awake. To keep it awake, turn on **Stay awake for other computers and phones while plugged in** in the same place.

## See and start chats

The sidebar lists each computer's chats under its name. Select one to open that computer's Minnow in its own window. A chat that waits for an answer also appears under **Needs you**.

To start a chat elsewhere, choose the computer in the composer's **Run on** menu. Minnow opens the same project there, matched by its Git remote. If that computer does not have it, Minnow offers to clone it.

When a computer is offline, its last known chats stay in the list. Minnow reconnects by itself.

## Continue a chat on another computer

1. Right-click the chat and choose **Continue on** and the computer's name. For a chat on another computer, choose **Continue on this computer**.
2. Read what goes along and what stays, then choose **Continue there** or **Continue here**.

The conversation, its commits and its unfinished changes are copied directly to the other computer, into a separate worktree. Files keep their line endings and executable flags, also between Windows and Mac. Nothing is pushed to GitHub, and the original files stay where they are. The original chat becomes read-only and links to the new one.

Files that Git ignores, such as `.env`, are not copied. Neither are installed packages and open terminals. Chats in projects with submodules or Git LFS, in workspaces with several folders, or with agents still running cannot be moved yet.

If the other computer is gone, open the original chat and choose **Use here again**. It continues from the older copy.

## Use one Lead for all your computers

A project's [Lead](../chat/workspace-lead.md) can start chats on a connected computer, follow them, send them messages and stop them. Chats it started on different computers can also message each other.

1. Open **Settings → General → Devices** and find the computer under **Your computers**.
2. Turn on **Share the Lead**. You turn it on for each computer, from the computer that added the other one.
3. Ask the Lead for work and name the computer, for example “run the Windows tests on Studio”.

This works for projects that both computers have, matched by their Git remote. A project without a remote keeps its own Lead on each computer.

If both computers already have a Lead for the same project, the one you wrote to last becomes the main Lead. The other becomes an ordinary chat and keeps its history, and the chats it started report to the main Lead.

To choose another one, right-click any chat and choose **Make main lead**. This works for chats on either computer, also while the main Lead's computer is offline. The chat must be on a computer that is on.

The other computer shows where the Lead is, such as **on Studio**. Good to know:

- Each chat works in its own computer's copy of the project. Code moves between computers through Git, so a chat pushes its branch when another computer needs it.
- Work for an offline computer waits and starts when it is back.
- Approvals and questions still come to you. A chat never gets more permission than the Lead has.
- Every computer needs its own model sign-in. Without the Lead's model, a chat uses the model you last chose on that computer.
- With three or more computers, the Lead reaches those connected directly to its own computer.

Turn off **Share the Lead** on either computer to stop. Each computer then has its own Lead again.

## Run Minnow on a server

Use this for a Linux machine that stays on and has no screen.

1. Download `Minnow-Server-<version>-linux-x64.tar.gz` from the Minnow release and unpack it:

   ```bash
   tar -xzf Minnow-Server-*-linux-x64.tar.gz -C ~
   ```

2. Install it as your normal user:

   ```bash
   ~/minnow-server/minnow serve --install --anywhere
   ```

   Follow the Tailscale sign-in link it prints. For a private network only, use `--lan` instead.

3. Copy the connect link into **Settings → General → Devices → Add a computer** on your own computer. Open the server from there and finish setup.

Minnow then starts with the machine and restarts after a crash. It never answers on a public address itself.

| To | Run |
| --- | --- |
| Connect another computer | `~/minnow-server/minnow link` |
| See its addresses | `~/minnow-server/minnow status` |
| Update | Unpack the new version over the old one, then run the install command again |
| Stop and no longer start with the machine | `~/minnow-server/minnow serve --uninstall` |

To use a Claude or Codex subscription there, install its command-line tool on the server, then sign in under **Models** in the server's window. The sign-in page opens on your own computer. Codex shows a code to enter there.

## Remove a computer

Open **Settings → General → Devices**, find the computer and choose **Remove**. If it cannot be reached, Minnow tells you that its access is still active. In that case, open **Devices** on that computer and disconnect this one.
