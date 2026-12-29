---
name: ux-polish
label: UX Polish
description: >-
  Take a working app from good to distinctive, production-ready UX through real
  workflow review, implementation and matched before/after evidence. Use for UX
  polish of a whole app, a feature, a flow or named pages, alone or with an
  explicitly requested team of agents. Produces a tracking ledger, a pull
  request handoff per area and an HTML report.
argument-hint: "[mode=single|swarm] [scope=app|areas:…|pages:…] [delivery=local|github]"
---

# UX polish

Improve the work someone came to do. Make the result unmistakably this product.
A clean, unchanged surface is a valid outcome. A catalogue of effects is not.

**Skill files.** The guides in `reference/` and the script in `scripts/` sit next
to this file, not in the project you are polishing. In Minnow, read them with
`load_skill`, using id `ux-polish` and the relative path as `reference`.

## Start a run

Accept plain language or these named options (instructions, not a CLI):

- `mode=single` (default): do every step yourself, one area at a time. Never delegate.
  `mode=swarm` (also “team”): the user explicitly requests delegation; follow host
  limits. If unavailable, say so and use the same plan serially unless a team is required.
- `scope=app`: inventory the whole product, including every
  supported client. `scope=areas:…` names modules, features or journeys.
  `scope=pages:…` names routes or screens. Combine named targets, count overlaps
  once, and honor exclusions. Infer explicit targets from the request. If unclear,
  ask for the boundary rather than assuming app-wide permission.
- `delivery=local` (default): implement, test, prepare one issue draft and a PR
  draft per changed area, and generate the report. `delivery=github` requests
  creating/updating the tracker and opening one PR per changed area, including
  publishing the necessary feature branches. Respect finer limits (e.g. issue only),
  repository rules and actual permissions. No merge, deploy or push to the default
  branch. A review-only request overrides edits and PRs: record observations and
  baseline captures, not imagined afters.

Examples:

- `/ux-polish mode=single scope=pages:"Order list, order detail" delivery=local`
- `/ux-polish mode=swarm scope=areas:"Checkout, Returns" delivery=github`
- `/ux-polish mode=swarm scope=app delivery=local; exclude native`

Restate the resolved mode, boundary, exclusions, outputs and permissions briefly.
Read [the evidence protocol](reference/evidence.md) before starting. Keep a single
ledger from the first inventory through handoff; use it to resume interrupted runs.

## Plan before touching a surface

1. Read repository rules, product and design guides, shared components and existing
   tests. Start with `AGENTS.md`, `PRODUCT.md`, `DESIGN.md` and the UI library's own
   documentation, where the project has them. Use the real shell, tokens, component
   names, translations and UI library, not page-local copies. Check the native guide for
   native scope. Never port CSS recipes blindly to native.
2. Map navigation **and** route definitions, gated features, deep links, menus,
   tabs, inline editors, pickers, overlays and alternate entries against the
   requested boundary. Give each surface/state a stable ID. Trace each job from
   entry through decision, action, result, recovery and return. Include handoffs
   between areas; check neighboring destinations without expanding edit scope.
   Record missing access or fixtures as gaps, never as coverage.
3. **Before starting each area**, check current open PRs and issues by domain,
   route, component and changed paths, plus local changes and in-flight assignments.
   Record when, what and links. Reuse a matching tracker. Defer overlapping work
   or agree ownership first. If lookup fails, mark collision check blocked and
   keep that area read-only. Recheck immediately before editing and publishing.
4. Create or update one tracking issue (or local draft). Group by coherent jobs,
   not arbitrary file counts. Assign every area a single owner, file boundary,
   baseline revision, success check and review plan. Shared primitives have one
   owner; sequence dependent work against a stable base and recapture if it moves.
   Don't change shared behavior beyond scope just to fix one page.

## Coordinate

Single: complete the same area checklist and do a separate, explicitly labeled
self-review after implementation. Keep area diffs separable.

Swarm: the lead owns the inventory, common design decisions, tracker, publication,
cross-area review and final report. Dispatch one agent per independent area in
bounded waves. Use isolated branches/worktrees from the agreed base, distinct ports,
synthetic fixtures and capture directories. Worktrees may share databases: serialize
conflicting writes. Give each agent the skill path or contents, relevant guides,
scope IDs, allowed files, dependencies, exclusions, collision results, verification
commands and return format. Require agents to repeat the collision check, complete
the loop below and return their branch/diff, ledger rows, accessible image paths,
tests, remaining risks and adjacent inconsistencies. No nested delegation or
independent publishing. Resolve shared changes centrally; do not overwrite another
agent's work. Collect the actual artifacts, not just summaries, before teardown.

## Area loop

1. **See it first.** Run the actual app with safe representative data. Verify
   global and component CSS, fonts, assets and real data state before judging or
   saving evidence. If unstyled, repair the preview or mark blocked. For native,
   use a device or simulator. Capture **all baselines before editing** or use an
   untouched matching base checkout. Inspect each image and walk each flow yourself.
2. **Diagnose.** Write “As [role], I need [result]. At [step], [observed friction]
   causes [consequence]. I'll know it's better when [observable check].”
   Distinguish observed behavior from a hypothesis. Fix lost work, access barriers
   and unclear outcomes before hierarchy, legibility, consistency and delight.
3. **Art-direct.** Name the one decision the eye should find first, what should
   recede, one recognizable product detail to keep and a moment worth refining.
   Compare two plausible treatments, including subtraction. Prefer the one that
   clarifies the job with less effort. For example, in a warehouse
   weigh-in, keep the selected item, unit and net weight together while correcting
   the container weight. A generic hero, new KPI cards or a bouncing total won't
   prevent a unit mistake.
4. **Implement selectively.** Use [visual craft](reference/visual.md) for layout,
   color and detail, [interaction design](reference/interaction.md) for decisions,
   input and resilience, and [motion](reference/motion.md) for feedback and
   gestures. These are techniques, not quotas. Follow stricter product rules.
   Preserve domain math, permissions, contracts and established navigation. Add
   regression tests for changed behavior.
5. **Prove it.** Replay the same steps and capture matched afters. Exercise
   keyboard, pointer, touch where supported, narrow and wide layouts, themes,
   zoom, reduced motion, assistive semantics, long localized content, empty,
   loading, populated, invalid, slow, failed, retry, read-only and success states
   as applicable. Run affected tests and required CI/build checks. Record actual
   outcomes and explicit gaps; screenshots alone do not verify behavior or motion.
   Repair regressions and repeat affected checks. Retain an improvement only if it
   passes its success check and keeps the rest of the workflow intact.

## Close the loop

Review area seams on the combined result: follow a real record through adjacent
jobs and back. Compare units, language, density, focus, feedback, interaction cost
and shared controls. Check changes against the original inventory and each diff.
Record reviewer, method, findings, resolution and retest; never invent approval.

Follow the evidence protocol for one PR per changed area, issue updates and the
offline report via [report.mjs](scripts/report.mjs). Verify every link and image.
Finish with report location, issue and PR links or drafts, coverage by status,
checks run, unverified items and blockers. Do not call a sampled or blocked run
complete. Stop when the agreed checks pass, not when every technique is used.
