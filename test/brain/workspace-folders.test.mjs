/**
 * Memory and code search in a workspace with added folders: every folder is
 * searched, answers say where they come from, and each folder keeps its own records.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { getBrainDir, brainWorkspaceKeyFromPath } from '../../server/brain/paths.js';
import { repoMapInFolders, splitBudget } from '../../server/brain/code/folders.js';
import { repoMap } from '../../server/brain/code/query.js';
import { estimateTokens } from '../../server/brain/code/rank.js';
import {
  closeCodeDbForTests, getCodeDb, MAX_OPEN_CODE_DBS, openCodeDbCountForTests, upsertEdge, upsertFileHash, withCodeDb, writeFileSymbols,
} from '../../server/brain/code/schema.js';
import { handleBrainRequest, initBrainApi } from '../../server/brain/routes.js';
import { clearMemoryProjectCache } from '../../server/brain/memory/scope.js';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { closeSessionsDb } from '../../server/config/sessions-db.js';
import { readConfigJson, writeConfigJson } from '../../server/config/store.js';
import { shutdownAllLsp } from '../../server/lsp/manager.js';
import { executeServerTool } from '../../server/runtime/tools-middleware.js';
import { addWorkspaceFolder, removeWorkspaceFolder } from '../../server/workspace/folders.js';
import { setWorkspaceRoot } from '../../server/workspace/root.js';

const previousHome = process.env.MINNOW_HOME;
const call = async (name, args, options) => (await executeServerTool(name, args, options)).result;
const idOf = (text) => text.match(/id: ([0-9a-f-]{36})/)?.[1];
const slashed = (value) => value.replace(/\\/g, '/');

let base; let web; let api;

/** A folder with indexed symbols: `{ 'src/a.js': ['login', 'helper'] }`, one line each. */
async function indexed(dir, files, calls = []) {
  const repo = brainWorkspaceKeyFromPath(dir);
  const db = getCodeDb(repo);
  for (const [file, names] of Object.entries(files)) {
    const full = path.join(dir, file);
    await fs.mkdir(path.dirname(full), { recursive: true });
    const text = names.map((name) => `function ${name}() { return '${path.basename(dir)}'; }`).join('\n');
    await fs.writeFile(full, text);
    writeFileSymbols(db, repo, file, names.map((name, line) => ({
      id: `${repo}:${name}`, repo, kind: 'function', name, file, line_start: line + 1, line_end: line + 1,
      signature: `function ${name}()`, doc: '', content_hash: name, pagerank: 1 / (line + 2), usage_count: 0,
    })));
    upsertFileHash(db, repo, file, createHash('sha256').update(text, 'utf8').digest('hex'), (await fs.stat(full)).mtimeMs);
  }
  for (const [from, to] of calls) upsertEdge(db, `${repo}:${from}`, `${repo}:${to}`, 'calls');
  return dir;
}

async function folder(...parts) {
  const full = path.join(base, ...parts);
  await fs.mkdir(full, { recursive: true });
  return full;
}

/** Every stored memory file and its bytes. */
async function memoryFiles() {
  const root = path.join(getBrainDir(), 'pages');
  const names = (await fs.readdir(root, { recursive: true })).filter((name) => name.endsWith('.md')).sort();
  return Promise.all(names.map(async (name) => [name, await fs.readFile(path.join(root, name), 'utf8')]));
}

before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-brain-folders-')));
  process.env.MINNOW_HOME = await folder('home');
  resetMinnowHomeCache();
  await initBrainApi();
  const config = (await readConfigJson('config.json')) ?? {};
  config.memory = { ...(config.memory ?? {}), enabled: true, embeddings: { enabled: false } };
  config.brain = { ...(config.brain ?? {}), embeddings: { enabled: false } };
  await writeConfigJson('config.json', config);
  web = await folder('one', 'web');
  api = await folder('two', 'api');
  await setWorkspaceRoot(web);
});

after(async () => {
  shutdownAllLsp();
  closeCodeDbForTests();
  closeSessionsDb();
  clearMemoryProjectCache();
  if (previousHome === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = previousHome;
  resetMinnowHomeCache();
  await fs.rm(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe('memory across folders', () => {
  let apiMemory;

  it('searches every folder, says which one, and saves to the one named', async () => {
    await call('memory_save', { title: 'Session tokens live in a cookie', body: 'Set by the web client.', kind: 'decision' });
    const alone = await call('memory_search', { query: 'session tokens' });
    assert.match(alone, / · decision · project · \d{4}-/, 'one folder is not labelled');

    await addWorkspaceFolder(web, api);
    const saved = await call('memory_save', { title: 'Session tokens expire after an hour', body: 'Enforced by the api server.', kind: 'constraint', folder: '@api' });
    assert.match(saved, /^Saved project memory for api:/);
    apiMemory = idOf(saved);

    const found = await call('memory_search', { query: 'session tokens' });
    assert.match(found, / · constraint · project \(@api\) · /);
    assert.match(found, / · decision · project \(web\) · /);
    assert.match(await call('memory_read', { id: apiMemory }), /\nfolder: @api\n/);

    // Without a folder, a save is the main folder's, even for a title api already has.
    assert.match(await call('memory_save', { title: 'Session tokens expire after an hour', body: 'Shown in web.', kind: 'reference' }), /^Saved project memory for web:/);
    assert.match(await call('memory_save', { title: 'x y z', body: 'b', kind: 'reference', folder: '@nope' }), /^Error: Unknown folder "@nope"; this workspace has: web, @api\./);
  });

  it('updates and forgets a memory in the folder it belongs to', async () => {
    const revision = (await call('memory_read', { id: apiMemory })).match(/revision: ([a-f0-9]{64})/)[1];
    const refused = await call('memory_save', { id: apiMemory, expectedRevision: revision, title: 't', body: 'b', kind: 'constraint', folder: '.' });
    assert.match(refused, /^Error: Memory .* belongs to @api/);
    await call('memory_save', { id: apiMemory, expectedRevision: revision, title: 'Session tokens expire after two hours', body: 'Changed.', kind: 'constraint' });
    const files = (await memoryFiles()).filter(([, text]) => text.includes('two hours'));
    assert.equal(files.length, 1);
    assert.match(files[0][0], /projects[\\/]api--/);
  });

  it('lists every folder for the Memories page and adds to the chosen one', async () => {
    const server = createServer((req, res) => void handleBrainRequest(req, res, new URL(req.url, 'http://x').pathname));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/brain/memories`;
    const list = async () => (await fetch(`${url}?workspaceRoot=${encodeURIComponent(web)}`)).json();
    try {
      const listing = await list();
      assert.deepEqual(listing.folders, [{ id: '.', name: 'web' }, { id: 'api', name: 'api' }]);
      assert.equal(listing.memories.find(({ id }) => id === apiMemory).folder, 'api');
      const added = await (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceRoot: web, folder: 'api', title: 'Deploys run from main', body: 'Only api.', kind: 'reference' }) })).json();
      assert.equal(added.folder, 'api');
      await removeWorkspaceFolder(web, 'api');
      const alone = await list();
      assert.equal(alone.folders, undefined);
      assert.ok(alone.memories.every((memory) => memory.folder === undefined && memory.id !== apiMemory));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('adding and removing a folder leaves every memory as it was', async () => {
    const before = await memoryFiles();
    await addWorkspaceFolder(web, api);
    await call('memory_search', { query: 'session tokens' });
    await removeWorkspaceFolder(web, 'api');
    assert.doesNotMatch(await call('memory_search', { query: 'session tokens' }), /two hours/);
    assert.deepEqual(await memoryFiles(), before);
  });

  it('folders of one repository are one project', async () => {
    const repo = await folder('three', 'mono');
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    git(repo, 'init', '-q');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    const tree = path.join(base, 'four', 'mono-fix');
    await fs.mkdir(path.dirname(tree), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', 'fix', tree);
    await addWorkspaceFolder(repo, tree);
    const at = { workspaceRoot: repo };
    await call('memory_save', { title: 'Lockfile is committed', body: 'Always.', kind: 'constraint' }, at);
    const found = await call('memory_search', { query: 'lockfile committed' }, at);
    assert.match(found, /^1 matching memory/);
    assert.match(found, /project \(mono, @mono-fix\)/);
  });
});

describe('code search across folders', () => {
  const one = {};

  before(async () => {
    await indexed(web, { 'src/auth.js': ['login', 'renderLogin', 'loginButton'] }, [['renderLogin', 'login']]);
    await indexed(api, { 'src/auth.js': ['login', 'serve'] }, [['serve', 'login']]);
    for (const [tool, args] of [['find_symbol', { query: 'login' }], ['who_calls', { symbol: 'login' }], ['read_symbol', { symbol: 'login' }], ['repo_map', {}]]) {
      one[tool] = await call(tool, args);
    }
    await addWorkspaceFolder(web, api);
  });

  it('answers for one folder exactly as before', async () => {
    assert.equal(one.find_symbol.split('\n')[0], '3 match(es) for "login":');
    assert.ok(one.find_symbol.includes('\nsrc/auth.js:1 function login()'));
    assert.equal(one.who_calls, '1 caller(s) of login:\nsrc/auth.js\n  2 renderLogin');
    assert.equal(one.read_symbol, "src/auth.js:1-1  function login()\n\n1: function login() { return 'web'; }");
    assert.equal(one.repo_map, (await repoMap({ tokenBudget: 4000 })).text);
    await removeWorkspaceFolder(web, 'api');
    for (const [tool, args] of [['find_symbol', { query: 'login' }], ['who_calls', { symbol: 'login' }], ['read_symbol', { symbol: 'login' }], ['repo_map', {}]]) {
      assert.equal(await call(tool, args), one[tool], tool);
    }
    await addWorkspaceFolder(web, api);
  });

  it('find_symbol merges the same name from both folders within the limit', async () => {
    const rows = (await call('find_symbol', { query: 'login', limit: 3 })).split('\n');
    assert.equal(rows[0], '3 match(es) for "login":');
    assert.equal(rows[1], 'src/auth.js:1 function login()', 'the main folder first');
    assert.equal(rows[2], `${slashed(api)}/src/auth.js:1 function login()`, 'then the other exact name, before partial ones');
    assert.equal(rows.length, 4);
    const only = await call('find_symbol', { query: '@api/login' });
    assert.ok(only.includes(`${slashed(api)}/src/auth.js:1`) && !only.includes('\nsrc/auth.js'));
  });

  it('who_calls keeps the callers of same-named symbols apart', async () => {
    const at = `${slashed(api)}/src/auth.js`;
    assert.equal(await call('who_calls', { symbol: 'login' }),
      `1 caller(s) of login (src/auth.js:1):\nsrc/auth.js\n  2 renderLogin\n\n1 caller(s) of login (${at}:1):\n${at}\n  2 serve`);
    assert.equal(await call('who_calls', { symbol: '@api/login' }), `1 caller(s) of login:\n${at}\n  2 serve`);
  });

  it('read_symbol reads the main folder and points at the other definition', async () => {
    const at = `${slashed(api)}/src/auth.js`;
    const text = await call('read_symbol', { symbol: 'login' });
    assert.ok(text.includes("1: function login() { return 'web'; }"));
    assert.ok(text.includes(`Also defined at ${at}:1 (@api/login)`));
    assert.equal(await call('read_symbol', { symbol: '@api/login' }), `${at}:1-1  function login()\n\n1: function login() { return 'api'; }`);
    assert.match(await call('read_symbol', { symbol: path.join(api, 'src', 'auth.js') }), /return 'api'/);
    assert.match(await call('read_symbol', { symbol: 'serve' }), /return 'api'/, 'a name only the other folder has');
  });

  it('repo_map covers both folders in one budget', async () => {
    const map = await call('repo_map', {});
    assert.ok(map.indexOf('## src/auth.js') < map.indexOf(`## ${slashed(api)}/src/auth.js`));
    const focused = await call('repo_map', { focus: '@api' });
    assert.ok(!focused.includes('## src/auth.js') && focused.includes('serve'));
    const many = await folder('five', 'many');
    await indexed(many, Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/f${i}.js`, [`alpha${i}`, `beta${i}`]])));
    await addWorkspaceFolder(web, many);
    const small = await repoMapInFolders({ tokenBudget: 200 });
    assert.ok(estimateTokens(small.text) <= 215, `${estimateTokens(small.text)} tokens`);
    assert.ok(small.text.includes('## src/auth.js') && small.text.includes('serve') && small.text.includes('truncated'));
    await removeWorkspaceFolder(web, 'many');
  });

  it('keeps half of the budget for the main folder and hands on what is not used', () => {
    assert.deepEqual(splitBudget([1000, 1000, 10], [1, 0, 0], 400), [245, 145, 10]);
    assert.deepEqual(splitBudget([50, 1000], [1, 0], 400), [50, 350]);
    assert.deepEqual(splitBudget([1000], [1], 400), [400]);
  });

  it('the code map for prompts puts the main folder first in the same budget', async () => {
    const map = await repoMap({ profile: 'injection', tokenBudget: 200, skipStalenessCheck: true });
    assert.ok(map.text.indexOf('src/auth.js:1') < map.text.indexOf(`${slashed(api)}/src/auth.js:1`));
    assert.ok(map.tokenEstimate <= 200);
    const focused = await repoMap({ profile: 'injection', tokenBudget: 200, focus: 'api', skipStalenessCheck: true });
    assert.equal(focused.text.split('\n')[1], map.text.split('\n')[1], "the folder's own name is not a match for all of it");
  });

  it('a chat gets the map of its folders, also when only an added one is indexed', async () => {
    const { createChatPreparationAdapters } = await import('../../server/chats/preparation.js');
    const { retrieveCodeMap } = createChatPreparationAdapters();
    const ask = (cwd, workspaceFolders) => retrieveCodeMap({ cwd, query: 'serve', workspaceFolders, composer: { extractCodeMapFocusHints: () => ({ focus: [] }) } });
    const bare = await folder('seven', 'bare');
    const added = [{ id: 'api', name: 'api', path: api, isMain: false }];
    assert.equal(await ask(bare, []), '');
    assert.equal(await ask(bare, [{ ...added[0], path: await folder('seven', 'empty') }]), '');
    assert.ok((await ask(bare, added)).includes(`${slashed(api)}/src/auth.js:1`));
    assert.ok(!(await ask(web, [])).includes(slashed(api)), 'a chat with no added folders sees only its own');
  });

  it('leaves out a folder that is not there and says so', async () => {
    const gone = await indexed(await folder('six', 'gone'), { 'a.js': ['login'] });
    await addWorkspaceFolder(web, gone);
    await fs.rename(gone, `${gone}-away`);
    const text = await call('find_symbol', { query: 'login' });
    assert.match(text, /Not available right now: @gone\.$/);
    const repo = brainWorkspaceKeyFromPath(gone);
    assert.equal(getCodeDb(repo).prepare('SELECT COUNT(*) AS n FROM symbols').get().n, 1, 'its index is kept');
    await removeWorkspaceFolder(web, 'gone');
  });
});

describe('many folders at once', () => {
  it('queries more folders than the open-index cap without closing one in use', async () => {
    const hub = await indexed(await folder('many', 'hub'), { 'a.js': ['shared'] });
    const count = MAX_OPEN_CODE_DBS + 4;
    for (let i = 0; i < count; i += 1) {
      await addWorkspaceFolder(hub, await indexed(await folder('many', `pkg${i}`), { 'a.js': ['shared', `only${i}`] }));
    }
    const at = { workspaceRoot: hub };
    const rounds = await Promise.all(Array.from({ length: 4 }, () => Promise.all([
      call('find_symbol', { query: 'shared', limit: 50 }, at), call('who_calls', { symbol: 'shared' }, at),
      call('read_symbol', { symbol: `only${count - 1}` }, at), call('repo_map', {}, at),
    ])));
    for (const [found, callers, read, map] of rounds) {
      assert.match(found, new RegExp(`^${count + 1} match`));
      assert.equal(callers.match(/No indexed callers of shared/g).length, count + 1);
      assert.match(read, new RegExp(`function only${count - 1}`));
      for (let i = 0; i < count; i += 1) assert.ok(map.includes(`only${i}`), `pkg${i} is in the map`);
    }
    assert.ok(openCodeDbCountForTests() <= MAX_OPEN_CODE_DBS);
  });

  it('a held index outlives the cap and is closed after', async () => {
    closeCodeDbForTests();
    const keys = Array.from({ length: MAX_OPEN_CODE_DBS + 3 }, (_, i) => `held-${i}`);
    let release; const gate = new Promise((resolve) => { release = resolve; });
    const held = keys.map((key) => withCodeDb(key, async (db) => { await gate; return db.prepare('SELECT 1 AS n').get().n; }));
    assert.equal(openCodeDbCountForTests(), keys.length);
    getCodeDb('passing-by');
    release();
    assert.deepEqual(await Promise.all(held), keys.map(() => 1));
    assert.ok(openCodeDbCountForTests() <= MAX_OPEN_CODE_DBS);
  });
});
