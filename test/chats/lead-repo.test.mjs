import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeLeadRepo } from '../../server/chats/lead-repo.js';
import { createChatPolicy, assertChatToolAllowed } from '../../server/chats/policy.js';
import { withLeadTools } from '../../server/chats/lead-catalog.js';
import { isHumanTurn } from '../../server/chats/ordinary-consent.js';

function scratch(t) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'lead-git-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (file, text) => writeFileSync(path.join(cwd, file), text);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'commit.gpgSign', 'false');
  write('one.txt', 'base'); write('two.txt', 'base');
  git('add', '--', 'one.txt', 'two.txt');
  git('commit', '-qm', 'base');
  const call = (name, args, opts) => executeLeadRepo(name, args, { cwd, authorize() {}, ...opts });
  return { git, write, call, head: git('rev-parse', 'HEAD') };
}

test('Lead commit is literal, scoped, reauthorized and preserves unrelated staging', async t => {
  const { git, call, head, write } = scratch(t);
  write('one.txt', 'new');
  write('two.txt', 'unrelated');
  git('add', 'two.txt');
  const input = { branch: 'main', head, paths: ['one.txt'], message: 'scoped' };
  assert.match((await call('lead_inspect', {})).content, new RegExp(head));
  for (const paths of [[], ['.'], ['*.txt'], [':(all)'], ['../no'], ['one.txt', 'one.txt'], ['/absolute']]) {
    assert.ok((await call('lead_commit', { ...input, paths })).isError);
  }
  let checks = 0;
  assert.ok((await call('lead_commit', input, { authorize() { if (++checks > 1) throw new Error('revoked'); } })).isError);
  assert.equal(git('rev-parse', 'HEAD'), head);
  const commit = await call('lead_commit', input);
  assert.ok(!commit.isError, commit.content);
  assert.equal(git('diff', '--cached', '--name-only'), 'two.txt');
  assert.equal(git('diff', '--name-only', head, 'HEAD'), 'one.txt');
  assert.ok((await call('lead_commit', input)).isError);
  write('two.txt', 'partial');
  assert.ok((await call('lead_commit', { ...input, head: git('rev-parse', 'HEAD'), paths: ['two.txt'] })).isError);
});

test('Lead merges a pinned local tip only into a clean verified checkout', async t => {
  const { git, call, head, write } = scratch(t);
  git('switch', '-qc', 'topic');
  write('one.txt', 'topic');
  git('commit', '-qam', 'change');
  const source_head = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  const input = { source: 'topic', source_head, head, branch: 'main' };
  for (const bad of [{ source: '--abort' }, { source_head: head }, { head: source_head }, { branch: 'other' }, { cwd: '..' }]) {
    assert.ok((await call('lead_merge', { ...input, ...bad })).isError);
  }
  write('two.txt', 'dirty');
  assert.ok((await call('lead_merge', input)).isError);
  write('two.txt', 'base');
  assert.equal(git('rev-parse', 'HEAD'), head);
  const result = await call('lead_merge', input);
  assert.ok(!result.isError, result.content);
  assert.equal(git('rev-parse', 'HEAD'), source_head);
});

test('a conflicting Lead merge does not leave a merge in progress', async t => {
  const { git, call, write } = scratch(t);
  git('switch', '-qc', 'topic');
  write('one.txt', 'topic');
  git('commit', '-qam', 'topic changes');
  const source_head = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  write('one.txt', 'main');
  git('commit', '-qam', 'main changes');
  const head = git('rev-parse', 'HEAD');
  assert.ok((await call('lead_merge', { branch: 'main', head, source: 'topic', source_head })).isError);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
});

test('mock gh: pin the origin and open PR, reject substitutions and read back changes', async t => {
  const { git, call, head } = scratch(t);
  git('remote', 'add', 'origin', 'https://github.com/example/fixture.git');
  let state = 'OPEN';
  const calls = [];
  const gh = async argv => {
    calls.push(argv);
    if (argv[1] === 'close') state = 'CLOSED';
    if (argv[1] === 'merge') state = 'MERGED';
    return { code: 0, stdout: JSON.stringify({ number: 17, state, headRefOid: head, baseRefName: 'main' }) };
  };
  const request = args => call('lead_pr', args, { gh });
  const input = { number: 17, action: 'close', head, base: 'main', repository: 'example/fixture' };
  assert.ok(!(await request({ action: 'list' })).isError);
  assert.ok(!(await request({ action: 'view', number: 17 })).isError);
  for (const bad of [{ number: '--help' }, { action: 'push' }, { head: 'a'.repeat(40) }, { repository: 'other/fixture' }, { deleteBranch: true }]) {
    assert.ok((await request({ ...input, ...bad })).isError);
  }
  assert.ok(calls.every(argv => ['list', 'view'].includes(argv[1])));
  assert.match((await request(input)).content, /CLOSED/);
  assert.deepEqual(calls.at(-2), ['pr', 'close', '17', '--repo', 'github.com/example/fixture']);
  assert.equal(calls.at(-1)[1], 'view');
  assert.ok((await request(input)).isError);
  state = 'OPEN';
  assert.match((await request({ ...input, action: 'merge' })).content, /MERGED/);
  assert.deepEqual(calls.at(-2).slice(-3), ['--squash', '--match-head-commit', head]);
});

test('Lead actions respect clamps, saved denials, revocation, permissions and provenance', () => {
  const base = withLeadTools({ modeId: 'build', permissionLevel: 'full', fileWriteScope: 'workspace', turnClamp: 'lead',
    toolPermissions: Object.fromEntries(['git_status', 'git_commit', 'execute_command', 'issue_update', 'issue_delete', 'save_file', 'spawn_sub_agent'].map(k => [k, 'full'])) });
  const permit = (name, args, change = {}, approvalGranted = false) => assertChatToolAllowed(createChatPolicy(base), name, args,
    { currentPolicy: createChatPolicy({ ...base, ...change }), approvalGranted });
  for (const name of ['git_commit', 'execute_command', 'issue_delete', 'spawn_sub_agent', 'save_file']) {
    assert.throws(() => permit(name, { path: 'a.js', command: 'git status' }, {}, true), /Lead/);
  }
  permit('issue_update', { issue_id: 'MIN-1', status: 'review' });
  const full = createChatPolicy(base);
  const wake = (name, args, approvalGranted = false) => assertChatToolAllowed(full, name, args,
    { currentPolicy: full, leadUpdate: true, approvalGranted });
  assert.equal(wake('lead_inspect', {}).permission, 'full');
  for (const action of ['list', 'view']) assert.equal(wake('lead_pr', { action }).permission, 'full');
  for (const name of ['lead_commit', 'lead_merge', 'lead_pr']) {
    assert.throws(() => wake(name, { action: 'merge' }), /approval/);
    assert.equal(wake(name, { action: 'merge' }, true).permission, 'ask');
  }
  assert.throws(() => wake('lead_pr', { action: 'close' }), /approval/);
  assert.throws(() => wake('lead_commit', { paths: ['.env'] }, true), /secrets/);
  for (const name of ['lead_commit', 'lead_merge', 'lead_pr']) {
    const args = { action: 'close' };
    permit(name, args);
    for (const permissionLevel of ['manual', 'auto']) {
      assert.throws(() => permit(name, args, { permissionLevel }), /approval/);
      permit(name, args, { permissionLevel }, true);
    }
    for (const change of [{ fileWriteScope: 'none' }, { turnClamp: 'plans' }, { turnClamp: 'read-only' },
      { toolPermissions: { ...base.toolPermissions, git_commit: 'off' } }]) {
      assert.throws(() => permit(name, args, change, true));
    }
    assert.equal(withLeadTools({ ...base, toolPermissions: { ...base.toolPermissions, [name]: 'off' } }, base).toolPermissions[name], 'off');
  }
  assert.throws(() => permit('lead_commit', { paths: ['.env'] }));
  for (const [actor, source] of [['agent', 'agent_tool'], ['human', 'scheduler'], ['system', 'lead_watch']]) {
    assert.equal(isHumanTurn({ provenance: { actor, source } }), false);
  }
  assert.equal(isHumanTurn({ provenance: { actor: 'human', source: 'composer' }, intent: { goalDriven: true } }), false);
});
