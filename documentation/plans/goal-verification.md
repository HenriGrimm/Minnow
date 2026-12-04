---
name: goal-verification
planType: build
overview: Keep the full goal visible across rounds, verify each requirement with successful tools, independently review proposed completions, and make decisions inspectable and reversible.
---

# Reliable goal completion

## Goal and scope

A successful increment should advance the checklist. Only a verified result for the full request can end the loop. In Loquat, round five verified image drawing with a mock after browser failures. The judge explicitly acknowledged outstanding work and still returned YES. Replaying that situation must keep the goal unfinished.

## Decisions and constraints

- Preserve the user's wording, relevant plan references, later direction and previous findings outside the rolling transcript. Recheck prior requirements by name. Start a replacement goal for a genuine scope change.
- Use ordinary text JSON for local providers. A successful tool reference proves that a check ran. The judge must explain what it established. A fresh reviewer must also find complete coverage.
- Continue actionable work. Pause on unavailable verification, invalid output after bounded retries or repeated identical lack of progress. Keep completion reversible and respect explicit pauses.
- Store compact decisions with the existing chat. Keep full tool transcripts in memory. Load older goals without automatically starting work.

## Relevant files

The renderer owns both goal paths in `src/chat/goal/evaluate.ts`. The managed bridge observes completed executions. The shared session normalizer in `src/state/session-schema.mjs` also serves server saves. The thread popover and evaluator drawer expose progress.

## Implementation steps

### 1. Preserve scope and history

- [x] Persist criteria and recent round summaries, including older chat compatibility.
- Changes: Extend ActiveGoalState and ensureActiveGoal. Pin requests, plan references, checklist and outstanding feedback in prompt.ts. Feed actionable gaps to the worker.
- Verify: Restore a goal through the session normalizer and build its prompt after more than 48,000 characters of tool output.

### 2. Collect usable evidence

- [x] Record successful outcomes after execution and give the evaluator its own browser runtime.
- Changes: In eval-agent.ts route only offered verification tools, propagate cancellation and runtime identity, close the runtime on every exit, and label usable evidence. Require interaction and observation for interactive UI claims.
- Verify: Exercise failed commands, bad arguments, denied calls, missing files, browser registration failure and successful navigation, interaction and observation.

### 3. Decide against the full request

- [x] Validate structured reports and independently recheck proposed passes.
- Changes: Require explicit per-item status and current evidence. Reject missing prior criteria, contradictory completion, unsupported citations and incomplete UI checks. Use a fresh tool session for the final review. Replace arbitrary turn and call floors with coverage.
- Verify: Replay the contradictory Loquat response, missing criteria, fabricated evidence, reviewer disagreement and a genuinely complete small goal.

### 4. Make continuation and recovery reliable

- [x] Ignore stale evaluations, respect pauses and offer Reopen goal.
- Changes: Guard both execution paths in evaluate.ts, cancel obsolete work, preserve the skill and prevent duplicate sends. Show requirements, round outcomes and the next action in the existing goal controls. Reopening starts fresh verification.
- Verify: Exercise stop, replacement, newer turns, reload, resume and reopen on legacy and managed chats.

### 5. Verify and document

- [x] Run focused regressions, type checking and production build checks. Update the manual and architecture notes.
- Changes: Cover the integration boundaries under test/chat and the browser runtime tests. Record environmental limits separately.
- Verify: Run the goal suites with the repository test loader, TypeScript, npm run build and npm run check:performance-budgets.

## Acceptance checklist

- [x] The Loquat verdict cannot mark the goal achieved. Outstanding work reaches the next turn.
- [x] A required browser check cannot pass on a mocked canvas alone.
- [x] A genuine complete goal passes a fresh review with successful evidence.
- [x] Paused and historical goals survive reload. A user can reopen a mistaken completion.

## Risks and open questions

A second review costs inference time only on proposed passes. A model can still misjudge coverage. Keep the evidence and rationale visible for correction. Limit stored history and avoid persisting full command output. The final review uses a fresh session on the configured evaluator model, so correlated mistakes remain possible.

## Verification record

- The saved Loquat rationale, replayed with its YES verdict, produced continuation. The rebuilt prompt contained the original request, plan reference, earlier feedback and remaining work.
- An isolated Chromium fixture exercised the evaluator twice with scripted model responses. Each pass reserved a tab, observed Save, clicked it and observed Saved. Both runtimes unregistered.
- The thread menu regression reopened an older completion, dispatched one continuation and displayed both decisions. Managed session storage round-tripped scope, checks and history.
- All 185 focused tests passed, along with the TypeScript production build, test discovery and bundle budgets. The Loquat replay used its saved rationale and local history. The live Loquat worker stayed idle.
