# Motion that explains the interface

First describe the state change without animation. What moved, why, and where
can someone act next? If the still result is unclear, fix it first. Pick one
cue that teaches continuity, confirms a result or helps direct manipulation.
The following are design adaptations, not requirements or package suggestions.

**Project rules first.** Read what the project's design guide says about motion
and reuse its motion components, duration tokens and shared loading state. With
no guide, a calm starting point is about 120ms for a press, 180ms for a state
change and 280ms for a panel. In a work tool, avoid first-load flourishes,
confetti and decorative loops, and give actions people repeat all day color
feedback instead of movement.

## Twelve animation principles translated to UI

The [classic principles](https://en.wikipedia.org/wiki/Twelve_basic_principles_of_animation)
come from character animation. Translate their intent, not the spectacle.

| Principle | What an agent should try | Limit |
| --- | --- | --- |
| Squash and stretch | Suggest weight by briefly compressing a dropped object vertically as it lands, widening slightly to conserve apparent volume. A small stretch follows travel direction in flight. | Keep text, layout and clickable geometry stable; animate a decorative proxy. |
| Anticipation / wind-up | A short opposite move prepares the eye for a larger one. A pressed tile compresses under the finger before lifting into a drag. | Use the existing press interval. Never delay the command to play a prelude. |
| Staging the focus | Let the changed item lead through placement, contrast and still surroundings. Dim irrelevant content behind a true modal. | Don't dim reference material needed for the task or use a scrim as a substitute for focus control. |
| Pose to pose vs straight ahead | Define meaningful start, intermediate and end poses; let the browser interpolate. For live dragging derive each pose directly from pointer input instead. | A canceled or reversed transition must continue from the current pose, not jump to frame one. |
| Follow-through and overlap | A secondary piece starts or settles a beat later, giving connected parts believable inertia. A dragged thumbnail's shadow settles after drop. | The main object and next action are ready immediately; don't cascade every row. |
| Slow in and slow out | Vary speed to convey acceleration and braking. Ease out for responsive entry, ease in for a short exit, ease both ends for repositioning. | Direct tracking stays 1:1; linear motion is appropriate for truthful constant progress. |
| Arcs | A shallow curved path can connect a source to a remote destination, like an item entering a collection. | Rows, drawers, sliders and other constrained controls should follow their axis. Avoid long flights across content. |
| Secondary action | A supporting detail reinforces the primary event, e.g. a count updates at the destination of a transfer. | It should clarify the same outcome, not demand separate attention. |
| Snappy timing | Duration communicates distance and weight. Start short for tiny changes, allow more time for spatial orientation. Consider the total including stagger and delays. | Under 300ms is a useful UI budget, not a universal law. Use product tokens. Never gate input on completion. |
| Exaggerated feedback | Amplify an otherwise missed real change with one brief emphasis, like a selected outline becoming stronger on drop. | Do not imply success, urgency or progress that hasn't happened, or flash repeatedly. |
| Solid drawing / 3D | Maintain plausible volume with consistent anchors, overlap, perspective and light. A lifted card should cast a shadow on the layer it left. | No need for literal 3D; preserve legible text, predictable stacking and sharp edges. |
| Overall appeal | A recognizable silhouette, rhythm and response give a product character. Echo one motif from its domain in a meaningful moment. | Play it repeatedly, then remove it. If clarity, identity and feedback survive unchanged, omit the effect. |

See [duration research and guidance](https://www.nngroup.com/articles/animation-duration/)
and [frequency of use](https://emilkowal.ski/ui/you-dont-need-animations).

## Recipes by user need

**I need to see what changed.**

- **Number odometer.** Align digit places and roll only changed columns to their
  final values. Reserve width, format locale, sign, currency and decimals correctly.
  Handle carries and decreases. Expose one accurate accessible value, never each
  intermediate frame. Snap rapid, sensitive or reduced-motion updates.
  [Digit motion example](https://number-flow.barvian.me/)
- **Text decode.** A decorative layer briefly scrambles glyphs then resolves into
  an already stable headline. Reserve final dimensions, hide the duplicate from
  assistive tech and never scramble real copy. Only for optional expressive
  storytelling in products that permit it, never for tasks, loading or
  repeated navigation. [Visual example](https://www.reactbits.dev/text-animations/decrypted-text)
- **Icon swap / blur crossfade.** Layer both glyphs in a fixed box. Fade the old
  out while the new enters sharp; a tiny outgoing blur (try 2–4px) softens a harsh
  silhouette change. Update the name/state immediately. If muddy or expensive,
  drop the blur. [CSS blur](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Values/filter-function/blur)
- **Checkmark draw.** On confirmed completion, trace a ring then the tick by
  reducing an SVG stroke's dash offset from path length to zero with a matching
  dash array. Pair with persistent status text. Never turn a
  pending save into a success. [Stroke offsets](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/stroke-dashoffset)
- **Pulse to confirm.** A single local tint or outline fades to rest on the
  affected row. Useful when the result appears away from the
  trigger. Keep a non-color status cue. Choose this OR a drawn tick, not a show.

**I need to manipulate something.**

- **Drag lift.** Raise the picked item above siblings with a small scale/shadow
  and leave a stable placeholder. Part neighbors to preview the exact insertion.
  Keep the grab point, scroll near edges, restore on cancel and confirm final
  position. Offer Move up/down or Move to… controls.
- **Swipe actions.** After clear horizontal intent, slide the row to reveal
  labeled controls underneath. Let the action fill stretch, not its icon or hit
  target. Preserve vertical scrolling and zoom. Cancel below threshold, respect
  RTL, and never make a hidden swipe the only route.
  [Swipe pitfalls](https://www.nngroup.com/articles/contextual-swipe/),
  [touch defaults](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/touch-action).
- **Rubber band past the edge.** Track directly inside valid bounds. Beyond an
  edge, show diminishing extra travel: for positive overshoot d and visual cap k,
  display k·d/(k+d) beyond the edge. Keep the real value clamped; settle to the
  limit on release or cancel. Don't compete with native overscroll or Back.
  [Damping in practice](https://emilkowal.ski/ui/building-a-drawer-component)
- **Delete collapse.** Preserve context while a removed row fades and remaining
  rows close the gap. Use stable IDs. For list movement consider
  [FLIP](https://aerotwist.com/blog/flip-your-animations/): measure first and last
  positions, invert the displacement with a transform, then animate to identity.
  Remove stale controls from interaction, move focus logically and restore on
  failure. Don't animate every row's height.

**I need to inspect a group or concentrate.**

- **Avatar fan-out.** [Overlapping faces](https://mui.com/material-ui/react-avatar/)
  convey a group compactly. On hover or focus, separate them within a reserved
  region, leaving the trigger stable. Offer a tap/click list with names and
  overflow count. Do not make overlapping slivers individual tiny targets.
- **Toast stack.** Compress older notices behind the newest; expand on focus,
  hover or explicit tap, pause dismissal during interaction and maintain logical
  reading order. Use the project's own toasts. Deduplicate repeats. Announce each
  real result once, retain important errors inline and never hide the only
  recovery path in a timer. [Stack mechanics](https://emilkowal.ski/ui/building-a-toast-component)
- **Carousel depth.** Keep the active item crisp. Scale or soften decorative
  edges of neighbors to signal position, never blur readable or interactive
  content. Combine with an edge fade only if needed. Provide labeled controls,
  position and keyboard access. Prefer manual advancement; pause any permitted
  auto-rotation on focus/hover and offer Stop. [Carousel pattern](https://www.w3.org/WAI/ARIA/apg/patterns/carousel/)
- **Darken background.** For a blocking decision, use the shared modal with a
  scrim, meaningful title, inert background, initial focus, contained tab order,
  safe dismissal and focus restoration. For nonmodal changes, leave surroundings
  usable and emphasize the affected region locally. [Modal pattern](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)

## Motion acceptance test

Exercise normal **and** [reduced motion](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@media/prefers-reduced-motion)
or native equivalent. Remove nonessential travel, zoom, parallax, rolling and
spring effects; preserve immediate state, status, position and focus. Never
depend on an animation-end event for correctness. Test rapid repeats, reversals,
interruption, cancellation and slow devices. Prefer transform and opacity;
[profile paint and dropped frames](https://web.dev/articles/animations-guide)
before keeping blur or shadow effects. Record the trigger, observed sequence,
duration, interaction during motion and static fallback. A screenshot only
documents an endpoint.
