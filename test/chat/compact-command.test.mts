import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseCompactSlashInput } from '../../src/chat/context/parse-compact-command.ts';

/**
 * Server chats compact automatically. `/compact` is still parsed so the
 * composer can answer it locally instead of sending it to the model as a skill.
 */
describe('/compact command', () => {
  test('parses the command, focus notes, and aliases without accepting partial tokens', () => {
    assert.deepEqual(parseCompactSlashInput('/compact'), { notes: null });
    assert.deepEqual(parseCompactSlashInput('/compress keep decisions'), {
      notes: 'keep decisions',
    });
    assert.deepEqual(parseCompactSlashInput('/summarize'), { notes: null });
    assert.equal(parseCompactSlashInput('/compacted'), null);
    assert.equal(parseCompactSlashInput('compact'), null);
  });
});
