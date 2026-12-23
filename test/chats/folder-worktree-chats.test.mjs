/**
 * Chats that run in their own copy of several workspace folders: preparation,
 * per-turn checks and the folder set a sub-agent inherits.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { initSessionsSchema } from '../../server/config/sessions-schema.js';
import { createChatRepository } from '../../server/chats/repository.js';
import { createChatContext } from '../../server/chats/context.js';
import { createChatCommandService } from '../../server/chats/service.js';
import { createChatDelegation } from '../../server/chats/delegation.js';
import { createChatPolicy } from '../../server/chats/policy.js';
import { createChatWorkspacePreparation } from '../../server/chats/workspace-preparation.js';
import { resolveChatFolders } from '../../server/chats/workspace-folders.js';
import { createChatWorkspaceRepository } from '../../server/chats/workspace-repository.js';
import { createChatWorkspaceAdapters } from '../../server/chats/workspace.js';
import { installChatWorkspaces } from '../../server/chats/workspace-runtime.js';
import { executeServerTool } from '../../server/runtime/tools-middleware.js';
import { runWithViewWorkspace } from '../../server/runtime/path-access.js';
import { issueWorkInspect, issueWorkMerge } from '../../server/git/issue-work-ops.js';
import { checkoutSwitch } from '../../server/git/checkout-switch.js';
import { getChatWorktreePath } from '../../server/worktree/paths.js';
import { copyFolder, removeCheckouts } from '../../server/worktree/folder-copies.js';
import { saveSharedChoice } from '../../server/worktree/folder-plan.js';
import { addWorkspaceFolder } from '../../server/workspace/folders.js';
import { invalidateWorkspaceRepos } from '../../server/workspace/repos.js';
import { resetMinnowHomeCache } from '../../server/config/home.js';

const exec = promisify(execFile);
const git = async (cwd, ...args) => (await exec('git', args, { cwd, windowsHide: true })).stdout.trim();
const commit = (cwd, message) => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qam', message);
const same = (a, b) => assert.equal(path.resolve(a).toLowerCase(), path.resolve(b).toLowerCase());

async function fixture(t, { multiRepo = false } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mn-folder-chat-')));
  const previous = process.env.MINNOW_HOME;
  process.env.MINNOW_HOME = path.join(root, 'home'); resetMinnowHomeCache();
  await fs.mkdir(process.env.MINNOW_HOME);
  const web = path.join(root, 'code', 'web'), api = path.join(root, 'code', 'api'), docs = path.join(root, 'docs');
  for (const [dir, branch] of [...(multiRepo ? [[path.join(web, 'one'), 'main'], [path.join(web, 'two'), 'main']] : [[web, 'main']]), [api, 'develop']]) {
    await fs.mkdir(dir, { recursive: true });
    await git(dir, 'init', '-q', '-b', branch);
    await git(dir, 'config', 'user.name', 'Test'); await git(dir, 'config', 'user.email', 'test@example.com');
    await fs.writeFile(path.join(dir, 'file.txt'), 'committed');
    await git(dir, 'add', '.'); await git(dir, 'commit', '-q', '-m', 'initial');
  }
  await fs.mkdir(docs);
  await addWorkspaceFolder(web, api); await addWorkspaceFolder(web, docs);
  invalidateWorkspaceRepos();
  const db = new Database(':memory:'); db.pragma('foreign_keys=ON'); initSessionsSchema(db);
  const repository = createChatRepository({ db });
  repository.createChat({ id: 'ordinary', name: 'Rate limits', workspacePath: web, modeId: 'build',
    providerId: 'fixture', modelId: 'fixture', worktreeEnabled: true });
  const tools = { read_file: 'full', save_file: 'full', spawn_sub_agent: 'full' };
  const context = createChatContext({ repository, validateRoot: async () => {},
    resolvePolicyInput: async (_chat, _scope, registry) => ({ modeId: 'build', fileWriteScope: 'workspace',
      workspaceIds: registry.entries.map(row => row.workspaceId), toolPermissions: tools,
      toolEffects: { read_file: 'read', save_file: 'file-write', spawn_sub_agent: 'external-write' },
      capabilities: ['chat.send', 'chat.read', 'chat.stop', 'agent.spawn', 'execution.host'] }) });
  const adapter = createChatWorkspacePreparation({ repository, context });
  let sequence = 0;
  async function admit() {
    const target = await context.resolveTarget('ordinary'), intent = await adapter.capture(target), commandId = 'command-' + (++sequence);
    const command = { version: 1, commandId, chatId: 'ordinary', kind: 'send', message: 'Test', mode: 'auto', requestedAt: Date.now(),
      clientRequestId: commandId, modelSelection: { providerId: 'fixture', modelId: 'fixture' },
      provenance: { version: 1, actor: 'human', source: 'composer', kind: 'human_message', commandId, causalRootId: commandId } };
    const captured = { workspacePreparation: intent, scope: target.scope, projectId: target.scope.projectId,
      checkoutIdentity: target.checkoutIdentity, cancellationEpoch: repository.getCancellationEpoch('ordinary'), policy: target.policy };
    repository.atomic(() => {
      adapter.admit('ordinary', intent);
      repository.admitCommand(command, { producerId: 'fixture', requestKey: commandId, captured });
    });
    const executionId = 'execution-' + sequence;
    repository.createExecution({ executionId, chatId: 'ordinary', commandId, captured });
    const fence = repository.claimExecution({ executionId, chatId: 'ordinary', ownerId: 'fixture', leaseMs: 120000 });
    repository.updateCommand(commandId, { state: 'running', executionId });
    return { command, execution: repository.getExecution(executionId), fence };
  }
  function release(input, status = 'completed') {
    repository.updateExecution(input.execution.executionId, { status }, { fence: input.fence });
    repository.updateCommand(input.command.commandId, { state: status === 'completed' ? 'settled' : 'failed' });
    repository.releaseLease('ordinary', input.fence);
  }
  t.after(async () => {
    db.close();
    if (previous === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = previous;
    resetMinnowHomeCache();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { root, web, api, docs, db, repository, context, adapter, admit, release };
}

test('a chat works in its own copies, checked before every turn', async t => {
  const f = await fixture(t);
  const before = await f.context.resolveTarget('ordinary');
  const input = await f.admit();
  const { target } = await f.adapter.prepare(input);
  const slot = getChatWorktreePath('ordinary', f.web), checkout = target.chat.worktreeRoot;
  assert.equal(checkout, path.join(slot, 'web'));
  assert.equal(target.scope.projectId, before.scope.projectId);
  same(target.chat.workspacePath, f.web);
  assert.deepEqual(target.workspaceFolders.map(row => [row.id, row.path, row.shared]), [['api', path.join(slot, 'api'), false], ['docs', f.docs, true]]);
  f.release(input);
  // The next turn reuses the same checkouts.
  assert.equal(await f.adapter.capture(await f.context.resolveTarget('ordinary')), null);
  assert.equal((await f.context.humanCaller('ordinary', { workspacePath: f.web })).target.chat.worktreeRoot, checkout);

  const tool = async (name, args) => String((await executeServerTool(name, args, { workspaceRoot: checkout, workspaceFolders: target.workspaceFolders,
    filesystemAccessCeiling: 'workspace' })).result);
  assert.doesNotMatch(await tool('save_file', { path: '@api/chat.txt', content: 'from the chat\n' }), /^Error/);
  assert.equal(await fs.readFile(path.join(slot, 'api', 'chat.txt'), 'utf8'), 'from the chat\n');
  await assert.rejects(fs.access(path.join(f.api, 'chat.txt')));
  assert.match(await tool('git_status', { repo: '@api' }), /chat\.txt/);
  assert.equal((await checkoutSwitch({ cwd: path.join(slot, 'api'), branch: 'elsewhere', create: true })).ok, false);

  // Issue review sees each repository of the set, like a mirrored checkout.
  await git(path.join(slot, 'api'), 'add', '.'); await commit(path.join(slot, 'api'), 'api work');
  const review = await runWithViewWorkspace(f.web, () => issueWorkInspect({ cwd: f.web, mirror: { chatId: 'ordinary', repoId: '@api' } }));
  assert.equal(review.ok, true, review.error);
  assert.deepEqual([review.targetBranch, review.ahead], ['develop', 1]);
  const landed = await runWithViewWorkspace(f.web, () => issueWorkMerge({ ...review, cwd: f.web, mirror: { chatId: 'ordinary', repoId: '@api' }, cleanup: true }));
  assert.equal(landed.ok, true, landed.error);

  await fs.rename(path.join(slot, 'api'), path.join(slot, 'gone'));
  await assert.rejects(f.context.resolveTarget('ordinary'), { code: 'workspace_denied', message: /own copy of api is missing/ });
  f.db.prepare('UPDATE chat_conversation_state SET project_id=? WHERE chat_id=?').run(target.scope.projectId, 'ordinary');
  // Its main checkout going too must not quietly move the chat to the live folders.
  await fs.rename(checkout, checkout + '-gone');
  assert.equal(await f.context.findMissingWorktree('ordinary', f.web), null);
  await fs.rename(checkout + '-gone', checkout);
  // Going back to Local is always possible, and keeps the copies.
  const { caller } = await f.context.humanCaller('ordinary', { workspacePath: f.web, workspaceRecovery: true });
  const intentId = target.chat.workspacePreparation.intent.id;
  await f.adapter.applyChoice(caller, { chatId: 'ordinary', action: 'local', expectedIntentId: intentId });
  assert.equal((await f.context.resolveTarget('ordinary')).workspaceFolders[0].path, f.api);
  await assert.rejects(f.adapter.retry({ chatId: 'ordinary', expectedIntentId: intentId }), /own copy of api/);
  await fs.rename(path.join(slot, 'gone'), path.join(slot, 'api'));
  assert.equal((await f.adapter.retry({ chatId: 'ordinary', expectedIntentId: intentId })).worktreeRoot, checkout);
  // Once the checkouts were removed on purpose, the chat can go back to Local by itself.
  const removed = await removeCheckouts({ main: f.web, checkout });
  assert.deepEqual([removed.ok, removed.removed, removed.leftover], [true, true, undefined], removed.error);
  assert.equal((await f.context.findMissingWorktree('ordinary', f.web)).id, 'ordinary');
});

test('a main folder of repos is bound as before, inside the container', async t => {
  const f = await fixture(t, { multiRepo: true });
  const input = await f.admit();
  const source = path.join(f.web, 'one');
  const base = await git(source, 'rev-parse', 'HEAD');
  await git(source, 'commit', '--allow-empty', '-qm', 'concurrent work');
  const { target } = await f.adapter.prepare(input);
  assert.equal(await git(path.join(target.chat.worktreeRoot, 'one'), 'rev-parse', 'HEAD'), base);
  f.release(input);
  const slot = getChatWorktreePath('ordinary', f.web);
  assert.equal(target.chat.worktreeRoot, path.join(slot, 'web'));
  assert.deepEqual(target.chat.workspacePreparation.binding.repos.map(row => row.id), ['one', 'two']);
  assert.equal(target.workspaceFolders[0].path, path.join(slot, 'api'));
  assert.equal((await f.context.resolveTarget('ordinary')).scope.workspaceId, target.scope.workspaceId);
});

test('a single checkout gains a copy without moving, and the next turn uses it', async t => {
  const f = await fixture(t);
  await saveSharedChoice(f.web, 'ordinary', ['api']);
  const input = await f.admit();
  const { target } = await f.adapter.prepare(input);
  f.release(input);
  const checkout = target.chat.worktreeRoot;
  assert.equal(checkout, getChatWorktreePath('ordinary', f.web));
  assert.equal(target.workspaceFolders[0].shared, true);
  const copied = await copyFolder({ main: f.web, checkout, folderId: 'api' });
  assert.equal(copied.ok, true, copied.error);
  const next = await f.context.resolveTarget('ordinary');
  assert.deepEqual([next.chat.worktreeRoot, next.workspaceFolders[0].path, next.workspaceFolders[0].shared], [checkout, copied.path, false]);
  assert.equal(next.checkoutIdentity, target.checkoutIdentity);
  await fs.rm(path.dirname(copied.path), { recursive: true, force: true });
  await assert.rejects(f.context.resolveTarget('ordinary'), { code: 'workspace_denied' });
});

test('sub-agents inherit the folder set of the chat that started them', async t => {
  const f = await fixture(t);
  const input = await f.admit();
  const { target } = await f.adapter.prepare(input);
  const slot = getChatWorktreePath('ordinary', f.web);
  await fs.writeFile(path.join(slot, 'api', 'file.txt'), 'parent commit');
  await commit(path.join(slot, 'api'), 'parent work');
  const allocations = createChatWorkspaceRepository({ db: f.db }), always = () => true;
  const resolver = installChatWorkspaces({ repository: f.repository, context: f.context, isExecutionCallerActive: always },
    { workspaceRepository: allocations, adapters: createChatWorkspaceAdapters(), feature: () => ({ creationEnabled: true }) });
  const service = createChatCommandService({ repository: f.repository, context: f.context });
  t.after(() => service.dispose());
  const source = await f.context.executionCaller(input.execution.executionId);
  const delegation = createChatDelegation({ repository: f.repository, context: f.context, service, validateSourceCaller: always,
    feature: () => ({ creationEnabled: true }), getEngine: async () => ({ append: async () => {}, tick: async () => {} }),
    loadConfig: async () => ({ types: { explore: {} } }),
    resolveModelSelection: async () => ({ selection: { providerId: 'fixture', modelId: 'fixture' }, source: 'parent', exactModel: false }),
    captureProfile: async (_chat, _scope, { workspaceIds }) => ({ policy: createChatPolicy({ ...source.caller.policy, workspaceIds }) }),
    resolveWorkspace: async ({ target: from, ...request }) => {
      const result = await resolver.resolve({ ...request, sourceTarget: from });
      return { ...result.chatPatch, scope: result.scope, binding: result.binding, registry: (await f.context.project(f.web)).registry };
    } });
  const spawn = async (strategy, extra = {}) => {
    const receipt = await delegation.spawn(source.caller, { type: 'explore', task: 'Look', client_request_id: strategy, workspace_strategy: strategy, ...extra }, { toolCallId: strategy });
    return f.context.resolveTarget(receipt.childChatId);
  };
  const shared = await spawn('shared');
  same(shared.chat.worktreeRoot, target.chat.worktreeRoot);
  same(shared.workspaceFolders[0].path, path.join(slot, 'api'));
  assert.equal(shared.workspaceFolders[0].shared, false);

  const own = await spawn('new_worktree');
  const copy = own.workspaceFolders[0];
  assert.notEqual(path.resolve(own.chat.worktreeRoot).toLowerCase(), path.resolve(target.chat.worktreeRoot).toLowerCase());
  assert.equal(copy.shared, false);
  same(copy.path, path.resolve(own.chat.worktreeRoot, '../api'));
  assert.equal(await fs.readFile(path.join(copy.path, 'file.txt'), 'utf8'), 'parent commit');
  assert.equal(await git(copy.path, 'branch', '--show-current'), await git(own.chat.worktreeRoot, 'branch', '--show-current'));
  assert.deepEqual([own.workspaceFolders[1].path, own.workspaceFolders[1].shared], [f.docs, true]);

  // A registered checkout outside the parent's policy stays refused, and one that is
  // allowed is resolved from its own path: it brings its folders, not the parent's.
  await assert.rejects(spawn('existing_worktree', { workspace_id: own.scope.workspaceId }), /not authorized/);
  const existing = resolveChatFolders({ ...shared.chat, worktreeRoot: own.chat.worktreeRoot });
  assert.deepEqual([existing[0].path, existing[0].shared], [copy.path, false]);
  f.release(input);
});
