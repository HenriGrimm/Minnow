/**
 * LSP command resolution — managed dir and $minnow: tokens.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { setAppRoot } from '../../server/workspace/root.js';
import {
  getManagedLspServersDir,
  resolveLspExecutable,
  resolveLspSpawnArgv,
} from '../../server/lsp/resolve-command.js';
import { applyNodeRuntimeEnv } from '../../server/lsp/node-runtime.js';

const APP_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

describe('resolveLspSpawnArgv managed dir', () => {
  /** @type {string} */
  let tempHome;

  before(async () => {
    tempHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'minnow-lsp-resolve-'));
    process.env.MINNOW_HOME = tempHome;
    resetMinnowHomeCache();
    setAppRoot(APP_ROOT);

    const managed = path.join(tempHome, 'lsp-servers');
    await fsp.mkdir(path.join(managed, 'node_modules', 'pyright'), { recursive: true });
    await fsp.writeFile(
      path.join(managed, 'package.json'),
      JSON.stringify({ name: 'minnow-lsp-managed', private: true }),
      'utf8',
    );
    const appPyright = path.join(APP_ROOT, 'node_modules', 'pyright', 'langserver.index.js');
    if (fs.existsSync(appPyright)) {
      await fsp.cp(appPyright, path.join(managed, 'node_modules', 'pyright', 'langserver.index.js'));
      await fsp.writeFile(
        path.join(managed, 'node_modules', 'pyright', 'package.json'),
        JSON.stringify({ name: 'pyright', version: '0.0.0-test' }),
        'utf8',
      );
    }
  });

  after(async () => {
    delete process.env.MINNOW_HOME;
    resetMinnowHomeCache();
    await fsp.rm(tempHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('exposes managed lsp-servers directory under MINNOW_HOME', () => {
    assert.equal(getManagedLspServersDir(), path.join(tempHome, 'lsp-servers'));
  });

  it('resolves $minnow:pyright-langserver to node + cli when pyright is available', () => {
    const appPyright = path.join(APP_ROOT, 'node_modules', 'pyright', 'langserver.index.js');
    if (!fs.existsSync(appPyright)) {
      console.log('skip: pyright not installed in app node_modules');
      return;
    }
    const { argv, displayBin } = resolveLspSpawnArgv(['$minnow:pyright-langserver']);
    assert.equal(argv[0], process.execPath);
    assert.match(argv[1], /langserver\.index\.js$/);
    assert.ok(argv.includes('--stdio'));
    assert.equal(displayBin, 'pyright-langserver');
    const managedRoot = path.join(tempHome, 'lsp-servers', 'node_modules', 'pyright');
    assert.ok(
      !argv[1].includes(managedRoot),
      'app bundle must win over ~/.minnow/lsp-servers managed prefix',
    );
  });

  it('resolves typescript $minnow token when app bundle exists', () => {
    const tlsCli = path.join(
      APP_ROOT,
      'node_modules',
      'typescript-language-server',
      'lib',
      'cli.mjs',
    );
    if (!fs.existsSync(tlsCli)) {
      console.log('skip: typescript-language-server not installed');
      return;
    }
    const { argv, displayBin } = resolveLspSpawnArgv([
      '$minnow:typescript-language-server',
    ]);
    assert.equal(argv[0], process.execPath);
    assert.match(argv[1], /cli\.mjs$/);
    assert.equal(displayBin, 'typescript-language-server');
  });

  it('resolves vscode HTML/CSS tokens (v4 layout under lib/*-language-server/node)', () => {
    const htmlMain = path.join(
      APP_ROOT,
      'node_modules',
      'vscode-langservers-extracted',
      'lib',
      'html-language-server',
      'node',
      'htmlServerMain.js',
    );
    const cssMain = path.join(
      APP_ROOT,
      'node_modules',
      'vscode-langservers-extracted',
      'lib',
      'css-language-server',
      'node',
      'cssServerMain.js',
    );
    if (!fs.existsSync(htmlMain) || !fs.existsSync(cssMain)) {
      console.log('skip: vscode-langservers-extracted not installed');
      return;
    }
    const html = resolveLspSpawnArgv(['$minnow:vscode-html-language-server']);
    assert.equal(html.argv[0], process.execPath);
    assert.equal(html.argv[1], htmlMain);
    assert.ok(html.argv.includes('--stdio'));

    const css = resolveLspSpawnArgv(['$minnow:vscode-css-language-server']);
    assert.equal(css.argv[0], process.execPath);
    assert.equal(css.argv[1], cssMain);
    assert.ok(css.argv.includes('--stdio'));
  });

  it('resolves $minnow:graphql-lsp with stream IPC (not stdio)', () => {
    const gqlCli = path.join(
      APP_ROOT,
      'node_modules',
      'graphql-language-service-cli',
      'bin',
      'graphql.js',
    );
    if (!fs.existsSync(gqlCli)) {
      console.log('skip: graphql-language-service-cli not installed');
      return;
    }
    const { argv, displayBin } = resolveLspSpawnArgv(['$minnow:graphql-lsp']);
    assert.equal(argv[0], process.execPath);
    assert.equal(argv[1], gqlCli);
    assert.deepEqual(argv.slice(2), ['server', '-m', 'stream']);
    assert.equal(displayBin, 'graphql-lsp');
  });
});

describe('node runtime for bundled language servers', () => {
  it('maps a bare node command to the runtime Minnow itself runs on', () => {
    assert.equal(resolveLspExecutable('node'), process.execPath);
    assert.equal(resolveLspExecutable('node.exe'), process.execPath);
  });

  it('rewrites custom ["node", script] commands to the runtime executable', () => {
    const { argv, displayBin } = resolveLspSpawnArgv(['node', 'server.js', '--stdio']);
    assert.deepEqual(argv, [process.execPath, 'server.js', '--stdio']);
    assert.equal(displayBin, 'node');
  });

  it('leaves the spawn env alone when the server process is plain node', () => {
    const env = applyNodeRuntimeEnv({ PATH: '/usr/bin' }, process.execPath);
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  });

  it('sets ELECTRON_RUN_AS_NODE only for the Electron binary', () => {
    const hadElectron = 'electron' in process.versions;
    process.versions.electron = '43.0.0-test';
    try {
      const asNode = applyNodeRuntimeEnv({ PATH: '/usr/bin' }, process.execPath);
      assert.equal(asNode.ELECTRON_RUN_AS_NODE, '1');
      assert.equal(asNode.PATH, '/usr/bin');

      const nativeServer = applyNodeRuntimeEnv({ PATH: '/usr/bin' }, 'rust-analyzer');
      assert.equal(nativeServer.ELECTRON_RUN_AS_NODE, undefined);
    } finally {
      if (!hadElectron) delete process.versions.electron;
    }
  });
});
