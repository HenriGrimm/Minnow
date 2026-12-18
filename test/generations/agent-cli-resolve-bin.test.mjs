import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applyAgentCliCaptureEnv,
  cursorAgentVersionSortKey,
  findAgentCliOnPath,
  resolveAgentCliBin,
  resolveWindowsCmdShim,
  resolveWindowsNpmAgentCliUpdate,
  stripAnsiFromCliText,
  wellKnownAgentCliPaths,
  windowsPathCandidates,
} from '../../server/generations/agent-cli/resolve-bin.js';

test('Windows npm updates target the shim prefix without launching the vendor CLI', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow npm update-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const npmDir = path.join(root, 'node runtime');
  const npmCli = path.join(npmDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  await fs.mkdir(path.dirname(npmCli), { recursive: true });
  await fs.writeFile(npmCli, '');
  await fs.writeFile(path.join(npmDir, 'npm.cmd'), '');
  const env = { PATH: npmDir };
  for (const [kind, packageName] of [['codex', '@openai/codex'], ['claude', '@anthropic-ai/claude-code']]) {
    const packageRoot = path.join(root, 'node_modules', packageName);
    const entry = `bin/${kind}.js`;
    const shim = path.join(root, `${kind}.cmd`);
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: packageName, bin: { [kind]: entry } }));
    await fs.writeFile(shim, `node "%~dp0\\node_modules/${packageName}/${entry}" %*\r\n`);
    const invocation = await resolveWindowsNpmAgentCliUpdate(kind, shim, { env });
    assert.equal(invocation.command, process.execPath);
    assert.deepEqual(invocation.args, [npmCli, 'install', '--global', '--prefix', root,
      '--include=optional', '--no-audit', '--no-fund', `${packageName}@latest`]);
  }
  await fs.writeFile(path.join(root, 'node_modules', '.modules.yaml'), '');
  assert.equal(await resolveWindowsNpmAgentCliUpdate('codex', path.join(root, 'codex.cmd'), { env }), null);
});

test('Windows npm command shims become shell-free Node script invocations', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-agent-cli-shim-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const script = path.join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const shim = path.join(root, 'codex.cmd');
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.writeFile(script, 'process.stdout.write("ok")', 'utf8');
  await fs.writeFile(
    shim,
    '@IF EXIST "%~dp0\\node.exe" (\r\n' +
      '  "%~dp0\\node.exe" "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n' +
      ') ELSE (\r\n' +
      '  node "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n' +
      ')\r\n',
    'utf8',
  );

  const resolved = await resolveWindowsCmdShim(shim);
  assert.equal(resolved.command, process.execPath);
  assert.deepEqual(resolved.argsPrefix, [script]);
  assert.equal(resolved.display, shim);
});

test('Windows PATH candidates follow PATH then PATHEXT order, keeping only spawnable launchers', () => {
  const env = { Path: 'C:\\npm\\prefix;"C:\\Program Files\\nodejs";;', PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS' };
  assert.deepEqual(windowsPathCandidates('codex', env), [
    'C:\\npm\\prefix\\codex.com', 'C:\\npm\\prefix\\codex.exe', 'C:\\npm\\prefix\\codex.cmd',
    'C:\\Program Files\\nodejs\\codex.com', 'C:\\Program Files\\nodejs\\codex.exe', 'C:\\Program Files\\nodejs\\codex.cmd',
  ]);
  assert.deepEqual(windowsPathCandidates('codex.cmd', { PATH: 'D:\\bin' }), ['D:\\bin\\codex.cmd']);
  assert.deepEqual(windowsPathCandidates('..\\codex', env), []);
  assert.deepEqual(windowsPathCandidates('codex', {}), []);
});

test('Windows PATH discovery skips npm POSIX launchers and unwraps its command shim', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-agent-cli-path-'));
  const original = process.env.PATH;
  t.after(async () => { process.env.PATH = original; await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const script = path.join(root, 'cli.mjs');
  await fs.writeFile(script, '// fixture');
  await fs.writeFile(path.join(root, 'minnow-test-cli'), '#!/bin/sh\n');
  await fs.writeFile(path.join(root, 'minnow-test-cli.cmd'), 'node "%~dp0\\cli.mjs" %*\r\n');
  process.env.PATH = `${root}${path.delimiter}${original}`;
  const resolved = await resolveAgentCliBin({ kind: 'codex', binPath: 'minnow-test-cli' });
  assert.equal(resolved.command, process.execPath);
  // Windows runners may report an 8.3 path or different directory casing.
  assert.equal(resolved.argsPrefix.length, 1);
  assert.equal(await fs.realpath(resolved.argsPrefix[0]), await fs.realpath(script));
});

test('current npm _prog command shims unwrap to the package JS entry', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-agent-cli-npm-prog-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const script = path.join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const shim = path.join(root, 'codex.cmd');
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.writeFile(script, 'process.stdout.write("ok")', 'utf8');
  await fs.writeFile(
    shim,
    '@ECHO off\r\n' +
      'GOTO start\r\n' +
      ':find_dp0\r\n' +
      'SET dp0=%~dp0\r\n' +
      'EXIT /b\r\n' +
      ':start\r\n' +
      'SETLOCAL\r\n' +
      'CALL :find_dp0\r\n' +
      'IF EXIST "%dp0%\\node.exe" (\r\n' +
      '  SET "_prog=%dp0%\\node.exe"\r\n' +
      ') ELSE (\r\n' +
      '  SET "_prog=node"\r\n' +
      ')\r\n' +
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    'utf8',
  );

  const resolved = await resolveWindowsCmdShim(shim);
  assert.equal(resolved.command, process.execPath);
  assert.deepEqual(resolved.argsPrefix, [script]);
});

test('Cursor Windows launchers unwrap to the newest bundled node.exe', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-cursor-agent-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const versionDir = path.join(root, 'versions', '2026.09.08-6caf4ff');
  const nodePath = path.join(versionDir, 'node.exe');
  const indexPath = path.join(versionDir, 'index.js');
  await fs.mkdir(versionDir, { recursive: true });
  await fs.writeFile(nodePath, 'fake-node');
  await fs.writeFile(indexPath, 'fake-index');
  const shim = path.join(root, 'cursor-agent.cmd');
  await fs.writeFile(
    shim,
    '@echo off\r\n' +
      '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*\r\n',
    'utf8',
  );

  const resolved = await resolveWindowsCmdShim(shim);
  assert.equal(resolved.command, nodePath);
  assert.deepEqual(resolved.argsPrefix, [indexPath]);
  assert.equal(cursorAgentVersionSortKey('2026.09.08-6caf4ff') < cursorAgentVersionSortKey('2026.09.08-20-24-33-abc'), true);
});

for (const layout of ['nested', 'hoisted', 'legacy', 'missing', 'custom']) {
  test(`Codex Windows npm shim resolves its native payload: ${layout}`, {
    skip: !['x64', 'arm64'].includes(process.arch),
  }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-codex-native-'));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const packageRoot = path.join(root, 'node_modules', '@openai', 'codex');
    const script = path.join(packageRoot, 'bin', 'codex.js');
    await fs.mkdir(path.dirname(script), { recursive: true });
    // Fail if a caller accidentally executes the wrapper instead of its payload.
    await fs.writeFile(script, 'throw new Error("wrapper must not run")');
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: layout === 'custom' ? 'custom-codex' : '@openai/codex',
    }));
    const platformName = `@openai/codex-win32-${process.arch}`;
    const platformRoot = layout === 'hoisted'
      ? path.join(root, 'node_modules', platformName)
      : path.join(packageRoot, 'node_modules', platformName);
    const vendorRoot = layout === 'legacy' ? packageRoot : platformRoot;
    const target = `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`;
    const executable = path.join(vendorRoot, 'vendor', target, 'bin', 'codex.exe');
    if (layout !== 'missing') {
      await fs.mkdir(path.dirname(executable), { recursive: true });
      await fs.writeFile(executable, 'fixture-native-binary');
      if (layout !== 'legacy') await fs.writeFile(path.join(platformRoot, 'package.json'), JSON.stringify({ name: platformName }));
    }
    const shim = path.join(root, 'codex.cmd');
    await fs.writeFile(shim, 'node "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
    const resolved = await resolveWindowsCmdShim(shim);
    const fallback = layout === 'missing' || layout === 'custom';
    if (fallback) assert.equal(resolved.command, process.execPath);
    else assert.equal(await fs.realpath(resolved.command), await fs.realpath(executable));
    assert.deepEqual(resolved.argsPrefix, fallback ? [script] : []);
    assert.equal(resolved.display, shim);
  });
}

test('Cursor discovery uses the vendor install dir when PATH misses it', async (t) => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-cursor-home-'));
  const originalPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = originalPath;
    await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  process.env.PATH = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
    : '/usr/bin';

  const local = path.join(homeDir, 'AppData', 'Local');
  const expected = wellKnownAgentCliPaths('cursor-agent', {
    homeDir,
    env: { LOCALAPPDATA: local, APPDATA: path.join(homeDir, 'AppData', 'Roaming') },
  })[0];
  await fs.mkdir(path.dirname(expected), { recursive: true });
  await fs.writeFile(expected, '@echo off\n');

  const found = await findAgentCliOnPath('cursor-agent', {
    homeDir,
    env: { LOCALAPPDATA: local, APPDATA: path.join(homeDir, 'AppData', 'Roaming') },
  });
  assert.equal(found, expected);
});

test('capture env disables inherited FORCE_COLOR and stripAnsi removes CSI', () => {
  const env = applyAgentCliCaptureEnv({ FORCE_COLOR: '1', PATH: '/bin' }, process.execPath);
  assert.equal(env.FORCE_COLOR, '0');
  assert.equal(env.NO_COLOR, undefined);
  assert.equal(stripAnsiFromCliText('\u001B[32mauto\u001B[0m - Auto'), 'auto - Auto');
});

test('POSIX resolution finds well-known installs under a bare GUI PATH and spawns them by absolute path', { skip: process.platform === 'win32' }, async (t) => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-agent-cli-home-'));
  const originalPath = process.env.PATH;
  t.after(async () => { process.env.PATH = originalPath; await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const bin = path.join(homeDir, '.local', 'bin', 'cursor-agent');
  await fs.mkdir(path.dirname(bin), { recursive: true });
  await fs.writeFile(bin, '#!/bin/sh\n', { mode: 0o755 });
  process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

  const resolved = await resolveAgentCliBin({ kind: 'cursor-agent', homeDir });
  assert.equal(resolved.command, bin);
  assert.deepEqual(resolved.argsPrefix, []);
});

test('POSIX spawn env appends the CLI directory and install dirs so env-node launchers work', { skip: process.platform === 'win32' }, () => {
  const env = applyAgentCliCaptureEnv({ PATH: '/usr/bin:/bin' }, '/Users/me/.nvm/versions/node/v22/bin/codex');
  const dirs = env.PATH.split(path.delimiter);
  assert.deepEqual(dirs.slice(0, 3), ['/usr/bin', '/bin', '/Users/me/.nvm/versions/node/v22/bin']);
  assert.ok(dirs.includes('/opt/homebrew/bin'));
  assert.ok(dirs.includes('/usr/local/bin'));
  assert.equal(new Set(dirs).size, dirs.length);
});
