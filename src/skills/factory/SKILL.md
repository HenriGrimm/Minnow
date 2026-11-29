---
name: factory
description: Implement a plan or software goal end to end, working through acceptance checks, repairing blockers, and verifying the finished result. Use when the user asks to run Factory or carry a build plan through completion.
---

# Factory

Work through the requested plan in the checkout the chat already uses. Keep going through implementation, repair and verification while there is authorized work you can do.

## Pick up the right work

Read the supplied plan, attachments and project instructions. When an attachment or earlier turn refers to a saved workspace plan, open that file in the current checkout before acting on its prerequisites. On resume, recheck the earlier blocker against the current plan. Use an attached snapshot as the source when the user requests that revision or the plan exists only in the attachment.

For a goal in plain language, identify the deliverables and turn them into a short ordered list of observable outcomes. Resolve routine ambiguity from the project and record decisions that affect the result.

When resuming, look for progress beside the plan and in the participating repositories, including existing `factory/progress.json`, specs, checks and reports. Match the records to this plan by their contents and paths. A multi-repository workspace may have no Git root of its own. Reuse the matching records wherever they live and run commands in the repository that owns each change. If several runs look similar, use the plan and current files to distinguish them before updating anything.

## Build and repair

1. For each outcome, choose an acceptance check that exercises the actual behavior. Use the project's existing test runner or a reproducible manual check. Run it before changing the implementation when feasible. If it already passes, verify the requested behavior exists and move on.
2. Implement one coherent change at a time on the current branch. Preserve existing edits and follow the project's conventions for commits. Use the host's ordinary tools. Work directly or delegate where appropriate and available, respecting any explicit model or role assignment.
3. Run the check and relevant regression tests. If a prerequisite or check fails, inspect the evidence, make the smallest in-scope repair, and rerun it. Change your approach when retries produce the same failure. Preserve the acceptance criteria unless the plan or evidence justifies a correction.
4. Keep the plan's existing progress record up to date. For a new multi-step build, keep `factory/progress.json` in the repository containing the plan, or alongside the plan if it lives at the workspace root. For a plain goal, use the repository that owns the main deliverable. Record each feature, its owning paths, acceptance check, working directory and result. Continue with the next unfinished item.

When a step genuinely needs new authority, credentials or a user decision, finish any independent work first. Explain the specific blocker, what you tried, and the smallest action needed to resume.

## Finish

Review the completed changes against the original request. Rerun the relevant project checks from each affected repository, including cross-repository behavior when applicable. Report what shipped, what verified it, and any remaining failures or unverified items. For a multi-step build, write or update `REPORT.md` beside the progress record with the commands to run the result, verification evidence and outstanding work.
