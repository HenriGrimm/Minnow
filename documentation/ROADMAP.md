# Minnow roadmap

Minnow develops as one full agentic development workspace: plan, build, run agents, track work, and keep knowledge without a cloud account. Depth in the build loop and tighter integration between surfaces come before breadth across new surfaces. This page describes product direction, not delivery dates. Individual engineering work is tracked in Linear and versioned plans under `documentation/plans/`.

This is the one page that talks about work not yet shipped. The manual describes only what is in the build you installed.

## Shipped

- **Code workspace** — chat beside the repo, CodeMirror, LSP, terminal, source control, browser preview, and agent undo.
- **Source Control Center** — changes, history, branches, stashes, worktrees, plus pull requests and CI through the user's own `gh` CLI.
- **Planning and delivery** — Build plans and restartable `/factory` runs with one writer, executable acceptance checks and a committed report.
- **Knowledge** — Brain, official Minnow wiki, chat retrieval, code index, and web RAG.
- **Operations** — Models, providers, routing, Scheduler, Issues, settings, diagnostics, skills, MCP, and local tool plugins.
- **Local-first foundations** — encrypted secrets, on-disk state, optional phone access (home network or anywhere), and Electron packaging.

## Active direction

| Area | Direction |
|---|---|
| Build loop | The [maintenance factory](plans/maintenance-factory.md) is deferred. |
| Agent conversations | Persistent child chats, explicit per-agent model selection, chat coordination, and integrated parent/child navigation. See the [implementation plan](plans/persistent-agent-chats.md). |
| Documentation | Keep the in-app and GitHub wikis generated from the versioned documentation source. |
| Model runtime | Improve local model setup, routing, constrained tool use, and hardware-aware recommendations. |
| Extensibility | Deepen skills, prompt packs, native tools, MCP, themes, and agent packs without closed services. |
| Accessibility | Maintain keyboard coverage, reduced motion, readable themes, and WCAG 2.1 AA contrast. |
| Fluid recordings | Send a recording as native video to models that accept video, and native audio to models that hear. Let an agent ask the user to show it something. Start a recording from anywhere with a global shortcut. Add clicks in other apps, and editor and terminal events, to the context track. |

## How priorities are chosen

1. Reliability and data safety in shipped workflows.
2. Depth in the workspace build loop.
3. Local-first operation and model compatibility.
4. Accessibility and documentation.
5. New surfaces only after existing ones are complete.

Feature requests and bug reports belong in the [GitHub issue tracker](https://github.com/HenriGrimm/Minnow/issues). Roadmap entries describe direction and do not promise a release date.
