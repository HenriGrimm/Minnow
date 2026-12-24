# Use skills and slash commands

Type **/** at the start of an empty composer, then choose a skill or command from the menu. Continue with the exact task and relevant file or issue. Use the picker to see what is installed.

## Workflow skills

| Skill | Use it to | Example |
| --- | --- | --- |
| **/ask** | Investigate with a read-only turn | `/ask What invokes the newsletter job? Show the entry point and schedule.` |
| **/plan** | Save an implementation plan under `documentation/plans/` | `/plan Plan CSV export for filtered results. Save the steps and checks in documentation/plans/csv-export.md.` |
| **/debug** | Narrow down a failure with evidence | `/debug The first upload succeeds and the second returns 409. Start with the failing test and explain the cause before changing files.` |

A workflow skill applies to the turn. To build after reviewing a plan, send a normal prompt and reference the plan file, or run it unattended with [/factory](factory.md).

## Test a product as its customers

Use **/customer-test** to have the agent sign up, import records and work through a product as several different customers. Name the product, the customers and where to test. For example, `/customer-test Try the app on http://localhost:5173 as a one-person shop and a 40-person wholesaler. Write the reports and show me the issue groups before filing.`

The agent writes a report and repeatable steps for each customer, then groups related findings into a short list of issues in priority order. Use a local copy or staging where you can. On a live product, the agent keeps the load light because real customers share it.

## Review a product page by page

Use **/page-review** to go through a product with the agent, one workflow at a time. The agent lists every page, groups the pages into workflows and opens a master issue that shows what is reviewed and what is fixed. For example, `/page-review Go through this app with me. Start with everything from the first order to the refund.`

Before each page, the agent tells you which open issues and pull requests already plan changes there, and what it noticed in the design. Give your thoughts in the chat. The agent collects them, together with the older issues, in one issue for that page. To continue later, run **/page-review** again and the agent picks up from the master issue.

## Polish an app's UX

Use **/ux-polish** to have the agent improve the design and flow of an app that already works. It opens the running app, captures each screen, fixes what gets in the way of the job and captures the same screens again. Name the pages or areas to keep the run small. For example, `/ux-polish mode=single scope=pages:"Order list, order detail" delivery=local`.

The agent works alone and keeps everything on your computer by default. Add `mode=swarm` to split the areas between several agents, or `delivery=github` to open a tracking issue and one pull request for each changed area. The run ends with an HTML report that shows each change before and after, with the reason for it. Creating the report needs Node.js.

## Work toward a goal

Use **/goal** with a testable outcome. Include the plan path when a plan defines completion. For example, `/goal Finish the editor in documentation/plans/editor.md and verify saving and reopening a design in the browser`.

Open **Goal** in the chat header to inspect the checklist, findings and recent decisions. Minnow carries unfinished requirements into later rounds. When the evaluator proposes completion, the configured model starts a fresh review and gathers its own evidence. Interactive checks require an action followed by an observation in the browser.

Minnow saves the latest 12 decision summaries. **View evaluator activity** shows the latest detailed session while it is available in memory.

- **Resume loop** checks the goal again after a pause. Check the reason first. Missing verification, unusable evaluator output or three identical continuation reports can pause work.
- **Reopen goal** checks an achieved goal again, including goals saved by older versions. Both actions can restart work automatically.
- **/goal clear** removes the current goal and its saved reviews. Set a new goal when you change the required scope.

## Run a loop or a follow-up

- Use **/loop** to schedule a prompt in the current chat. Check the parsed interval and make sure the chat is available to run it. Use [Automations](../apps/scheduler.md) for a job with its own run history.
- Use **/followup** to add next steps to the chat. Check the command menu for the available options.
- Long conversations are compacted automatically as they near the model's context limit. To compact sooner, open the context ring beside the model picker and choose **Compact now** while no reply is running; older turns fold into a summary and the full conversation stays in the transcript. Restate critical details from earlier messages if you need their exact wording.

## Install or write a skill

Open **Settings → Extensions → Skills Library** to install a collection or add a skill folder by GitHub URL. Open **Settings → Extensions → Skills** to manage installed skills. A custom skill is a folder with a `SKILL.md` file. Give it a description that says when to use it, clear steps, and the conditions for finishing. Test it in a fresh chat using a representative task.
