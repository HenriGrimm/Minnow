---
name: impeccable
description: Design, critique, audit, and refine the active project's interface using PRODUCT.md, DESIGN.md, and .impeccable/design.json. Use for new screens, redesigns, polish, layout, typography, color and motion. Not for backend-only tasks.
disable-model-invocation: false
---

# Impeccable (in Minnow)

Design and iterate **the active project's** interface. The project's own `PRODUCT.md` and `DESIGN.md` are the source of truth for its users, register, tone and visual system; never import another product's look (Minnow's included) into it.

**Skill files** are installed at `{{skill_dir}}` (`reference/`, `scripts/`). Read and run them from there — never search the workspace or the Minnow app bundle (`app.asar`) for them. The full Impeccable design guide follows this section; its setup steps and rules apply.

## Context

Call `load_impeccable_context` once per session (fallback: `node src/skills/impeccable/scripts/minnow-context.mjs` from the workspace root; set `IMPECCABLE_CONTEXT_DIR` for a monorepo sub-app). It returns `PRODUCT.md`, `DESIGN.md` and, when present, `.impeccable/design.json` (`hasDesignJson`). Edit the project's existing tokens instead of hard-coding colors in components.

## New project or empty workspace

When there is no `PRODUCT.md` and the user asked you to design and build, do not stop for the init interview. Decide the direction before writing UI code:

1. Infer the init answers (users, register, purpose, personality, anti-references) from the request and write `PRODUCT.md`.
2. Read the register reference (`reference/product.md` for app UI, `reference/brand.md` for marketing) and run `scripts/palette.mjs` for the seed color.
3. Write `DESIGN.md`: palette with checked contrast (body ≥ 4.5:1, secondary text included), type pairing and scale, spacing, components, motion.
4. Build against it, then screenshot every page you made and fix what reads poorly.

Ask the user only for facts you cannot infer.

## Commands

For agent-selected workflows, call `load_skill` with `id: "impeccable"` and `reference: "reference/<cmd>.md"`, then follow that guide. For `craft`, also load `reference/shape.md` first. `teach` is an alias for `init`. A user can type `/impeccable <cmd>` to inject the same reference.

| Sub-command | Reference |
|-------------|-----------|
| `audit`, `critique` | `reference/audit.md`, `reference/critique.md` |
| `shape`, `craft`, `polish` | `reference/shape.md`, `reference/craft.md`, `reference/polish.md` |
| `init`, `document`, `extract` | `reference/init.md`, `reference/document.md`, `reference/extract.md` |
| `live` | `reference/live.md` (needs a dev server with HMR) |

Do **not** use `npx impeccable init` or other harness commands through a CLI.

## Tools

- **`load_impeccable_context`** — the project's PRODUCT.md, DESIGN.md and optional `.impeccable/design.json`.
- **`run_impeccable`** — spawnable commands only: **`detect`** (anti-pattern scan; omit `target` to scan `src/ui`, `src/styles` and `index.html` when they exist, or pass a file or folder; never a URL; exit code 2 means findings, not failure) and **`live`**. Harness commands (`init`, `shape`, `craft`, …) are not valid here.
- Browser tools for visual QA: open each changed page, screenshot it, fix and re-check.

## Maintenance

- Upstream `reference/` + `scripts/` sync: `npm run impeccable:sync`; update upstream: `npm run impeccable:update`.
- Minnow copies this skill into `~/.minnow/skills/impeccable/` (rewriting repo-relative skill paths to that directory) and refreshes it when the shipped copy changes. Edits to the installed `SKILL.md` survive refreshes; `reference/` and `scripts/` are replaced.
