/**
 * Bugs that a second workspace root would amplify. Each of these failed before
 * multi-folder workspaces were built.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { guardCdOutsideWorktree } from '../../server/tools/cwd-guard.js';
import { classifyShellCommand, classifyToolCall, decidePermission } from '../../src/lib/permissions.mjs';

const ROOT = 'C:\\Dev\\web';

describe('cd guard', () => {
  test('a quoted target with spaces is read whole', () => {
    const out = guardCdOutsideWorktree('cd "C:/My Projects/web" && npm test', ROOT);
    assert.equal(out.redirected, true);
    assert.equal(out.originalTarget, 'C:/My Projects/web');
    assert.equal(out.command, `cd "${ROOT}" && npm test`);
  });

  test('the separator is kept exactly once', () => {
    assert.equal(guardCdOutsideWorktree('cd C:\\Other && npm test', ROOT).command, `cd "${ROOT}" && npm test`);
    assert.equal(guardCdOutsideWorktree("cd 'C:\\Other'; npm test", ROOT).command, `cd "${ROOT}" ; npm test`);
    assert.equal(guardCdOutsideWorktree('cd /elsewhere || exit 1', '/w').command, 'cd "/w" || exit 1');
  });

  test('a quoted path inside the root is left alone', () => {
    const command = 'cd "C:/My Projects/web/src" && npm test';
    assert.deepEqual(guardCdOutsideWorktree(command, 'C:\\My Projects\\web'), { command, redirected: false });
  });

  test('`..` cannot climb out of the root', () => {
    assert.equal(guardCdOutsideWorktree('cd C:/Dev/web/../other && ls', ROOT).redirected, true);
    assert.equal(guardCdOutsideWorktree('cd C:/Dev/web/src/.. && ls', ROOT).redirected, false);
  });

  test('cmd and Git Bash spellings of the same path match', () => {
    assert.equal(guardCdOutsideWorktree('cd /d C:\\Dev\\web\\src && dir', ROOT).redirected, false);
    assert.equal(guardCdOutsideWorktree('cd /c/Dev/web/src && ls', ROOT).redirected, false);
  });

  test('every allowed root is respected', () => {
    const roots = [ROOT, 'D:\\work\\api'];
    assert.equal(guardCdOutsideWorktree('cd D:/work/api && npm test', roots).redirected, false);
    const out = guardCdOutsideWorktree('cd D:/work/apiary && npm test', roots);
    assert.equal(out.command, `cd "${ROOT}" && npm test`);
  });
});

describe('path classification', () => {
  test('Windows drive paths compare without case', () => {
    const action = classifyToolCall('save_file', { path: 'C:/Dev/web/a.ts' }, { workspaceRoots: ['c:\\dev\\web'] });
    assert.equal(action.external, false);
    assert.equal(action.title, 'Edit a.ts');
    assert.equal(decidePermission('auto', action).decision, 'allow');
  });

  test('POSIX paths still compare with case', () => {
    assert.equal(classifyToolCall('save_file', { path: '/Dev/Web/a.ts' }, { workspaceRoots: ['/dev/web'] }).external, true);
  });

  test("the key floor can't be sidestepped with different letter case", () => {
    const action = classifyToolCall('read_file', { path: 'C:/USERS/me/.MINNOW/.KEY' }, { workspaceRoots: [ROOT], homeDir: 'C:\\Users\\me' });
    assert.equal(action.floor, true);
  });

  test('rm inside a second root is as routine as inside the first', () => {
    const roots = ['C:/Dev/web', 'D:/work/api'];
    const rm = (command) => classifyToolCall('execute_command', { command }, { workspaceRoots: roots }).risk;
    assert.equal(rm('rm -rf C:/Dev/web/dist'), 'low');
    assert.equal(rm('rm -rf D:/work/api/dist'), 'low');
    assert.equal(rm('rm -rf D:/work/api'), 'high', 'a workspace folder itself is never routine');
    assert.equal(rm('rm -rf D:/work/other'), 'high');
  });

  test('relative rm targets resolve from the command cwd', () => {
    const options = { workspaceRoots: ['C:/Dev/web', 'D:/work/api'] };
    const risk = (command, cwd) => classifyToolCall('execute_command', { command, cwd }, options).risk;
    assert.equal(risk('rm -rf ../web', 'D:/work/api'), 'high');
    assert.equal(risk('rm -rf dist', 'D:/work/api'), 'low');
  });

  test('shell commands may name any root', () => {
    const shell = classifyShellCommand('node D:/work/api/build.js', { workspaceRoots: ['C:/Dev/web', 'D:/work/api'] });
    assert.equal(shell.external, false);
    assert.equal(shell.risk, 'low');
  });
});
