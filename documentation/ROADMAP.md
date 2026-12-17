# Minnow roadmap

Minnow is one full agentic development workspace: plan, build, run agents, track work, and keep knowledge without a cloud account. The feature set is complete. Work now goes into hardening, cleanup, and polish of what ships, not into new surfaces. This page describes product direction, not delivery dates. Individual engineering work is tracked in versioned plans under `documentation/plans/`.

This is the one page that talks about work not yet shipped. The manual describes only what is in the build you installed.

## Shipped

- **Code workspace** — chat beside the repo, CodeMirror, LSP, terminal, source control, dev servers, and browser preview.
- **Agents** — one agent with one tool set in every chat, sub-agents, and a workspace Lead that starts, follows, and reports on other chats.
- **Source Control Center** — changes, history, branches, stashes, worktrees, plus pull requests and CI through the user's own `gh` CLI.
- **Planning and delivery** — plans and restartable `/factory` runs with one writer, executable acceptance checks, and a committed report.
- **Knowledge** — Brain, official Minnow wiki, chat retrieval, code index, and web RAG.
- **Operations** — Models, providers, routing, Automations, Issues, settings, diagnostics, skills, MCP, and plugins.
- **Local-first foundations** — encrypted secrets, on-disk state, backup and restore, optional phone access (home network or anywhere), and Electron packaging.

## Active direction

| Area | Direction |
|---|---|
| Hardening | Reliability and data safety in every shipped workflow, on Windows, macOS, and Linux. |
| Cleanup | Remove dead code, stale settings, and leftovers from retired features. |
| Polish | First-run experience, wording, keyboard coverage, and WCAG 2.1 AA contrast across every surface. |

## How priorities are chosen

1. Reliability and data safety in shipped workflows.
2. Polish of the workspace build loop.
3. Local-first operation and model compatibility.
4. Accessibility and documentation.

Feature requests and bug reports belong in the [GitHub issue tracker](https://github.com/HenriGrimm/Minnow/issues). Roadmap entries describe direction and do not promise a release date.
