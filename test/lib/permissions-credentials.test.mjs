/**
 * Other tools' sign-ins are high risk (they ask in Manual and Auto, and a chat
 * grant never covers them), however the agent spells the path: a file tool, a
 * shell path, a `cd` followed by a relative name, or an environment variable.
 * Minnow's own copies of those sign-ins are on the floor.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { classifyShellCommand, classifyToolCall, decidePermission } from '../../src/lib/permissions.mjs';

const WS = '/Users/me/project';
const HOME = '/Users/me';
const MH = `${HOME}/.minnow`;
const opts = { workspaceRoots: [WS], homeDir: HOME, minnowHome: MH };
const WIN_HOME = 'C:/Users/me';
const winOpts = { workspaceRoots: ['C:/Users/me/project'], homeDir: WIN_HOME, minnowHome: `${WIN_HOME}/.minnow` };

const action = (name, args, o = opts) => classifyToolCall(name, args, o);
const decide = (level, name, args, o = opts, ctx) => decidePermission(level, action(name, args, o), ctx).decision;
const shell = (command, o = opts) => classifyShellCommand(command, { workspaceRoot: o.workspaceRoots[0], homeDir: o.homeDir, minnowHome: o.minnowHome, envDirs: o.envDirs });

describe('third-party credential files', () => {
  const posix = [
    `${HOME}/.config/git/credentials`,
    `${HOME}/.config/glab-cli/config.yml`,
    `${HOME}/.config/github-copilot/apps.json`,
    `${HOME}/.claude.json`,
    `${HOME}/.cursor/auth.json`,
    `${HOME}/.config/cursor/auth.json`,
    `${HOME}/.gemini/oauth_creds.json`,
    `${HOME}/.config/gcloud/application_default_credentials.json`,
    `${HOME}/.azure/msal_token_cache.json`,
    `${HOME}/.aws/sso/cache/abc.json`,
    `${HOME}/.cargo/credentials.toml`,
    `${HOME}/.m2/settings-security.xml`,
    `${HOME}/.gradle/gradle.properties`,
    `${HOME}/Library/Application Support/com.vercel.cli/auth.json`,
    `${HOME}/.config/netlify/config.json`,
    `${HOME}/.fly/config.yml`,
    `${HOME}/.wrangler/config/default.toml`,
    `${HOME}/.config/configstore/firebase-tools.json`,
    `${HOME}/.terraform.d/credentials.tfrc.json`,
    `${HOME}/.vault-token`,
    `${HOME}/.pgpass`,
    `${HOME}/.cache/huggingface/token`,
    `${HOME}/.local/share/keyrings/login.keyring`,
    `${HOME}/.config/google-chrome/Default/Login Data`,
    `${HOME}/.mozilla/firefox/abc.default/logins.json`,
    `${HOME}/.bash_history`,
    `${HOME}/.zsh_history`,
    `${HOME}/.local/share/fish/fish_history`,
  ];
  const windows = [
    `${WIN_HOME}/AppData/Roaming/Cursor/auth.json`,
    `${WIN_HOME}/AppData/Roaming/Cursor/User/globalStorage/state.vscdb`,
    `${WIN_HOME}/_netrc`,
    `${WIN_HOME}/AppData/Roaming/NuGet/NuGet.Config`,
    `${WIN_HOME}/AppData/Roaming/com.vercel.cli/Data/auth.json`,
    `${WIN_HOME}/AppData/Roaming/netlify/Config/config.json`,
    `${WIN_HOME}/AppData/Roaming/Microsoft/Credentials/ABCDEF`,
    `${WIN_HOME}/AppData/Local/Google/Chrome/User Data/Default/Network/Cookies`,
    `${WIN_HOME}/AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine/ConsoleHost_history.txt`,
  ];

  test('file tools ask in Manual and Auto, and a chat grant does not cover them', () => {
    for (const path of posix) {
      const a = action('read_file', { path });
      assert.equal(a.risk, 'high', path);
      assert.equal(a.floor, false, path);
      assert.equal(decidePermission('auto', a, { grants: [a.grant?.key] }).decision, 'ask', path);
      assert.equal(decidePermission('full', a).decision, 'allow', path);
    }
    for (const path of windows) {
      assert.equal(action('read_file', { path }, winOpts).risk, 'high', path);
    }
  });

  test('shell paths with home and environment-variable spellings are high risk', () => {
    for (const command of [
      'cat ~/.config/git/credentials',
      'cat ~/.bash_history',
      'cat $XDG_CONFIG_HOME/glab-cli/config.yml',
      'cat ${CODEX_HOME}/auth.json',
    ]) {
      assert.equal(shell(command).risk, 'high', command);
    }
    for (const command of [
      'type %APPDATA%\\Cursor\\auth.json',
      'Get-Content $env:APPDATA\\Cursor\\auth.json',
      'Get-Content "$env:LOCALAPPDATA/Google/Chrome/User Data/Default/Network/Cookies"',
      'type %USERPROFILE%\\_netrc',
    ]) {
      assert.equal(shell(command, winOpts).risk, 'high', command);
    }
  });

  test('a moved APPDATA is matched where it really is', () => {
    const moved = { ...winOpts, envDirs: { APPDATA: 'D:/Profiles/me/Roaming' } };
    assert.equal(shell('type %APPDATA%\\Cursor\\auth.json', moved).risk, 'high');
    assert.equal(action('execute_command', { command: 'cat $env:APPDATA/Cursor/auth.json' }, moved).external, true);
  });

  test('a path rooted in an unknown variable counts as outside the project', () => {
    assert.equal(shell('cat $BUILD_DIR/out.txt').external, true);
    assert.equal(decide('manual', 'execute_command', { command: 'cat $BUILD_DIR/out.txt' }), 'ask');
  });
});

describe('cd does not hide where a command reads', () => {
  test('relative names after cd are checked against the folder cd went to', () => {
    for (const command of ['cd ~/.ssh && cat id_rsa', 'cd ~ && cat .git-credentials', 'cd ~/.config/gh; cat hosts.yml',
      'pushd ~/.aws && cat credentials']) {
      const a = action('execute_command', { command });
      assert.equal(a.risk, 'high', command);
      for (const level of ['manual', 'auto']) assert.equal(decidePermission(level, a).decision, 'ask', `${level}: ${command}`);
    }
  });

  test('reading after cd outside the project asks in Manual, like a file tool would', () => {
    assert.equal(decide('manual', 'execute_command', { command: 'cd /etc && cat passwd' }), 'ask');
    assert.equal(decide('manual', 'execute_command', { command: 'cd .. && cat other/notes.txt' }), 'ask');
    assert.equal(decide('auto', 'execute_command', { command: 'cd /etc && cat passwd' }), 'allow');
    assert.equal(decide('manual', 'execute_command', { command: 'cd src && cat index.ts' }), 'allow');
  });

  test('changing things after cd outside the project asks in Auto', () => {
    assert.equal(decide('auto', 'execute_command', { command: 'cd ../other && npm install' }), 'ask');
    assert.equal(decide('auto', 'execute_command', { command: 'cd packages/web && npm install' }), 'allow');
  });
});

describe('secrets named inside the project', () => {
  test('shell reads of .env ask like read_file does; search patterns and messages stay text', () => {
    assert.equal(action('execute_command', { command: 'cat .env' }).risk, 'high');
    assert.equal(action('execute_command', { command: `cat ${WS}/.env.local` }).risk, 'high');
    assert.equal(action('execute_command', { command: 'cat .env.example' }).risk, 'low');
    for (const command of ['grep -rn "server.key" src', 'rg id_rsa', 'git grep -n .env', 'echo .env', 'git log -S id_rsa']) {
      assert.equal(action('execute_command', { command }).risk, 'low', command);
    }
    assert.equal(action('read_file', { path: 'src/auth.json' }).risk, 'low');
  });
});

describe("floor: Minnow's copies of CLI sign-ins", () => {
  test('agent CLI homes under the Minnow home are denied at every level', () => {
    for (const path of [
      `${MH}/cli-sessions/${'a'.repeat(64)}/native/auth.json`,
      `${MH}/tmp/codex-app-server/conversation-1/auth.json`,
      `${MH}/tmp/agent-cli/session-1/claude-mcp.json`,
    ]) {
      for (const level of ['manual', 'auto', 'full']) assert.equal(decide(level, 'read_file', { path }), 'deny', `${level}: ${path}`);
    }
    assert.equal(decide('full', 'execute_command', { command: 'cat ~/.minnow/cli-sessions/*/native/auth.json' }), 'deny');
    assert.equal(decide('full', 'read_file', { path: `${MH}/tmp/other.txt` }), 'allow');
  });
});
