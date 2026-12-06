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
import { createChatCheckpointCoordinator } from '../../server/chats/checkpoints.js';
import { canonicalWorktreeMutationKey, withCoordinatedWorktreeMutation, withWorktreeMutation } from '../../server/git/action-run-lock.js';
import { merge as gitMerge, snapshotRestore } from '../../server/git/git-ops.js';
import { executeServerTool } from '../../server/runtime/tools-middleware.js';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { openWorkspace, closeWorkspace } from '../../server/workspace/open-workspaces.js';

const gate = () => Promise.withResolvers();
const exec = promisify(execFile);
async function fixture(t, capture) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-chat-checkpoint-'));
  const db = new Database(':memory:'); initSessionsSchema(db);
  const repository = createChatRepository({ db });
  t.after(async () => { db.close(); await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5 }); });
  const coordinator = createChatCheckpointCoordinator({ repository, capture });
  async function prepare(id, signal, options = {}) {
    repository.createChat({ id, name: id, workspacePath: cwd });
    const fence = repository.claimExecution({ chatId: id, executionId: id, ownerId: 'host', commandId: options.commandId });
    return coordinator.prepare({ chatId: id, executionId: id, cwd, fence, signal, ...options });
  }
  return { cwd, db, repository, coordinator, prepare };
}

test('slow baseline overlaps model work but no mutation starts before it is durable', async t => {
  const capturing = gate(), release = gate(); let captures = 0, effects = 0;
  const f = await fixture(t, async () => { if (++captures === 1) { capturing.resolve(); await release.promise; } return { ok: true, sha: String(captures) }; });
  const turn = await f.prepare('first');
  await capturing.promise;
  let modelStarted = false;
  const model = Promise.resolve().then(() => { modelStarted = true; }); await model;
  const effect = turn.effect('write-1', async () => { effects++; return 'saved'; });
  assert.equal(modelStarted, true); assert.equal(effects, 0);
  release.resolve(); assert.equal(await effect, 'saved');
  await turn.finalize();
  assert.equal(f.coordinator.read('first', 'write-1').state, 'settled');
  assert.equal(captures, 3);
});

test('external read-only turns finalize without capturing a Git snapshot', async t => {
  let captures = 0;
  const f = await fixture(t, async () => { captures++; throw Error('No capture should run'); });
  const turn = await f.prepare('reader', undefined, { deferBaseline: true });
  await turn.finalize();
  assert.equal(captures, 0);
  assert.deepEqual(await turn.baseline, { skipped: 'no_effects' });
});

test('deferred baseline shares the first fresh pre-effect capture but recaptures subsequent external edits', async t => {
  let disk = 0, captures = 0;
  const f = await fixture(t, async () => ({ ok: true, sha: 'tree-' + disk + '-' + ++captures }));
  const turn = await f.prepare('writer', undefined, { deferBaseline: true });
  disk = 1; // Another chat/user edited after model dispatch.
  await turn.effect('first', async () => { disk = 2; });
  const baseline = await turn.baseline;
  assert.equal(baseline.sha, f.coordinator.read('writer', 'first').pre.sha);
  assert.match(baseline.sha, /^tree-1-/);
  disk = 3; // Never reuse the previous post-effect tree as a later pre-effect.
  await turn.effect('next', async () => { disk = 4; });
  assert.match(f.coordinator.read('writer', 'next').pre.sha, /^tree-3-/);
  await turn.finalize();
  assert.equal(captures, 4);
});

test('a conflict created by an agent is checkpointed and can be resolved in the next turn', async t => {
  const f = await fixture(t);
  const git = async (...args) => (await exec('git', args, { cwd: f.cwd, windowsHide: true })).stdout.trim();
  const write = (file, content) => fs.writeFile(path.join(f.cwd, file), content + '\n');
  await git('init', '-b', 'main');
  await git('config', 'user.name', 'Checkpoint fixture');
  await git('config', 'user.email', 'fixture@example.invalid');
  await git('config', 'core.autocrlf', 'false');
  await write('conflict.txt', 'base');
  await write('local.txt', 'base');
  await git('add', '.');
  await git('commit', '-m', 'base');
  await git('checkout', '-b', 'other');
  await write('conflict.txt', 'theirs');
  await git('commit', '-am', 'other');
  await git('checkout', 'main');
  await write('conflict.txt', 'ours');
  await git('commit', '-am', 'main');

  const merge = await f.prepare('merge', undefined, { deferBaseline: true });
  const indexPath = path.join(f.cwd, '.git', 'index');
  let unmergedIndex;
  await merge.effect('merge-command', async () => {
    const result = await gitMerge({ cwd: f.cwd, branch: 'other' });
    assert.equal(result.ok, false);
    assert.equal(result.conflict, true, result.error);
    unmergedIndex = await fs.readFile(indexPath);
  });
  await merge.finalize();
  const postMerge = f.coordinator.read('merge', 'merge-command').post.sha;
  assert.deepEqual(await fs.readFile(indexPath), unmergedIndex);
  assert.match(await git('show', `${postMerge}:conflict.txt`), /<<<<<<< HEAD\nours\n=======\ntheirs/);

  await write('local.txt', 'staged');
  await git('add', 'local.txt');
  await git('update-index', '--split-index');
  await write('local.txt', 'working');
  const stagedIndex = await fs.readFile(indexPath);
  const stageEntries = await git('ls-files', '--stage');
  const nested = path.join(f.cwd, 'nested');
  await fs.mkdir(nested);
  const resolve = await f.prepare('resolve', undefined, { cwd: nested, deferBaseline: true });
  await resolve.effect('patch', async () => {
    assert.deepEqual(await fs.readFile(indexPath), stagedIndex);
    await write('conflict.txt', 'resolved');
  });
  assert.deepEqual(await fs.readFile(indexPath), stagedIndex);
  await resolve.effect('stage', () => git('add', 'conflict.txt'));
  await resolve.effect('commit', () => git('commit', '--no-edit'));
  await resolve.finalize();
  assert.equal(await git('ls-files', '--unmerged'), '');
  assert.equal((await git('rev-list', '--parents', '-1', 'HEAD')).split(' ').length, 3);
  assert.equal(await git('show', 'HEAD:local.txt'), 'staged');
  assert.equal(await fs.readFile(path.join(f.cwd, 'local.txt'), 'utf8'), 'working\n');

  const pre = f.coordinator.read('resolve', 'patch').pre.sha;
  const parent = await git('show', '-s', '--format=%(trailers:key=Minnow-Conflict-Index-V1,valueonly)', pre);
  const archivedIndex = path.join(f.cwd, '.git', 'archived-index');
  const { stdout: bytes } = await exec('git', ['cat-file', 'blob', `${parent}:index`], { cwd: f.cwd, encoding: 'buffer' });
  await fs.writeFile(archivedIndex, bytes);
  const { stdout: archivedStages } = await exec('git', ['ls-files', '--stage'], {
    cwd: f.cwd, env: { ...process.env, GIT_INDEX_FILE: archivedIndex },
  });
  assert.equal(archivedStages.trim(), stageEntries);
  assert.equal(await git('show', `${pre}:local.txt`), 'working');
  assert.match((await snapshotRestore({ cwd: f.cwd, sha: pre })).error, /unresolved Git conflict/);
});

test('Source Control cannot merge while another operation owns the checkout', async t => {
  const f = await fixture(t);
  await exec('git', ['init'], { cwd: f.cwd });
  await withWorktreeMutation(f.cwd, async () => {
    const result = await gitMerge({ cwd: f.cwd, branch: 'other' });
    assert.match(result.error, /local action is running/);
  });
});

test('a failed deferred baseline or Stop cannot admit an effect', async t => {
  const f = await fixture(t, async () => ({ ok: false, error: 'capture failed' }));
  const turn = await f.prepare('writer', undefined, { deferBaseline: true });
  let effects = 0;
  await assert.rejects(turn.effect('never', async () => { effects++; }), /safety checkpoint/);
  await turn.finalize();
  const stop = new AbortController();
  const stopped = await f.prepare('stopped', stop.signal, { deferBaseline: true });
  stop.abort();
  await assert.rejects(stopped.effect('never', async () => { effects++; }), { name: 'AbortError' });
  assert.equal(effects, 0);
});

test('Stop releases a baseline waiter without admitting a write or cancelling another capture', async t => {
  const started = gate(), release = gate(); let effects = 0;
  const f = await fixture(t, async () => { started.resolve(); await release.promise; return { ok: true, sha: 's' }; });
  const stop = new AbortController(), turn = await f.prepare('first', stop.signal);
  await started.promise;
  const effect = turn.effect('never-started', async () => { effects++; });
  const finalizing = turn.finalize();
  stop.abort();
  await assert.rejects(effect, { name: 'AbortError' });
  await assert.rejects(finalizing, { name: 'AbortError' });
  assert.equal(effects, 0);
  release.resolve(); await turn.baseline;
});

test('Stop after a complete pre/effect/post receipt finalizes without inventing uncertainty', async t => {
  const f = await fixture(t, async () => ({ ok: true, sha: 'saved' }));
  const stop = new AbortController(), turn = await f.prepare('first', stop.signal);
  await turn.effect('saved-write', async () => 'done'); stop.abort();
  await turn.finalize();
  assert.equal(f.coordinator.read('first', 'saved-write').state, 'settled');
});

test('two chats serialize complete pre/effect/post segments, while parent waits hold no checkout lock', async t => {
  let disk = 0; const observations = [];
  const f = await fixture(t, async () => { observations.push(disk); return { ok: true, sha: 'snapshot-' + disk }; });
  const parent = await f.prepare('parent'), child = await f.prepare('child');
  await Promise.all([parent.baseline, child.baseline]);
  await parent.effect('parent-first', async () => { disk++; });
  // This is a causal wait, not a filesystem mutation. The child must be able to run.
  await child.effect('child-write', async () => { disk++; });
  await Promise.all([parent.effect('parent-second', async () => { disk++; }), child.effect('child-second', async () => { disk++; })]);
  assert.deepEqual(observations.slice(2), [0, 1, 1, 2, 2, 3, 3, 4]);
  assert.equal(f.coordinator.read('parent', 'parent-second').pre.sha, 'snapshot-2');
  await Promise.all([parent.finalize(), child.finalize()]);
});

test('a completed turn finalizes while another chat owns an executing checkpoint in the same checkout', async t => {
  const f = await fixture(t, async () => ({ ok: true, sha: 'saved' }));
  const completed = await f.prepare('completed', undefined, { deferBaseline: true });
  const reader = await f.prepare('reader', undefined, { deferBaseline: true });
  const other = await f.prepare('other', undefined, { deferBaseline: true });
  await completed.effect('saved-write', async () => 'saved');
  const started = gate(), release = gate();
  const running = other.effect('still-running', async () => { started.resolve(); await release.promise; });
  await started.promise;
  try {
    assert.equal(f.coordinator.read('other', 'still-running').state, 'executing');
    await completed.finalize();
    await reader.finalize();
    assert.equal(f.coordinator.read('other', 'still-running').state, 'executing', 'completion neither waits for nor settles the other chat');
  } finally { release.resolve(); await running; }
});

test('failed post capture retains uncertainty and blocks another chat from mutating or replaying it', async t => {
  let captures = 0, effects = 0;
  const f = await fixture(t, async () => ++captures === 3 ? { ok: false, error: 'disk unavailable' } : { ok: true, sha: 's' + captures });
  const reader = await f.prepare('reader', undefined, { deferBaseline: true });
  const first = await f.prepare('first');
  await assert.rejects(first.effect('uncertain-write', async () => { effects++; }), error => error.checkpointUncertain === true);
  assert.equal(f.coordinator.read('first', 'uncertain-write').state, 'uncertain');
  await assert.rejects(first.finalize(), { code: 'recovery_required' });
  await reader.finalize();
  const next = await f.prepare('next');
  await assert.rejects(next.effect('another-write', async () => { effects++; }), { code: 'ownership_conflict' });
  assert.equal(effects, 1);
});

test('restart converts an executing journal to uncertainty without replaying effects', async t => {
  const f = await fixture(t, async () => ({ ok: true, sha: 'baseline' }));
  const turn = await f.prepare('first'); await turn.baseline;
  f.db.prepare("INSERT INTO chat_workspace_checkpoints SELECT execution_id,'interrupted',chat_id,workspace_key,'executing','{}' FROM chat_workspace_checkpoints LIMIT 1").run();
  f.coordinator.recoverInterrupted();
  assert.equal(f.coordinator.read('first', 'interrupted').state, 'uncertain');
  const next = await f.prepare('next'); await assert.rejects(next.baseline, { code: 'ownership_conflict' });
});

test('explicit human retirement includes checkpoint evidence and releases the reviewed uncertain boundary', async t => {
  let captures = 0;
  const f = await fixture(t, async () => ++captures === 3 ? { ok: false, error: 'disk unavailable' } : { ok: true, sha: 's' + captures });
  const turn = await f.prepare('first', undefined, { commandId: 'review' });
  f.repository.appendMessage('first', { role: 'user', content: 'Review', commandId: 'review', workStatus: 'recovery_required' },
    { fence: f.repository.getLease('first'), messageId: 'input-review' });
  await assert.rejects(turn.effect('effect', async () => 'finished'), /reconciliation/);
  const fence = f.repository.getLease('first');
  f.repository.updateExecution('first', { status: 'recovery_required' }, { fence });
  f.repository.recoverExecution('first', { fence, quiescence: { verified: true, source: 'test-quiescent', checkedAt: Date.now() } });
  const review = f.repository.inspectRecovery('first');
  assert.equal(review.checkpoints[0].checkpointId, 'effect');
  assert.equal(review.checkpoints[0].pre.sha, 's2');
  f.repository.retireInterruptedExecution('first', { executionId: 'first', revision: review.revision,
    clientRequestId: 'human-review', note: 'Verified the saved file and stopped its process.' }, () => true);
  assert.equal(f.repository.readTranscript('first').messages[0].workStatus, 'stopped');
  assert.equal(f.coordinator.read('first', 'effect').state, 'retired');
  const next = await f.prepare('next'); await next.baseline;
  assert.equal(await next.effect('new', async () => 'new work'), 'new work');
});

test('checkout mutation lock is reentrant for guarded Git helpers and abortable without breaking FIFO', async t => {
  const f = await fixture(t, async () => ({ ok: true, sha: 'unused' }));
  const started = gate(), release = gate(); const order = [];
  const first = withCoordinatedWorktreeMutation(f.cwd, async () => { started.resolve(); await release.promise; await withWorktreeMutation(f.cwd, async () => order.push(1)); });
  await started.promise;
  const stop = new AbortController();
  const cancelled = withCoordinatedWorktreeMutation(f.cwd, async () => order.push(2), { signal: stop.signal });
  const third = withCoordinatedWorktreeMutation(f.cwd, async () => order.push(3));
  stop.abort(); await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(order, []); release.resolve(); await Promise.all([first, third]);
  assert.deepEqual(order, [1, 3]);
});

test('repository subdirectory chats share the checkout boundary; linked checkouts remain distinct', async t => {
  const f = await fixture(t, async () => ({ ok: true, sha: 'unused' }));
  await fs.mkdir(path.join(f.cwd, '.git'));
  const nested = path.join(f.cwd, 'nested'); await fs.mkdir(nested);
  assert.equal(canonicalWorktreeMutationKey(nested), canonicalWorktreeMutationKey(f.cwd));
  const linked = path.join(nested, 'linked'); await fs.mkdir(linked);
  await fs.writeFile(path.join(linked, '.git'), 'gitdir: fixture');
  assert.notEqual(canonicalWorktreeMutationKey(linked), canonicalWorktreeMutationKey(f.cwd));
  let inside = false;
  await withCoordinatedWorktreeMutation(f.cwd, () => withWorktreeMutation(nested, async () => { inside = true; }));
  assert.equal(inside, true);
});

test('a legacy renderer file mutation cannot run inside a server checkpoint boundary', async t => {
  const f = await fixture(t, async () => ({ ok: true, sha: 'unused' }));
  const previousHome = process.env.MINNOW_HOME;
  process.env.MINNOW_HOME = path.join(f.cwd, 'fixture-home'); resetMinnowHomeCache(); openWorkspace(f.cwd);
  t.after(() => { closeWorkspace(f.cwd); if (previousHome === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = previousHome; resetMinnowHomeCache(); });
  const started = gate(), release = gate();
  const boundary = withCoordinatedWorktreeMutation(f.cwd, async () => { started.resolve(); await release.promise; });
  await started.promise;
  const writing = executeServerTool('save_file', { path: 'legacy.txt', content: 'saved after checkpoint' },
    { workspaceRoot: f.cwd, filesystemAccessCeiling: 'workspace' });
  await new Promise(resolve => setTimeout(resolve, 20));
  await assert.rejects(fs.access(path.join(f.cwd, 'legacy.txt')), { code: 'ENOENT' });
  release.resolve(); await boundary;
  assert.doesNotMatch((await writing).result, /^Error:/);
  assert.equal(await fs.readFile(path.join(f.cwd, 'legacy.txt'), 'utf8'), 'saved after checkpoint');
});

test('without snapshots an effect captures nothing, journals its intent once and never repeats', async t => {
  let captures = 0, effects = 0;
  const f = await fixture(t, async () => { captures++; throw Error('No capture should run'); });
  const turn = await f.prepare('light', undefined, { snapshots: false });
  assert.deepEqual(await turn.baseline, { skipped: 'no_snapshots' });
  assert.equal(await turn.effect('write', async waited => { effects++; assert.equal(waited, false); return 'ok'; }), 'ok');
  assert.equal(f.coordinator.read('light', 'write').state, 'settled');
  await assert.rejects(turn.effect('write', async () => { effects++; }), { code: 'recovery_required' });
  await turn.finalize();
  assert.equal(captures, 0); assert.equal(effects, 1);
});

test('without snapshots a failed effect is a local failure, not a checkout-wide lockout', async t => {
  const f = await fixture(t, async () => { throw Error('No capture should run'); });
  const first = await f.prepare('first', undefined, { snapshots: false });
  await assert.rejects(first.effect('broken', async () => { throw Error('disk full'); }), /disk full/);
  assert.equal(f.coordinator.read('first', 'broken').state, 'failed');
  await first.finalize();
  const other = await f.prepare('other', undefined, { snapshots: false });
  assert.equal(await other.effect('next', async () => 'written'), 'written');
});

test('without snapshots an effect that queued behind another learns that it waited', async t => {
  const f = await fixture(t, async () => { throw Error('No capture should run'); });
  const a = await f.prepare('a', undefined, { snapshots: false });
  const b = await f.prepare('b', undefined, { snapshots: false });
  const hold = gate(), entered = gate();
  const first = a.effect('first', async waited => { entered.resolve(); await hold.promise; return waited; });
  await entered.promise;
  const second = b.effect('second', async waited => waited);
  hold.resolve();
  assert.equal(await first, false); assert.equal(await second, true);
});

test('without snapshots a crash mid-effect still becomes uncertain on restart', async t => {
  const f = await fixture(t, async () => { throw Error('No capture should run'); });
  const turn = await f.prepare('crashed', undefined, { snapshots: false });
  const hold = gate(), entered = gate();
  const running = turn.effect('write', async () => { entered.resolve(); await hold.promise; });
  await entered.promise;
  f.coordinator.recoverInterrupted();
  assert.equal(f.coordinator.read('crashed', 'write').state, 'uncertain');
  hold.resolve(); await running.catch(() => {});
});
