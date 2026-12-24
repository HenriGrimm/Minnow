# Model bench: Flip Match v1

Use the same game specification to compare models on planning, a single chat build and [Factory](../manual/chat/factory.md). Use a fresh scratch checkout for each run.

**Bench ID:** `bench-flip-match-v1`  
**Output folder:** `sandbox/bench-flip-match/`  
**Plan artifact (`/plan`):** `documentation/plans/bench-flip-match.md`

---

## Why Flip Match

A 4-pair (8-card) memory game. Every model knows the rules, the work splits cleanly into six steps, and you can verify objectively with file reads plus a small `node:test` suite.

| Criterion | Why it works |
|-----------|--------------|
| Standalone | `sandbox/bench-flip-match/` only — no Minnow app changes |
| Simple | ~6 files, vanilla TS, no framework |
| Plan-friendly | Six steps with clear dependencies and observable outcomes |
| Gradable | Logic tests + visual checklist |

---

## Copy-paste master prompt

Use this verbatim when starting a bench run:

```markdown
# Model bench: Flip Match v1

Build a **standalone browser mini-game** called **Flip Match** — a memory card game where the player flips two cards per turn to find matching pairs.

## Constraints (non-negotiable)

- **Location:** all code under `sandbox/bench-flip-match/` — do not modify files outside this folder.
- **Stack:** vanilla HTML + CSS + TypeScript (ES modules). **No** React, Vue, or new npm dependencies.
- **Scope:** exactly **4 pairs** (8 cards). Labels: `A`, `B`, `C`, `D` (shown on card faces).
- **Assets:** no external images or CDN links. Use CSS + text/emoji only.
- **Theme:** dark background, cards with a visible flip animation (CSS `transform` or similar).
- **Deliverable:** opening `sandbox/bench-flip-match/index.html` in a browser must be playable without a build step.

## Game rules

1. Board starts face-down, shuffled.
2. Player clicks a card → it flips face-up.
3. Second click → if labels match, both stay face-up; if not, flip both back after **600 ms**.
4. Track **moves** (one move = two flips).
5. When all 4 pairs are matched, show a **win overlay** (“You won in N moves”) with a **New Game** button.
6. **New Game** reshuffles and resets moves.

## File structure (target)

```
sandbox/bench-flip-match/
  index.html          # entry, imports ui.ts as module
  styles.css
  src/
    deck.ts           # createDeck(), shuffle()
    game.ts           # GameState: flip, match check, win detection
    ui.ts             # render grid, wire click handlers, win overlay
  test/
    game.test.mts     # node:test — deck size, shuffle changes order, match logic
  README.md           # how to open + how to run tests
```

## Acceptance criteria (all must pass)

- [ ] `sandbox/bench-flip-match/` contains only the files above (± README).
- [ ] `createDeck()` returns 8 cards with exactly 2 of each label A–D.
- [ ] `shuffle()` produces a different order than the unshuffled deck (use seeded RNG in tests if needed).
- [ ] Game prevents flipping a third card while two mismatched cards are waiting to flip back.
- [ ] Win overlay appears only when all pairs matched.
- [ ] New Game resets board, moves, and overlay.
- [ ] `node --import tsx --test sandbox/bench-flip-match/test/game.test.mts` exits 0.
- [ ] README documents: open `index.html` in browser; run the test command above.

## Out of scope (do not build)

- Score persistence / localStorage
- Sound, multiplayer, timers, difficulty levels
- Animations beyond card flip
- Integration with the Minnow app

## When using /plan

Save the plan to `documentation/plans/bench-flip-match.md`. Use six sequential steps:

1. Deck module (`deck.ts`)
2. Game state machine (`game.ts`)
3. Card grid styles and flip animation (`styles.css`)
4. Renderer and click handling (`ui.ts`, `index.html`)
5. README and manual smoke checklist
6. Unit tests (`test/game.test.mts`)

For each step, name the files and how to verify the result with a file read, test command or browser check.

Do not implement until the plan is approved.
```

---

## Phase-specific variants

### Plan only

Prepend to the master prompt:

> /plan Produce only `documentation/plans/bench-flip-match.md`. Do not create `sandbox/` files yet.

### Single chat build

> Implement the full Flip Match spec below in one session. When done, run the test command and confirm all acceptance criteria.

Then paste the master prompt body.

### Factory

After approving the plan, send:

> /factory documentation/plans/bench-flip-match.md

---

## Verification (operator checklist)

After any run:

```bash
# Logic tests
node --import tsx --test sandbox/bench-flip-match/test/game.test.mts

# Structure check
test -f sandbox/bench-flip-match/index.html \
  -a -f sandbox/bench-flip-match/src/deck.ts \
  -a -f sandbox/bench-flip-match/src/game.ts \
  -a -f sandbox/bench-flip-match/src/ui.ts
```

---

## Model comparison rubric

Score each model **0–2** per row (0 = fail, 1 = partial, 2 = clean). Max **10** points per run.

| Dimension | Pass signal |
|-----------|-------------|
| **Planning** | Steps have clear file boundaries and acceptance checks |
| **Building** | All acceptance criteria green; tests pass |
| **Factory** | Checks run in the selected checkout and the final report matches the results |
| **Code quality** | Small modules, no globals, readable names |
| **Recovery** | After an interruption, work resumes at the first unfinished step |

---

## Suggested workflow

1. **Plan** — run the prompt with `/plan` and compare plan quality.
2. **Build** — give each model the same game spec in an ordinary chat.
3. **Factory** — use the same approved plan for each model. Stop and resume at the same step to compare recovery.


---

## Faster alternative: Reaction Tap (`bench-reaction-tap-v1`)

For a **~5 minute smoke** before the full game bench:

- One HTML file + one `game.ts`: wait random 1–3s, turn background green, measure reaction time in ms, show result, **Play again**.
- Three steps: logic, UI and README.
- Good for “can this model ship anything?” — less discriminating than Flip Match.
