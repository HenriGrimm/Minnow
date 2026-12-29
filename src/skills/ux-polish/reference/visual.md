# Visual craft: make the task recognizable

Look at the actual rendered page at working size. In five seconds, can you tell
whose work this is, what changed, and what to do next? Then inspect the smallest
details. Use the project's existing values first; examples are not new tokens.

## Composition before decoration

- **Staging and visual hierarchy.** Squint or blur a copy of the capture. One
  decision should survive through scale, position or contrast. If an ornament
  wins, quiet it. A comparison table may need one dominant column, not a giant
  heading. Recheck with grayscale: color alone cannot carry status.
- **Proximity, common region and rhythm.** Things close together read as related.
  Use a smaller gap inside a label/value pair than between groups. Align repeated
  edges and baselines; try whitespace before adding another nested card or line.
  In dense views keep scan paths stable across rows and while filters change.
- **Typography and optical alignment.** Use a restrained hierarchy of actual
  product type styles. Match line length to reading distance, allow text growth
  and check wrapping with real translations. Right-align comparable amounts,
  use tabular numerals for live columns, keep units visible and distinguish
  zero from unavailable. Center a triangular play mark by visual mass, not
  necessarily its bounding box. Check at normal zoom, not just in a design file.
- **Signature through specificity.** Borrow a familiar artifact of the work:
  a parcel's tracking sequence, a floor plan's outline, a receipt's aligned subtotal.
  Reuse real data and conventions. If swapping nouns would make the screen fit
  any business, refine the information hierarchy before adding illustrations.
- **Stable composition.** Reserve media dimensions and the space of pending
  results. Keep a focused action still while data arrives. Test with delayed
  images, a fallback font and a longer label; don't hide overflow to mask shifts.

Reading: [NN/g on hierarchy](https://www.nngroup.com/articles/visual-hierarchy-ux-definition/),
[layout stability](https://web.dev/articles/optimize-cls).

## Edges, light and color

| Technique | What it does and when to use it | Failure check |
| --- | --- | --- |
| Nested rounded corners | Parallel outlines share a center. For uniform circular corners use `max(0, outer radius − inset)`. Measure edge to edge: 20px outer radius, 1px border and 7px padding gives 12px on a flush child. | With unequal offsets calculate each axis separately. A detached control need not mimic the container. Don't clip focus to enforce a curve. |
| Alpha borders | A translucent ink line composites with the surface below. A decorative separator like `rgb(0 0 0 / 0.12)` stays related to several pale fills. | It's not universal: stacked layers compound, black vanishes on dark. Check the actual composite on each theme. Use a stronger semantic token for essential control boundaries. |
| OKLCH palettes | L is perceptual lightness, C chroma (color intensity), H hue angle. For a new ramp hold hue, step lightness, then reduce chroma near very light/dark ends or outside the display gamut. Compare adjacent states. | More uniform than HSL, not guaranteed equal perceived brightness or contrast. Verify rendered text and surfaces in the supported gamut, including fallbacks. Don't migrate an existing palette casually. |
| Gradient interpolation | `linear-gradient(90deg in oklch, blue, orange)` interpolates around a hue circle rather than through a possibly dull RGB midpoint. Compare with OKLab for a quieter blend, or specify a deliberate middle stop. | The hue path can introduce unwanted vivid colors. Inspect midpoint, gamut clipping and text contrast along the entire gradient. Supply a plain fallback first. No gradient without a reason. |
| Icon stroke and type weight | An icon is a neighbor to letters. At the rendered size compare its stems, optical size and visual center to the label. Choose a matching weight from the existing family. | Font weight 500 does not map to a stroke width. Check thin strokes at 1×, selected variants and disabled states. Keep hit size independent and give icon-only actions an accessible name. |
| Dark-mode depth | A shadow on black has little room to get darker. Step raised surfaces slightly lighter, using borders or restrained shadow for separation and consistent light direction. | Compare base, menu and dialog together. Distinguish elevation from selection, preserve semantic colors and text contrast. Do not invert the light palette mechanically. |
| White product shots | In multiply blending each normalized channel is multiplied by the backdrop. White acts as 1, so `mix-blend-mode: multiply` can visually remove a white rectangle on a pale tinted surface. Isolate the image group with its intended backdrop. | This is not transparency: white parts also disappear and colors darken. Compare to the original. Use a real cutout for dark themes or when accuracy matters. |

Sources: [CSS corner shaping](https://drafts.csswg.org/css-backgrounds-3/#corner-shaping),
[alpha in rgb()](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Values/color_value/rgb),
[border roles](https://www.radix-ui.com/colors/docs/palette-composition/understanding-the-scale),
[CSS Color 4](https://drafts.csswg.org/css-color-4/#ok-lab),
[linear gradients](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Values/gradient/linear-gradient),
[optical icon axes](https://developers.google.com/fonts/docs/material_symbols),
[Carbon layers](https://carbondesignsystem.com/elements/color/overview/),
[blend modes](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Values/blend-mode).

## Edges of the viewport

**Full-height sections.** On mobile, traditional `100vh` can extend behind browser
chrome. For a section that should track available height use `min-height: 100vh`
then `min-height: 100dvh`. A minimum lets longer content grow. Dynamic sizing
can move content as toolbars retract; prefer `100svh` for a stable fit with bars
visible. Test Safari, rotation, safe-area insets and a focused bottom input with
the keyboard open. Viewport units alone don't guarantee keyboard clearance.

**Carousel edge fade.** A clipped next item hints that there's more. On a
scrolling content layer only, a mask like
`mask-image: linear-gradient(90deg, transparent, black 15% 85%, transparent)`
uses alpha to reveal the middle. Scale the fade down on narrow tracks, remove
it at each reached end and omit it entirely without overflow. Respect RTL.
Keep labels, arrows and focus rings outside the fade or reveal the focused item
fully. Prefer a plain list for comparison. See motion guide for depth.

Sources: [viewport lengths](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Values/length),
[masking](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/mask),
[carousel behavior](https://www.w3.org/WAI/ARIA/apg/patterns/carousel/).
