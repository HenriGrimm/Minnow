/**
 * Every server call that asks for "the workspace root" gets the main folder.
 * In a workspace with added folders that is right for some callers and wrong
 * for others, so each file is listed here with how many calls it makes and why
 * the main folder is what it needs. A new call fails this test until someone
 * decides: is the main folder correct here, or must it also cover added folders?
 *
 * `main`: the main folder is the answer (an identity key, the main folder's own
 *   Git, worktrees of it, a setting kept per workspace, a default cwd).
 * `all`: the file pairs the main folder with the added ones itself.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** @type {Record<string, [number, 'main' | 'all', string]>} */
const LEDGER = {
  'server/activity/middleware.js': [1, 'all', 'reads every folder\'s ledger through foldersForRoot'],
  'server/brain/code/anchors.js': [3, 'all', 'anchors resolve in the folder their file belongs to'],
  'server/brain/code/cascade.js': [10, 'main', 'indexing jobs for the active index; added folders run in their own scope'],
  'server/brain/code/index-host.js': [1, 'main', 'the index host serves the active index key'],
  'server/brain/code/indexer.js': [1, 'main', 'indexes one folder, run inside that folder\'s scope'],
  'server/brain/code/map.js': [3, 'main', 'the Code map page shows one folder, chosen with its folder switcher'],
  'server/brain/code/query.js': [4, 'main', 'one index per folder; brain/code/folders.js merges them'],
  'server/brain/code/routes.js': [1, 'main', 'routes take a folder through the scope they run in'],
  'server/brain/code/schema.js': [2, 'main', 'index database key'],
  'server/brain/code/workspace-cache.js': [2, 'main', 'cache keyed by the active index'],
  'server/chat-turns/live.js': [3, 'main', 'live chat streams are keyed by workspace, whose key is its main folder'],
  'server/dev-server/folders.js': [3, 'all', 'lists dev servers of every folder'],
  'server/dev-server/manager.js': [10, 'main', 'default folder for a server; servers of added folders carry their own cwd'],
  'server/dev-server/registry.js': [2, 'main', 'registry keyed by the folder the servers belong to'],
  'server/dev-server/startup-guide.js': [1, 'main', 'the startup guide is the main folder\'s'],
  'server/generations/agent-cli/claude-state.js': [1, 'main', 'session identity of a CLI agent'],
  'server/generations/codex-app-server/pump.js': [1, 'main', 'fallback cwd; native-execution passes the folders to the sandbox'],
  'server/git/action-common.js': [1, 'main', 'default cwd when the caller names none; repos of added folders are named'],
  'server/git/checkout-switch.js': [1, 'main', 'default cwd when the caller names none'],
  'server/git/forge-ops.js': [1, 'main', 'default cwd when the caller names none'],
  'server/git/git-ops.js': [1, 'main', 'default cwd when the caller names none'],
  'server/git/repo-resolve.js': [2, 'all', 'resolves `@id` repos of added folders'],
  'server/godot/middleware.js': [1, 'main', 'Godot projects open from the main folder'],
  'server/godot/tool-handler.js': [2, 'main', 'Godot projects open from the main folder'],
  'server/lsp/manager.js': [2, 'all', 'routes a file to the language server of its folder, and bounds the .editorconfig search for files outside any folder'],
  'server/lsp/paths.js': [2, 'main', 'default search path for language server binaries'],
  'server/lsp/resolve-command.js': [1, 'main', 'node_modules of the main folder for language server packages'],
  'server/model-routers/store.js': [2, 'main', 'model pools are set per workspace'],
  'server/plugins/manager.js': [1, 'main', 'plugins get the workspace\'s main folder as before'],
  'server/preview/isolated-host.js': [1, 'main', 'default when the request names no root'],
  'server/preview/middleware.js': [1, 'all', 'previews files of any folder of the workspace'],
  'server/runtime/middlewares.js': [2, 'main', 'default root handed to the LSP and terminal routes'],
  'server/runtime/path-access.js': [6, 'all', 'defines the root and its added folders'],
  'server/runtime/tools-middleware.js': [20, 'all', 'tools resolve paths against the main folder and the added folders; automation tools default a new automation to the main folder'],
  'server/system/external-connections.js': [1, 'main', 'the shell profile of the workspace'],
  'server/terminal-runner.js': [2, 'all', 'commands may run in any folder of the workspace'],
  'server/terminal/sandbox/policy.js': [1, 'all', 'write and read rules cover the added folders'],
  'server/tools/apply-patch.js': [1, 'all', 'falls back to the main folder only when the file is in none'],
  'server/tools/plugin-context.js': [1, 'main', 'plugins get the workspace\'s main folder as before'],
  'server/tools/present-files.js': [1, 'main', 'paths relative to the main folder; added folders stay absolute'],
  'server/workspace/baseline-gitignore.js': [1, 'main', 'the main folder\'s .gitignore'],
  'server/workspace/checkout-folders.js': [1, 'all', 'decides the added folders of a checkout'],
  'server/workspace/git-status.js': [1, 'main', 'default folder when the caller names none'],
  'server/workspace/initialize-git.js': [1, 'main', 'Initialize git acts on the main folder'],
  'server/workspace/loc.js': [1, 'main', 'line count of the main folder'],
  'server/workspace/middleware.js': [6, 'all', 'workspace routes describe every folder'],
  'server/workspace/repos.js': [1, 'main', 'default folder; added folders are discovered from their records'],
  'server/workspace/root.js': [1, 'main', 'the workspace key is its main folder'],
  'server/worktree/allowlist.js': [1, 'all', 'allows the own copies of added folders too'],
  'server/worktree/merge-chat.js': [1, 'main', 'worktrees are made of the main folder; copies are in its manifest'],
  'server/worktree/middleware.js': [3, 'main', 'worktrees are made of the main folder; copies are in its manifest'],
  'server/worktree/paths.js': [4, 'main', 'worktree slots are named after the main folder'],
  'server/worktree/worktree-ops.js': [8, 'main', 'worktrees are made of the main folder; copies are in its manifest'],
};

function countCalls() {
  const counts = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(full); continue; }
      if (!entry.name.endsWith('.js')) continue;
      const found = fs.readFileSync(full, 'utf8').match(/getEffectiveWorkspaceRoot\(\)/g)?.length ?? 0;
      if (found) counts[path.relative(repoRoot, full).replace(/\\/g, '/')] = found;
    }
  };
  walk(path.join(repoRoot, 'server'));
  return counts;
}

test('every call for the workspace root is accounted for', () => {
  const counts = countCalls();
  const unexpected = Object.entries(counts).filter(([file, n]) => LEDGER[file]?.[0] !== n)
    .map(([file, n]) => `${file}: ${n} call(s), ledger says ${LEDGER[file]?.[0] ?? 0}`);
  const gone = Object.keys(LEDGER).filter((file) => !counts[file]).map((file) => `${file}: no calls left, remove it from the ledger`);
  assert.deepEqual([...unexpected, ...gone], [],
    'Decide whether each new call needs the main folder or every folder, then update the ledger in this file.');
});

test('every entry says why', () => {
  for (const [file, [, kind, why]] of Object.entries(LEDGER)) {
    assert.ok(kind === 'main' || kind === 'all', file);
    assert.ok(why.length > 10, file);
  }
});
