/**
 * gh installed while Minnow runs (winget, scoop, the MSI): the boot-time PATH
 * does not have it, so Windows resolution re-reads PATH from the registry and
 * then tries the installers' usual folders.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { beforeEach, describe, test } from 'node:test';

import {
  parseRegistryPathValue,
  resetGhResolutionForTests,
  resolveGhInvocation,
} from '../../server/git/gh-cli.js';
import { ghInstallHint } from '../../server/git/gh-install-hint.js';

const win = path.win32;

describe('resolveGhInvocation on Windows', () => {
  beforeEach(() => resetGhResolutionForTests());

  test('a gh installed after boot is found through the registry PATH', async () => {
    const installed = 'C:\\Program Files\\GitHub CLI';
    const result = await resolveGhInvocation({
      platform: 'win32',
      env: { Path: 'C:\\Windows\\system32;C:\\Windows', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
      readRegistryPath: async () => `C:\\Windows\\system32;C:\\Windows;${installed}`,
      exists: (file) => file === win.join(installed, 'gh.exe'),
    });
    assert.equal(result.command, win.join(installed, 'gh.exe'));
    // gh's own children (git, credential helpers) see the refreshed PATH too, under the existing key.
    assert.deepEqual(Object.keys(result.env ?? {}), ['Path']);
    assert.equal(result.env.Path, `C:\\Windows\\system32;C:\\Windows;${installed}`);
  });

  test('falls back to an installer folder that is not on any PATH yet', async () => {
    const local = 'C:\\Users\\u\\AppData\\Local';
    const links = win.join(local, 'Microsoft', 'WinGet', 'Links');
    const result = await resolveGhInvocation({
      platform: 'win32',
      env: { PATH: 'C:\\Windows', LOCALAPPDATA: local, ProgramFiles: 'C:\\Program Files' },
      readRegistryPath: async () => 'C:\\Windows',
      exists: (file) => file === win.join(links, 'gh.exe'),
    });
    assert.equal(result.command, win.join(links, 'gh.exe'));
    assert.equal(result.env.PATH, `C:\\Windows;${links}`);
  });

  test('a gh already on the process PATH needs no registry read', async () => {
    let reads = 0;
    const result = await resolveGhInvocation({
      platform: 'win32',
      env: { Path: 'C:\\Tools' },
      readRegistryPath: async () => { reads += 1; return ''; },
      exists: (file) => file === 'C:\\Tools\\gh.exe',
    });
    assert.equal(result.command, 'C:\\Tools\\gh.exe');
    assert.equal(result.env, undefined);
    assert.equal(reads, 0);
  });

  test('nothing found leaves the bare name so spawn reports it missing', async () => {
    const result = await resolveGhInvocation({
      platform: 'win32', env: { Path: '' }, readRegistryPath: async () => '', exists: () => false,
    });
    assert.equal(result.command, 'gh');
  });
});

test('registry PATH values expand %VARS% and join machine then user entries', () => {
  const machine = '\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\r\n    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;C:\\Program Files\\GitHub CLI\\\r\n\r\n';
  const user = '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_SZ    %LOCALAPPDATA%\\Microsoft\\WindowsApps;\r\n\r\n';
  const env = { SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' };
  assert.equal(parseRegistryPathValue(machine, env), 'C:\\Windows\\system32;C:\\Program Files\\GitHub CLI\\');
  assert.equal(parseRegistryPathValue(user, env), 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps;');
  assert.equal(parseRegistryPathValue('ERROR: The system was unable to find the specified registry key or value.', env), '');
});

test('the install hint matches the machine running Minnow', () => {
  assert.deepEqual(ghInstallHint('win32'), { command: 'winget install --id GitHub.cli' });
  assert.deepEqual(ghInstallHint('darwin'), { command: 'brew install gh' });
  assert.deepEqual(ghInstallHint('linux'), { url: 'https://cli.github.com' });
});
