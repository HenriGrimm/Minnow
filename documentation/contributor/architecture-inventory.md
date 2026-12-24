# Architecture inventory

Generated from the tool catalog, app and mode registries, and shipped skill manifest.
Run `npm run architecture:generate` after changing a registry; CI checks drift with
`npm run architecture:check`. Do not edit the inventory by hand.

| Inventory | Current registry |
| --- | --- |
| Built-in tools | 118 (0 app-gated) |
| Released apps | 7: Code, Source Control, Models, Brain, Automations, Issues, Settings |
| Hidden apps | 0:  |
| Available modes | 5: General, Build, Plan, Debug, Onboarding |
| Composer modes | 0:  |
| Bundled skills | 34: antislop, ask, ask-user, browser-automation, build-plugin, caveman, clerk-cli, code-review, create-pr, customer-test, debug, debug-error, docs-update, explain-code, factory, fix-ci, fly-cli, frontend-design, git-setup, git-commit, impeccable, kickoff, lead, onboarding, page-review, partymode, plan, plan-work, refactor-safe, security-review, supabase-cli, ui-designer, ux-polish, write-tests |

Hidden apps remain in the codebase; they are omitted from shipped navigation and launches.
Persisted legacy mode IDs are normalized separately from the available mode list.
