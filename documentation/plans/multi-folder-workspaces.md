# Multi-folder workspaces

**Date:** 2026-12-14
**Status:** Built (2026-12-14), all phases 0–7, uncommitted when written. Differences from this plan: `memory_save` and `issue_add` always carry the optional `folder` field (keeps the tool list fixed); batch issue runs and quick capture use the main folder only; no feature flag.
**Screens:** [`multi-folder-workspaces.html`](multi-folder-workspaces.html)
**Builds on:** [`multi-repo-workspaces.md`](multi-repo-workspaces.md), which covers several repos *inside one* folder and ruled out folders from different places. This plan lifts that limit.

## Goal

A workspace holds any number of folders from anywhere on disk. Agents, files, search, terminal, Source Control, Issues, Brain, worktrees and automations all cover every folder. A workspace with one folder looks and behaves exactly as it does today.

## The model

A workspace has one **main folder** and any number of **added folders**, plus a name of its own.

- **The main folder is the workspace's identity.** Its path stays the key that chats, config maps, windows and automations already use, so there is no migration. It is where chats and terminals start, where plans are saved, and whose issue prefix new issues get.
- **Added folders are full members.** Agents can read, edit, search and run commands in them without extra prompts beyond the permission level.
- **What belongs to a folder stays with that folder.** Issues, memories, the code index, dev servers and saved commands keep their current owner. The workspace shows the union. Adding a folder therefore rewrites nothing, and removing it is an exact reverse.
- **The same folder can be in several workspaces,** and can still be opened as a workspace by itself.

### Why not the alternatives

| Alternative | Why not |
|---|---|
| Workspace id with no main folder | At least five path-key formats and dozens of stores would need migrating at once. A missed store hides data silently. `project-move.js` already has about ten such gaps for a simple rename. |
| A virtual parent folder with links to each real folder | Boundary checks resolve real paths, so links land outside the root. Git, ripgrep and language servers also treat links differently. |
| Join the folders' data on add | Issue repo ids are relative to their workspace. Rewriting them can point API's `#12` at web's `#12`, and a later split could not tell them apart. |

ChatGPT's desktop app reportedly uses the same primary-plus-secondary model, according to [a third-party write-up](https://codex.danielvaughan.com/2026/07/24/codex-multi-folder-projects-primary-folder-writable-roots-cross-repo-workspace-configuration/).

### Stored record

New file `~/.minnow/workspaces.json`, written only once a workspace has a custom name or an added folder. No record means a plain single-folder workspace.

```jsonc
{
  "version": 1,
  "workspaces": {
    "<normalizeWorkspacePathKey(main)>": {
      "main": "C:\\Projects\\fieldnotes-web",
      "name": "Fieldnotes",
      "folders": [{ "id": "api", "path": "D:\\work\\fieldnotes-api", "addedAt": 0 }],
      "removed": [{ "id": "mobile", "path": "D:\\work\\fieldnotes-mobile" }]
    }
  }
}
```

- `id` is derived from the folder name, unique in the workspace and permanent. A display `name` can change without touching stored references.
- `removed` keeps ids, so adding the same path again restores old issue targets.
- It needs a serialized-write entry in `server/config/store.js` and a row in the `settings` category of `server/backup/catalog.js`. Paths missing after a restore show as Not found.

### Naming things across folders

| Thing | Main folder | Added folder |
|---|---|---|
| Path shown to people | `src/a.ts` | `api › src/a.ts` |
| Path in agent tool output | relative, as today | absolute |
| Path accepted from agents | relative or absolute | absolute, or `@api/src/a.ts` |
| Stored repo id | `.`, `backend` (unchanged) | `@api`, `@api/services/auth` |
| Editor tab key | relative, as today | absolute, as second checkouts already do |

A bare relative path always means the main folder. It never falls through to another folder, because the same `src/index.ts` in two folders must not become an edit to the wrong file. A real file called `@api/…` in the main folder wins over the alias, and folder ids are chosen to avoid existing repo ids.

## Decisions

1. **Chats stay in the workspace they started in.** Adding api does not pull in its old chats, because those chats can't see web. The add dialog says how many there are.
2. **Issues show together and keep their numbers.** New issues use the main folder's prefix unless the user picks another folder.
3. **Memory reads cover every folder.** Saves go to the main folder's project by default. A `folder` argument stores a fact with the folder it is about.
4. **`AGENTS.md` and similar files load from every folder,** labelled with the folder they apply to. The main folder gets its share of the 48k budget first.
5. **Only a person can add a folder.** When an agent reaches outside the workspace, the approval card offers "Add … to workspace". No tool can do it, including under Full access.
6. **One branch name across repositories** in a worktree chat, as mirrored worktrees do today.
7. **No hard limit on folders.** Indexes, language servers and Git polling start only when a folder is used.

## UX

The mockups show each of these. Copy follows the existing plain style.

**Workspace menu.** Folders sit above recents, each with branch, path and a ⋯ menu: Rename, New terminal here, Open as its own workspace, Show in Explorer, Make main folder, Remove from workspace. The sidebar button shows the workspace name and "3 folders". Recents and the welcome page show the name and folder count, and their filter matches any folder's path.

**Adding.** From the menu, the file tree's "Add folder…", the command palette, an approval card, or by dropping a folder on the tree. The dialog lists what comes along: repository, issues, memories, chats that stay behind, and instruction files. The picker allows several folders at once.

**Refusals**, each with a reason and a next step:
- already in the workspace, or inside a folder that is
- contains a folder you already have (offers to replace it)
- a drive root, Minnow's data folder, or a Minnow-managed worktree

**Removing.** Confirms only when running chats or servers use the folder. Nothing on disk changes, and the toast has Undo. Open tabs with unsaved edits are offered for saving first.

**Missing folder.** It shows Not found with Locate… and Remove, and everything else keeps working. If the main folder is missing, the welcome row offers Locate… instead of being disabled.

**Files.** One tree with a section per folder. Search covers all of them and groups results by folder. With one folder there is no header row.

**Terminal.** New tabs open in the main folder. The + menu lists the others, and titles read "PowerShell · api".

**Source Control.** "All repositories" groups changes by repository. One message can commit to several, as one commit each. Pull requests also get a combined list. History, branches and releases stay per repository. Rows show branch and change count, which the switcher lacks today.

**Issues.** A folder filter replaces "Whole workspace" when there are several folders. The new-issue form has a folder field.

**Code map and dev servers.** The map gets a folder switcher. Dev servers are one list labelled by folder.

**Phone.** Shows the folders and uses them all. Adding and removing is desktop-only in the first version, like moving a project.

**Accessibility.** Folder sections are real tree items with expanded state, the menu is fully keyboard-operable, and Not found is text as well as colour.

## Architecture

### One server-side resolver

New `server/workspace/folders.js`, backed by an in-memory copy of the record:

- `getWorkspaceFolders(main?)` returns `[{ id, name, path, isMain, exists }]`
- `resolveWorkspacePath(input)` returns `{ abs, folder, rel }`
- `folderForPath(abs)` and `formatWorkspacePath(abs, audience)`

`getEffectiveWorkspaceRoot()` keeps returning the main folder. It has 125 call sites in 54 files, so each is marked in a checked-in ledger as **main is correct** or **covers all folders**, and a test fails on unlisted ones. A caller we miss then stays limited to the main folder instead of breaking.

The client keeps sending only the main path in `X-Minnow-Workspace`. The server looks up the folders, so a request can never widen its own access.

### Four boundaries that must agree

Today the classifier accepts several roots while the executor enforces one. Passing more roots to the first alone would auto-approve calls that then fail. These change together, behind one shared test matrix:

1. `classifyToolCall` and `classifyShellCommand` in `src/lib/permissions.mjs`
2. `resolveSafePath` in `server/runtime/path-access.js`
3. `isAllowedWorkspaceRoot` in `server/chats-workspace/paths.js`
4. the OS sandbox `writeRoots` in `server/terminal/sandbox/policy.js`

### Chats

- `chats.workspace_path` stays the main folder, and project identity is unchanged.
- The folder set is captured per turn in the execution record, beside `policy` and not inside it, because policy rejects unknown keys and is frozen on the first turn.
- Each tool call checks the captured set against the live record. Added folders apply from the next message; removed ones lose access at the next call.
- The system prompt lists folders on the first turn. Later changes go in `turnContext`, so the cached prompt prefix survives.
- Edit locks and change tracking key on the folder being changed. Otherwise a chat in this workspace and one in api's own workspace could edit the same files at once.

### Worktrees

A multi-folder worktree chat gets a container at today's slot path, with one checkout per selected repository inside.

- If the folders share a nearby parent on the same drive, the container keeps their relative layout so links like `file:../api` still work. Otherwise each mounts under its folder id.
- Checkouts sit side by side, never one inside another, so Node and TypeScript don't pick up the wrong files.
- A new manifest version records the mount path separately from the id. Version 1 manifests keep working.
- Folders without Git, or left unticked, are shared with the live copy. In Manual and Auto, file edits there ask first. A shell command can only be held to this where the OS sandbox is on, and the UI says so.

### Issues and GitHub

- Every `workspacePath` comparison goes through one membership helper. Three inconsistent comparisons exist today.
- A GitHub repository maps to one tracker: the one already linked to it, otherwise the main folder's. Import checks links across the whole workspace, so api's issues are not imported twice.
- If a targeted folder is removed, the issue keeps the target, marks it "not in this workspace" and pauses sync.

### Brain and code intelligence

- Memory queries take a list of project keys. Results say which folder they came from.
- Code search runs against each folder's own index and merges the results. No calls are linked across folders in the first version.
- Language servers stay one set per folder. The file's folder picks the process.

## Phases

`main` now releases a beta on every push, so everything user-visible sits behind one flag, `MINNOW_MULTI_FOLDER=1`, until phase 7. Phase 0 ships straight away.

### Phase 0: Fix what this would amplify (small)

These exist today and are worth fixing regardless.

| Problem | Where | Evidence |
|---|---|---|
| `cd "C:/My Projects/web" && npm test` is rewritten to `cd "…" && Projects/web" && npm test`. Any absolute `cd` outside the root becomes `cd "…" && && npm test`. | `server/tools/cwd-guard.js` | Reproduced |
| On Windows, server chats use a lowercased root but paths are compared case-sensitively, so `C:/Dev/web/a.ts` counts as outside `c:\dev\web`. | `src/lib/permissions.mjs` `isUnder` | Reproduced in the classifier |
| `rm` inside a second allowed root is rated high risk, because only the first root reaches the shell check. | `src/lib/permissions.mjs` | Reproduced |
| An approved action outside the project still fails in Manual and Auto, because the chat's `workspace` ceiling wins over the approval. | `server/chats/execution-host.js`, `server/runtime/tools-middleware.js` | From reading; write the failing test first |
| In a single-repo workspace, an issue linked to a different GitHub repo syncs against the workspace's repo. | `src/issues/github-repo-scope.ts` | From reading; write the failing test first |
| A call into code outside the root can be linked to a same-named local function. | `server/brain/code/indexer.js` | From reading; write the failing test first |

**Done when:** each has a regression test that failed before the fix.

### Phase 1: Folder record and boundaries (medium)

- `workspaces.json`, its validator, backup entry and `server/workspace/folders.js`
- Desktop-only endpoints to add, remove, rename and relocate; `GET /api/workspace` returns name and folders
- A workspace-changed event to every window on that workspace
- The four boundaries, the call-site ledger, and `delete_path` protection for every folder

**Done when:** one test matrix (inside main, inside added, outside, symlink escape, case variants, removed mid-turn) gives the same answer at all four boundaries.

### Phase 2: Agents (large)

- File, search, shell, Python, Git and language-server tools cover all folders
- Prompt folder list, instruction files per folder, mid-chat changes through `turnContext`
- Per-folder edit locks and change tracking
- Sub-agents, native Codex, and CLI session identity receive the folder set

**Done when:** in a web + api workspace on different drives, one Auto chat edits both, runs both test suites and commits to both with no outside-project prompts. The chat speed gate still passes.

### Phase 3: Workspace and Code UI (large)

- Workspace menu, add and remove flows, approval-card shortcut, welcome page, rename, missing-folder states
- Multi-section file tree with folder-aware keys for cache, selection, drag and drop, and create/rename/move/delete
- Folder-aware tabs, attachments, file links, search, terminal, dev servers and preview

**Done when:** two folders that both contain `src/index.ts` can be opened, edited, dragged, attached and saved with no mix-ups.

### Phase 4: Source Control (medium)

- Repository discovery per folder, with `@id` repo ids
- "All repositories" changes, multi-repo commit with per-repository results, combined pull requests
- Branch chip, checkout picker, sidebar branch facts and thread card handle several repositories

**Done when:** one message commits to two repositories, and a failure in one is reported without hiding the other's success.

### Phase 5: Issues, Brain and code map (medium)

- Issue membership helper, folder filter and field, tracker routing, import de-duplication, issue tools
- Memory union reads and folder-targeted saves
- Merged code search, map folder switcher, safe handling of many open indexes (8 is the cap today, and eviction closes them)

**Done when:** adding a folder with issues and memories, then removing it, leaves both stores byte-identical.

### Phase 6: Worktree chats (large)

- Folder-set containers, manifest version 2, binding checks
- The "own copy" checklist, per-repository merge results, safe removal
- Added-later folders are shared until the user chooses "Give this chat its own copy"

**Done when:** a worktree chat changes two repositories, merges one and reports a conflict in the other, with the live folders untouched until merge.

Until this phase, a worktree chat isolates only the main folder and treats the rest as shared, under the same ask-first rule.

### Phase 7: Finish and release (medium)

- Make main folder, using the rebinding code in `project-move.js` with its known gaps closed
- Move project updates every record that mentions the moved folder
- Automations, `minnow run --add-dir`, phone, usage, activity and notifications
- Manual pages, `context.md`, the welcome text "belongs to one workspace", then remove the flag

**Done when:** the release checklist below passes on an installed Windows build and on macOS.

## Release checklist

- [ ] Single-folder workspace: prompts are byte-identical, there is no new UI, and bundle, startup and chat speed budgets pass
- [ ] Two folders on different drives; two folders with the same name; a folder without Git; a folder that is itself several repos
- [ ] The same folder open in two workspaces with agents editing both
- [ ] Folder unplugged while open, at startup, and while an agent is running
- [ ] Folder added and removed during a running turn
- [ ] Downgrade to the previous version: main folder, chats and issues all intact
- [ ] Backup restored on another machine: missing folders offer Locate
- [ ] Keyboard-only and screen-reader pass on the menu, dialog and tree

## Risks

| Risk | Mitigation |
|---|---|
| Edit lands in the wrong folder | Relative paths never fall through, outputs for added folders are absolute, same-filename tests in every phase |
| A missed call site sees only the main folder | Call-site ledger test |
| Wider access than intended | Server-side record, person-only adds, live recheck on every call |
| Slower chats or startup | Cached record, lazy indexes, language servers and polling, existing CI gates |
| Worktree chat edits a live folder | Shared folders are labelled and ask first; the shell limit is stated |

## Not in the first version

- Read-only folders. Shell commands could ignore the setting wherever the OS sandbox is off.
- Calls linked across folders in the code map.
- Sharing a workspace definition with teammates through a file in the repo.
- One history graph across repositories.

## Before starting

`main` has uncommitted work in `server/chats/preparation.js`, `src/lib/untrusted.mjs` and the prompt files. Phase 2 edits the same area, so land that first.
