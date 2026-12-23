# Capture, assign, and review issues

Open **Issues** from the command palette. Select the workspace you want to work in. To keep issues beside a Code chat, open the surface launcher and use **Open issues** beside **Issue**.

Minnow issue links in chat open the issue directly in **Issues**, not in a browser.

## Capture a bug in context

1. Use **New issue** in Issues, or **Capture issue** in a Code chat. Capturing from a chat can link the current conversation.
2. Give it a title that names the observed problem. Add steps, the expected result, the actual result, and a screenshot or log if it helps.
3. Use **Expand with AI** to propose a clearer description and labels. It uses the model set in **Settings → Model routing → Utility tasks**. Read the result before applying it. Use **Create** or **Capture** to save.
4. Use **Needs review** to triage incoming issues. Open an issue to edit its status, priority, labels, or project. On a saved issue, the sparkles **Expand** rewrites it in place and shows **Expanding** while it works. Select it again to cancel, or use **Undo** beside it afterwards to restore the previous values. Choose **Pipeline** if moving cards between statuses is easier for the task.

## Hand it to an agent

1. Open the issue and read the description and linked work. Add test or acceptance criteria before dispatching it.
2. Choose **Start chat** and check the workspace and model. Enable **New worktree** if the repo is in Git and you want the new chat to work in a separate checkout.
3. Use the issue's **Chat** tab or linked conversation list to follow the work. In Code, **Issue** opens the linked card beside the transcript.
4. When the agent finishes, use **Review work** or the issue's **Work** tab. Read the changed files, check the tests, and inspect the checkout in [Source Control](code.md#source-control-center) before publishing or closing the issue.

## Sync with GitHub

Inline screenshots attached to an issue travel in its GitHub body. Anyone with access to the issue can read the embedded bytes, even though the pictures display in Minnow rather than on github.com. Large images sync as compressed previews to fit GitHub’s 65,536-character limit. The original stays on the source machine. For older broken links, sync the issue from that machine first, then sync on the other machine.

Sign in under **Settings → Code and workspace → External Connections** and check that the workspace points at the intended GitHub repository. Find GitHub sync options by searching Settings for **Issues**. Use import to bring open issues into triage or push a local issue from its **Git** section. Review the direction and repository before enabling **Two-way mirror** or **Sync automatically**.

GitHub chooses issue numbers. Minnow uses a matching ID on import when available and keeps existing IDs stable. GitHub logins are separate from local assignments. Open and closed states sync directly; **In Progress** uses the `status: in progress` label, not a GitHub Projects column.

GitHub attributes posts to the signed-in account. **Minnow agent** identifies agent text, not a separate bot account. Minnow tracks delivered comments per repository. GitHub edits appear locally without forwarding the edited text to another repository. Keep the hidden comment marker until the first sync confirms the GitHub comment ID.

If a row says **Needs push** or **Conflict**, open its Git section and inspect sync status before editing both copies. When deleting a linked issue, choose **Local only** to retain the GitHub issue or **Delete everywhere** to remove both copies.
