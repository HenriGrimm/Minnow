import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { handleWorktreeRequest } from '../../server/worktree/middleware.js';
import { isServerToolAvailable } from '../../server/runtime/tools-middleware.js';

test('retired board tools are not dispatchable', () => {
  for (const id of ['check_plan', 'board_provision_infra', 'browser_drive_read_page']) {
    assert.equal(isServerToolAvailable(id), false, id);
  }
  assert.equal(isServerToolAvailable('read_file'), true);
});

test('worktree API rejects retired board operations', async () => {
  for (const op of ['ensure_integration', 'create', 'merge', 'cleanup', 'open_pr']) {
    const req = Readable.from([Buffer.from(JSON.stringify({ op, boardId: 'retired-board' }))]);
    req.method = 'POST';
    let body;
    const res = { setHeader() {}, end(value) { body = JSON.parse(value); } };
    assert.equal(await handleWorktreeRequest(req, res, '/api/worktree'), true);
    assert.equal(res.statusCode, 400);
    assert.equal(body.error, `Unknown worktree op: ${op}`);
  }
});
