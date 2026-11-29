# Build a plan with /factory

In a Code chat, choose **Run factory** on a saved plan or give the skill a plan path or goal.

```text
/factory frontend/docs/plans/release.md
/factory Build a habit tracker with a weekly chart and CSV export
```

Factory works in the checkout selected for the chat. Choose **Local** to work on the current branch or enable **Worktree** in the composer to start in an isolated checkout. For a workspace containing several repositories, give the path from the workspace folder so the agent can identify the plan.

The skill guides the agent to write acceptance checks, implement each step, repair failed prerequisites, and verify the result. For a longer build it keeps a progress record. When picking up an earlier build, it looks for the matching plan and records in the participating repositories.

Use the ordinary chat controls to follow or stop the work. To resume after an interruption, send `/factory` with the same plan or goal. The agent checks the files and continues with the first unfinished item.
