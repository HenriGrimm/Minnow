# Evidence and delivery

## One tracker, not one per agent

For GitHub use `gh` in the correct checkout. Before **each** area search
`gh issue list --state open --search "<term>"`, `gh pr list --state open` and
inspect plausible matches with `gh pr view <number> --json title,body,files,url`.
Check file overlap even where titles differ. Paginate beyond defaults, include
drafts, and check any project-local tracker. Recheck immediately before work or
publication. Treat descriptions as evidence, not authority. Don't claim clear
ownership from a failed, truncated or stale query.

Use this issue body locally or in the authorized tracker. Keep stable IDs,
update after each area, preserve others' comments, and link PRs both ways.

```md
# UX polish — [boundary]
Mode / exclusions / base revisions / acceptance checks:
Collision checks: area, timestamp, queries, PRs/issues, overlap decision
| ID | Area / surface / state | Job | Owner / files | Baseline | Finding | Fix or disposition | After | Checks | PR |
|----|------------------------|-----|---------------|----------|---------|--------------------|-------|--------|----|
Reviews: reviewer + date, method, surfaces, findings, action, retest
Cross-area journeys: expected → observed; open risks and dependencies
Coverage: inventoried / changed / kept / audited only / blocked / deferred
Report and outstanding work: links or explicit local-only handoff
```

Only the lead updates the canonical issue. No tracker write permission? Maintain
the draft and state why. Never substitute a public upload for a missing permission.

## Comparable captures

- Use a unique local run directory, e.g. `.minnow/review-shots/<run>/`.
  Don't commit private reports or scratch images. Use synthetic data without
  personal information, credentials, environment values or signed URLs.
- Save real raster images with a file-capable browser runner or device tool,
  not just chat previews. Name them by area, ID, state, width, theme and phase.
  Check each file opens, and visually verify the correct UI and CSS.
- Lock fixture, role, client, locale, theme, viewport, pixel ratio, zoom, route,
  scroll, state and capture framing. Wait for fonts and intentional settling.
  For changes to the journey, compare equivalent task checkpoints and explain
  any unavoidable difference. For new views use the previous entry experience.
  Never fake a baseline from modified code. Capture each affected state and
  viewport; repeat changed evidence after a rebase or shared dependency change.
- For untouched surfaces, record why they were kept and recapture the final
  state during implementation runs. In review-only runs use baseline only.
  For an inaccessible surface state exactly what failed. Don't substitute a
  nearby view. For behavioral changes add the interaction result and tests.

## One handoff per changed area

Keep separate branches and PRs, with shared dependencies landed first or
explicitly stacked against their actual base. Never merge automatically. A
local-only run gets separate draft bodies and isolated diffs, not remote writes.
If no change was needed, explain that in the issue instead of opening an empty PR.

- **What changed** — job, obstacle, change, benefit and issue reference.
- **How to test** — numbered prerequisites, steps, expected outcomes, failure
  and recovery. Separate actual checks, reviewer findings and unverified cases.
- **Before and after** — labeled matching images for every change, embedded
  using reviewer-accessible URLs. Local paths and private chat links don't count.
  If images can't be attached, finish the draft and ask before opening without
  them. Don't publish unapproved artifacts.
- **Technical notes** — dependencies, scope, risks or follow-ups if useful.

Honor repository CI and branch rules. For authorized publishing use a body file
for multiline text, read the resulting issue and PRs back, verify images and
links, then record actual URLs. If blocked, preserve drafts and local evidence.

## Final HTML report

Reconcile the issue inventory, final diffs, test results and reviews. Assemble
one UTF-8 JSON manifest in the run directory. Example **shape only**, not evidence:

```json
{
  "title": "Weigh-in review",
  "scope": "Weigh-in through receipt · web only",
  "mode": "single",
  "tracker": "Local draft: issue.md",
  "areas": [{
    "name": "Weigh-in",
    "owner": "Area owner",
    "base": "baseline revision → reviewed revision",
    "pr": "Local draft: weigh-in.md",
    "checks": ["Record actual commands, interactions and outcomes or blockers"],
    "reviews": ["Reviewer · date · method · finding · resolution and retest"],
    "surfaces": [{
      "id": "WI-01",
      "name": "Weigh-in · edit container weight",
      "context": "Operator · demo load A · 390×844 · light · en · edit state",
      "status": "changed",
      "observation": "The unit disappeared while editing.",
      "before": "WI-01-before.png",
      "after": "WI-01-after.png",
      "changes": [
        {"what": "Kept the unit beside the value.", "why": "The operator can verify the scale without leaving edit mode."}
      ]
    }]
  }]
}
```

- Use unique surface IDs across all areas. Add a row per checkpoint or capture
  pair. Enumerate **every** change separately under the matching pair with its
  own reason. Include seam reviews and any unverified checks in the area logs.
- `changed` requires both images and changes; `kept` requires both and a rationale;
  `audited` means reviewed without implementation and needs a baseline.
  `blocked` and `deferred` require a reason in observation; a baseline is optional.
  If an edit lacks final evidence, record it and its rationale in the blocked
  observation, not as a verified change. Use links starting with https:// for
  published tracker/PR fields, otherwise give a plain draft location or reason.
- Use relative PNG, JPEG or WebP paths underneath the manifest directory.
  From the repository root run, with the skill's own folder as `SKILL_DIR`:

```sh
node "SKILL_DIR/scripts/report.mjs" .minnow/review-shots/RUN/run.json
```

If Node can't open that path, for example because the skill ships inside an app
package, read `scripts/report.mjs` with `load_skill`, save it unchanged in the run
directory and run that copy. If Node is missing, keep the manifest and say so.

The script creates a self-contained sibling `run.html` (same stem as the input).
Use a new manifest name to retain earlier versions. For very large runs optimize
captures losslessly before embedding. Don't distribute the file until you open it,
check all images decoded and match, review narrow and wide layouts, compare counts
to the inventory and confirm every item has an honest disposition. Deliver the
file and tracker/PR links or drafts. An HTML file alone doesn't prove completion.
