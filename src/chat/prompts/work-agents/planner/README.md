# Planner

Planning work-agent prompt. File writes stay limited to plan markdown under `documentation/plans/`. The allowlist includes targeted plan edits, web research, Context7 when configured, and **`issue_*`** tools for attaching plans to Issues.

Every plan uses `planType: build` with sequential checked steps; it runs in one chat or unattended with `/factory`. Revisions convert older Orchestrate plans.
