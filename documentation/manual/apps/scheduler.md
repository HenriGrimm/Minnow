# Run jobs with Automations

Open **Automations** from the command palette. Jobs run while Minnow is running, including in the tray. Scheduled runs missed while fully quit are skipped.

The rail on the left lists **Overview** and each automation in the open workspace. **←** goes up one level: from an automation or a run back to Overview, and from Overview back to your chat.

## Test a job before scheduling it

1. Select **New automation**, then **Custom**. Pick the project folder and the model the job should use.
2. Write a prompt with the command, expected output, and instructions for a failure. For example, “Run `npm test` in this workspace. Report the exit code and up to three failing tests. Leave files unchanged. If the script is unavailable, report that and stop.”
3. Choose **Only when I run it**, then select **Run once now** in setup. You can use **Run now** from the hub for later tests. Open the run and inspect the transcript. Use **Stop run** if it is acting on the wrong item or workspace.
4. Edit the job to use **On a schedule**. Enter a schedule such as `weekdays at 9am` or a cron expression, then verify the displayed next run. The schedule uses the host's local timezone.

Jobs use the current permission level. They cannot answer interactive questions or grant tool approvals. If a run fails on permissions or lacks a required tool, simplify the prompt or change its inputs, then test it again.

## Run a job when something happens

A custom job can start when an event happens instead of on a clock. In setup, under **When**, choose **When something happens** and pick what to watch:

- **New commits** on a branch, either pushed to `origin` or made in this checkout. You can limit it to some paths or one author.
- **Pull requests** on GitHub that are opened, get new commits, are merged or are closed without merging. You can limit it to a base branch, labels or an author. Drafts count once they are marked ready, unless you include drafts.
- **GitHub issues** that are opened, closed, or get one of your labels.
- **CI runs**: a GitHub Actions run on a branch that fails or succeeds, optionally for one workflow.
- **Minnow issues** created or closed in this workspace’s Issues tracker.

GitHub sources use your `gh` login. The repository is filled in from the workspace’s `origin` when it is on GitHub. Minnow checks the source every 1, 2, 5 or 15 minutes while it is running. The sentence under the options shows how the trigger reads in the hub.

Each matching event starts one run. Under **Then**, write what the run should do. Select a field such as `{{event.url}}` or `{{event.title}}` to insert the event’s details into the instructions. The run also receives the event’s summary after your instructions. Events that arrive while a run is in progress wait, up to 20 at a time. Events from before you turned the job on, or from while it was paused, are not replayed. **Run now** starts a run with no event.

## Let an agent set up a job

Ask a chat to set up an automation, for example “Every time a PR is opened on this repo, run the tests on it and comment with the result.” The agent writes the name, instructions and schedule or trigger, and Minnow shows them on an approval card. At Manual and Auto every new automation, edit, run and deletion an agent makes waits for your approval; Full access lets them through. Agents can read your automations and their recent runs without asking. Jobs an agent made are created in the chat’s workspace and never start new chats on their own. For a preset, agents can only rename, pause or resume it.

## Let a job start new chats

Turn on **Start new chats without asking** under **Permissions** in a custom job or an instructions-based preset. Runs of that job can then open separate top-level chats in its workspace without your approval. Each new chat can get a first message, and it then works on its own. For example: “For each failing test, open a chat named after it and ask it to fix that test.” A run can open up to 10 chats. The new chats appear in Code’s sidebar, and you can continue them yourself. Chats opened this way cannot open further chats on their own. Leave the option off and the job cannot create chats.

## Use a GitHub preset

Connect GitHub and select a checkout whose `origin` matches the repository. In **New automation**, choose the preset and review its generated instructions and options before starting it. A **PR Reviewer** can post a review and, if configured, merge eligible PRs. Check the selected action when you only need comments.

## Diagnose a job

Open **Needs you** for failures and blocked runs, including a trigger that cannot check its source, for example after the `gh` login expires. Check the transcript for the exact missing input, failing command, or authentication error. Use **Try again** when the cause is fixed. A quiet run that found nothing to do appears in history without a notification. Pause a job to stop future polls and use **Stop run** for a currently running job.
