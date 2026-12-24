# Interaction design: reason about the job

These models suggest questions, not pass/fail laws. Trace a novice's first
attempt and an expert's tenth repetition. Record missteps, backtracking, waiting,
focus loss and places where someone must remember a value from another view.
Do not claim user research or time savings from an agent walkthrough.

## From principle to experiment

- **[Fitts’s law](https://lawsofux.com/fittss-law/).** Acquiring a target
  generally takes longer with more distance and less width along the approach.
  Put a frequent action near its point of use. Try acquiring it from the prior
  control with a thumb and a pointer. Keep destructive neighbors safely apart.
- **Bigger hit areas.** A 16px glyph can sit in a much larger real button. Prefer
  padding and a minimum size over invisible overlaps. Make checkbox labels
  clickable. Inspect actual hit boxes, focus outlines and the gaps between
  adjacent rows; try the edges, not just centers.
- **[Hick–Hyman law](https://lawsofux.com/hicks-law/).** Uncertainty among
  choices costs time, especially for unfamiliar, equally plausible alternatives.
  Lead with the likely next step, group related alternatives and name outcomes.
  Search, familiarity and frequency matter; forcing experts through more screens
  to show fewer items can be slower.
- **[Miller’s law](https://lawsofux.com/millers-law/).** The historical “7 ± 2”
  is not a menu limit or universal capacity. Reduce recall: chunk related
  information, keep the current entity and subtotal visible across steps and
  show a review summary. Can someone resume after interruption without memorizing
  an ID? See [cognitive load](https://www.nngroup.com/articles/minimize-cognitive-load/).
- **[Doherty threshold](https://lawsofux.com/doherty-threshold/).** Roughly
  400ms is a historical observation about interactive pace, not a deadline for
  all operations. Acknowledge input immediately, show meaningful progress for
  real waits, and distinguish pending from saved. Never fake success. Measure
  interaction to next paint separately from completion; good [field INP](https://web.dev/articles/inp)
  is ≤200ms at the 75th percentile, not a claim from one local click.
- **[Postel’s law](https://lawsofux.com/postels-law/).** Accept harmless input
  variation, produce predictable output. Trim incidental whitespace and accept
  pasted formatting where unambiguous. Preview normalized values; ask rather
  than guessing at 1,200, dates, units or irreversible effects. Retain raw input
  on error; never relax validation, security or accounting rules.
- **[Jakob’s law](https://lawsofux.com/jakobs-law/).** People transfer expectations
  from familiar tools. Preserve platform conventions for Back, Escape, keyboard
  shortcuts, search and disclosure. Keep terms identical across handoffs. Be
  original in the information and craft, not in how to close a dialog.
- **Frequency of use.** Novel feedback becomes repeated friction. Keep frequent
  targets still and visible; offer fast keyboard paths where appropriate. Try
  five rapid repeats and an immediate reversal: no queued effects, duplicate
  saves or lost focus. [Purpose and frequency](https://emilkowal.ski/ui/you-dont-need-animations).

## Additional high-return techniques

1. **Progressive disclosure.** Keep the primary path and consequential defaults
   visible. Defer genuinely rare options behind a named affordance; summarize
   active hidden filters. Test whether users can discover, inspect and clear
   them. [NN/g](https://www.nngroup.com/articles/progressive-disclosure/)
2. **Recognition and information scent.** Predict a destination from its label
   alone. Use verbs and nouns from the job, persistent labels and examples with
   units. Show current location, active scope and next step. Restore filters,
   scroll position, selection and focus on return.
3. **Prevent and recover.** Show consequences before an irreversible commitment.
   Offer undo only if the system can actually reverse it. On failure keep inputs,
   identify the field and remedy, and provide a safe retry. Test timeout,
   double-submit, stale data and denied access with synthetic fixtures.
4. **Honest states.** Distinguish first use, no matches, no permission, offline,
   stale data and failure. Pair each with an appropriate next action, not a
   generic empty illustration. Preserve useful previous results while refreshing
   if clearly labeled. Announce meaningful updates without stealing focus.
5. **Direct manipulation with an equivalent path.** A drag, swipe or hover can
   accelerate, never gate a task. Supply a visible single-pointer alternative
   and keyboard operation. Check cancellation, scrolling and accidental touches.

Basis: [Nielsen's usability heuristics](https://www.nngroup.com/articles/ten-usability-heuristics/).
Use the following as spot checks, not a conformance certification.

## Accessibility floor for web work

- [WCAG 2.2](https://www.w3.org/TR/WCAG22/) AA: normal text ≥4.5:1, large
  text ≥3:1 (18pt regular or 14pt bold and up), necessary control/state cues
  and meaningful graphics ≥3:1 against adjacent colors where applicable
  (1.4.3, 1.4.11). Measure composited states. Add words, shape or symbols
  alongside color. Check high contrast/forced colors.
- 2.5.8 AA: targets at least 24×24 CSS px **or** a documented exception,
  including sufficient spacing under the criterion's 24px circle test. Aim
  for 44×44 or larger for touch where possible (enhanced 2.5.5, AAA).
  Follow platform guidance for native units. Verify non-drag alternatives (2.5.7).
- Tab and Shift+Tab through the job. Verify logical order, visible focus not
  hidden by sticky UI, correct names/roles/states, keyboard activation and
  status announcements (2.1.1, 2.4.3, 2.4.7, 2.4.11, 4.1.2, 4.1.3).
  Inspect the accessibility tree; do not describe that as a screen-reader test.
- At 200% text size and a 320 CSS px wide reflow check, preserve content,
  actions and labels without two-axis page scrolling (1.4.4, 1.4.10).
  Contain genuinely spatial content like maps or wide data tables locally.
  Test magnification, long translations, orientation and virtual keyboard.
