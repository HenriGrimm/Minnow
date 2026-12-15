/**
 * CLI argv parsing for minnow run.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseRunArgs } from '../../src/headless/argv.ts';

describe('parseRunArgs', () => {
  it('requires --prompt when not using --stdin', () => {
    const parsed = parseRunArgs([]);
    assert.equal(parsed.ok, false);
    if (parsed.ok === false) {
      assert.match(parsed.message, /--prompt/);
    }
  });

  it('parses minimal run flags', () => {
    const parsed = parseRunArgs([
      '--prompt',
      'Say OK',
      '--workspace',
      '.',
      '--mode',
      'build',
    ]);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.options.prompt, 'Say OK');
      assert.equal(parsed.options.workspace, '.');
      assert.equal(parsed.options.modeId, 'build');
      assert.equal(parsed.options.noApproval, false);
    }
  });

  it('parses --allow-chat-create (off by default)', () => {
    const plain = parseRunArgs(['--prompt', 'x']);
    const allowed = parseRunArgs(['--prompt', 'x', '--scheduler-run', '--allow-chat-create']);
    assert.equal(plain.ok && plain.options.allowChatCreate, false);
    assert.equal(allowed.ok && allowed.options.allowChatCreate, true);
  });

  it('rejects orchestrate mode in v1', () => {
    const parsed = parseRunArgs(['--prompt', 'x', '--mode', 'orchestrate']);
    assert.equal(parsed.ok, false);
    if (parsed.ok === false) {
      assert.match(parsed.message, /orchestrate/i);
    }
  });

  it('rejects the retired prompt size flag', () => {
    assert.throws(() => parseRunArgs(['--prompt', 'x', '--profile', 'lite']), { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' });
  });
});

it('--add-dir repeats and needs a workspace to add to', () => {
  const parsed = parseRunArgs(['--prompt', 'x', '--workspace', '.', '--add-dir', '../api', '--add-dir', '../docs']);
  assert.deepEqual(parsed.ok && parsed.options.addDirs, ['../api', '../docs']);
  const alone = parseRunArgs(['--prompt', 'x', '--add-dir', '../api']);
  assert.equal(alone.ok, false);
  const plain = parseRunArgs(['--prompt', 'x', '--workspace', '.']);
  assert.equal(plain.ok && 'addDirs' in plain.options, false);
});
