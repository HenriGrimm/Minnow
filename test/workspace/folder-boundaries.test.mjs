/**
 * One matrix for every place that decides whether a path belongs to the
 * workspace. They must agree: a gap in one is an escape, a gap in another is a
 * tool that refuses a folder the person added.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { classifyToolCall, decidePermission } from '../../src/lib/permissions.mjs';
import { isAllowedWorkspaceRoot } from '../../server/chats-workspace/paths.js';
import { resolveSafePath, runWithToolContext, runWithViewWorkspace, toWorkspacePath } from '../../server/runtime/path-access.js';
import { executeServerTool } from '../../server/runtime/tools-middleware.js';
import { createInProcessToolDispatch } from '../../server/runner/tool-dispatch.js';
import { buildWorkspacePolicy } from '../../server/terminal/sandbox/policy.js';
import { addWorkspaceFolder, getAddedFolders, removeWorkspaceFolder } from '../../server/workspace/folders.js';
import { mutationRoots } from '../../server/workspace/mutation-roots.js';
import { discoverWorkspaceRepos, invalidateWorkspaceRepos } from '../../server/workspace/repos.js';
import { rmTestHome } from '../config/test-helpers.js';
import { resolveRepoCwd } from '../../server/git/repo-resolve.js';

const win = process.platform === 'win32';
const previousHome = process.env.MINNOW_HOME;
let base, web, api, outside;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe' });

before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-bounds-')));
  process.env.MINNOW_HOME = path.join(base, 'home');
  resetMinnowHomeCache();
  for (const name of ['home', 'one/web/src', 'two/api/src', 'three/private']) await fs.mkdir(path.join(base, name), { recursive: true });
  web = path.join(base, 'one', 'web');
  api = path.join(base, 'two', 'api');
  outside = path.join(base, 'three', 'private');
  await fs.writeFile(path.join(web, 'src', 'index.ts'), 'export const where = "web";\n');
  await fs.writeFile(path.join(api, 'src', 'index.ts'), 'export const where = "api";\n');
  await fs.writeFile(path.join(api, 'src', 'only-api.ts'), 'export const marker = 1;\n');
  await fs.writeFile(path.join(outside, 'secret.ts'), 'export const marker = 2;\n');
  await fs.symlink(outside, path.join(api, 'escape'), win ? 'junction' : 'dir');
  await addWorkspaceFolder(web, api);
});
after(async () => {
  if (previousHome === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = previousHome;
  resetMinnowHomeCache();
  await rmTestHome(base);
});

const inWorkspace = (fn) => runWithViewWorkspace(web, fn);
const resolves = (target) => inWorkspace(() => { try { resolveSafePath(target, { write: true }); return true; } catch { return false; } });
const runsUnasked = (target, folders = getAddedFolders(web)) => {
  const action = classifyToolCall('save_file', { path: target, content: 'x' }, { workspaceRoots: [web], workspaceFolders: folders });
  return decidePermission('auto', action).decision === 'allow';
};

describe('every boundary agrees', () => {
  const cases = () => [
    ['inside the main folder', path.join(web, 'src', 'index.ts'), true],
    ['inside an added folder', path.join(api, 'src', 'index.ts'), true],
    ['a new file in an added folder', path.join(api, 'src', 'new.ts'), true],
    ['outside both', path.join(outside, 'secret.ts'), false],
    ['a sibling whose name starts the same', `${api}-old${path.sep}x.ts`, false],
    ['climbing out of an added folder', path.join(api, '..', 'x.ts'), false],
    ...(win ? [['different case', path.join(api, 'src', 'index.ts').toUpperCase(), true]] : []),
  ];
  test('classifier and file tools', () => {
    for (const [name, target, inside] of cases()) {
      assert.equal(resolves(target), inside, `file tools: ${name}`);
      assert.equal(runsUnasked(target), inside, `classifier: ${name}`);
    }
  });

  test('sandbox and checkout allowlist', () => {
    const { writeRoots } = buildWorkspacePolicy({ workspaceRoot: web, cwd: web, workspaceFolders: getAddedFolders(web) });
    assert.ok(writeRoots.includes(api));
    assert.ok(!writeRoots.includes(outside) && !writeRoots.includes(path.dirname(api)));
    inWorkspace(() => {
      assert.equal(isAllowedWorkspaceRoot(api), true);
      assert.equal(isAllowedWorkspaceRoot(outside), false);
    });
    // Another workspace gets nothing from this one's folders.
    runWithViewWorkspace(outside, () => assert.equal(isAllowedWorkspaceRoot(api), false));
  });

  test('a link inside an added folder cannot lead out', () => {
    assert.equal(resolves(path.join(api, 'escape', 'secret.ts')), false);
    assert.equal(resolves('@api/escape/secret.ts'), false);
  });

  test('a shared folder asks before a change and stays out of the sandbox', () => {
    const folders = getAddedFolders(web).map((folder) => ({ ...folder, shared: true }));
    assert.equal(runsUnasked(path.join(api, 'src', 'x.ts'), folders), false);
    const options = { workspaceRoot: web, cwd: web, workspaceFolders: folders };
    assert.ok(!buildWorkspacePolicy(options).writeRoots.includes(api));
    assert.ok(buildWorkspacePolicy({ ...options, allowSharedFolders: true }).writeRoots.includes(api));
  });

  test('an explicit list replaces the record, and is not inherited by another root', () => {
    runWithViewWorkspace(web, () => runWithToolContext(() => {
      assert.throws(() => resolveSafePath(path.join(api, 'src', 'index.ts')));
    }, { workspaceRoot: web, workspaceFolders: [] }));
    runWithViewWorkspace(web, () => runWithToolContext(() => {
      assert.throws(() => resolveSafePath(path.join(api, 'src', 'index.ts')));
    }, { workspaceRoot: outside }));
  });
});

describe('tools across folders', () => {
  const run = (name, args) => inWorkspace(() => executeServerTool(name, args)).then((out) => String(out.result ?? out));

  test('a bare path is always the main folder', async () => {
    assert.match(await run('read_file', { path: 'src/index.ts' }), /"web"/);
    assert.match(await run('read_file', { path: '@api/src/index.ts' }), /"api"/);
    // It must not fall through to the folder that has the file.
    const missing = await run('read_file', { path: 'src/only-api.ts' });
    assert.match(missing, /ENOENT/);
    assert.match(missing, /only-api\.ts/);
  });

  test('search covers every folder and names paths a tool accepts back', async () => {
    const grep = await run('grep', { pattern: 'export const (where|marker)' });
    assert.match(grep, /^src\/index\.ts/m);
    const named = grep.split('\n').find((line) => line.includes('only-api.ts')).replace(/:\d+:.*/, '').trim();
    assert.equal(path.resolve(named), path.join(api, 'src', 'only-api.ts'));
    assert.match(await run('read_file', { path: named }), /marker/);
    assert.doesNotMatch(grep, /secret/);
    const found = await run('find_files', { pattern: 'src/*.ts' });
    assert.match(found, /only-api\.ts/);
    assert.match(found, /^src\/index\.ts$/m);
    const scoped = await run('grep', { pattern: 'export const', path: 'src' });
    assert.doesNotMatch(scoped, /only-api/);
    assert.match(await run('find_files', { pattern: '*.ts', path: '@api' }), /only-api\.ts/);
  });

  test('a workspace folder cannot be deleted or moved', async () => {
    for (const target of [api, '@api', path.dirname(api), web]) {
      assert.match(await run('delete_path', { path: target, recursive: true }), /Error/);
      assert.match(await run('move_file', { source: target, destination: path.join(web, 'taken') }), /Error/);
    }
    await fs.access(path.join(api, 'src', 'index.ts'));
    await fs.access(path.join(web, 'src', 'index.ts'));
  });

  test('a changed file is recorded against its own folder', async () => {
    const out = await inWorkspace(() => executeServerTool('save_file', { path: '@api/src/saved.ts', content: 'a\n' }));
    assert.equal(out.codeChange.path, 'src/saved.ts');
    assert.equal(path.resolve(out.codeChange.workspacePath), api);
    const command = await inWorkspace(() => executeServerTool('execute_command', { command: 'echo hi', cwd: '@api' }));
    assert.match(String(command.result ?? command), /hi/);
  });

  test('locks name every folder a call may change', () => {
    const added = getAddedFolders(web);
    const roots = (name, args) => mutationRoots(name, args, web, added).sort();
    assert.deepEqual(roots('save_file', { path: 'a.ts' }), [web]);
    assert.deepEqual(roots('save_file', { path: '@api/a.ts' }), [api]);
    assert.deepEqual(roots('move_file', { source: 'a.ts', destination: path.join(api, 'a.ts') }), [web, api].sort());
    assert.deepEqual(roots('execute_command', { command: 'npm test' }), [web]);
    assert.deepEqual(roots('execute_command', { command: 'npm test', cwd: '@api' }), [api]);
    assert.deepEqual(roots('execute_command', { command: `cp a.ts "${api.replaceAll('\\', '/')}/a.ts"` }), [web, api].sort());
    assert.deepEqual(roots('git_commit', { repo: '@api', message: 'x' }), [api]);
    assert.deepEqual(roots('git_commit', { message: 'x' }), [web]);
  });

  test('a folder removed during a turn is refused at the next call', async () => {
    const dispatch = createInProcessToolDispatch({ cwd: web, modeId: 'general', permissionLevel: 'auto' }).execute;
    const target = path.join(api, 'src', 'turn.ts');
    const call = (content) => inWorkspace(() => dispatch('save_file', { path: target, content }, { toolCallId: 'c' }).catch(() => null));
    await call('one');
    assert.equal(await fs.readFile(target, 'utf8'), 'one');
    await removeWorkspaceFolder(web, 'api');
    try {
      await call('two');
      assert.equal(await fs.readFile(target, 'utf8'), 'one');
    } finally { await addWorkspaceFolder(web, api); }
    await call('three');
    assert.equal(await fs.readFile(target, 'utf8'), 'three');
  });

  test('output paths are relative at home and absolute elsewhere', () => inWorkspace(() => {
    assert.equal(toWorkspacePath(path.join(web, 'src', 'index.ts')), 'src/index.ts');
    assert.equal(toWorkspacePath(web), '.');
    assert.equal(toWorkspacePath(path.join(api, 'src')), path.join(api, 'src').replaceAll('\\', '/'));
  }));
});

describe('repositories across folders', () => {
  test('ids carry the folder, and paths find their repo', async () => {
    for (const cwd of [web, api]) {
      git(cwd, 'init', '-q', '-b', 'main');
      git(cwd, 'add', 'src');
      git(cwd, 'commit', '-qm', 'init');
    }
    await fs.mkdir(path.join(api, 'services', 'auth'), { recursive: true });
    git(path.join(api, 'services', 'auth'), 'init', '-q', '-b', 'main');
    invalidateWorkspaceRepos();
    assert.deepEqual((await discoverWorkspaceRepos(web)).map((repo) => repo.id), ['.'], 'added folders are opt-in');
    const repos = await discoverWorkspaceRepos(web, { folders: getAddedFolders(web) });
    assert.deepEqual(repos.map((repo) => repo.id), ['.', '@api', '@api/services/auth']);
    await inWorkspace(async () => {
      assert.equal((await resolveRepoCwd({})).cwd, web);
      assert.equal((await resolveRepoCwd({ repo: '@api' })).cwd, api);
      const byPath = await resolveRepoCwd({ path: '@api/src/index.ts' });
      assert.deepEqual([byPath.cwd, byPath.relPath], [api, 'src/index.ts']);
    });
    const status = await inWorkspace(() => executeServerTool('git_status', { repo: '@api' }));
    assert.match(String(status.result ?? status), /main/);
  });

  test('two folders of one repository are listed once', async () => {
    const mono = path.join(base, 'mono');
    const [left, right] = [path.join(mono, 'left'), path.join(mono, 'right')];
    for (const dir of [left, right]) await fs.mkdir(dir, { recursive: true });
    git(mono, 'init', '-q');
    await addWorkspaceFolder(left, right);
    const repos = await discoverWorkspaceRepos(left, { folders: getAddedFolders(left) });
    assert.deepEqual(repos.map((repo) => repo.id), ['.']);
    await runWithViewWorkspace(left, async () => {
      assert.equal((await resolveRepoCwd({ path: path.join(right, 'a.ts') })).repo.id, '.');
    });
  });
});
