import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createPresentationWriter } from '../../server/chats/presentation-writer.js';

function subscriber(options) {
  const res = Object.assign(new EventEmitter(), {
    messages: [], blocked: true, destroyed: false,
    write(text) { this.messages.push(JSON.parse(text.slice(6))); return !this.blocked; },
    destroy() { this.destroyed = true; },
  });
  return { res, ...createPresentationWriter(res, options) };
}
const snapshot = sequence => ({ kind: 'frame', frame: { chatId: 'a', epoch: 'turn', running: true,
  sequence, live: { lastDelta: String(sequence) } } });

test('drain resumes after the accepted baseline and preserves metadata, tool and terminal boundaries', () => {
  const slow = subscriber(), fast = subscriber();
  fast.res.blocked = false;
  const baseline = { ...snapshot(0), baseline: true };
  const approval = { kind: 'chat-changed', chatId: 'b', fields: { agentRequestSummary: [{ kind: 'approval' }] } };
  const tool = snapshot(101);
  tool.frame.live.currentTool = 'read_file';
  const end = { kind: 'frame', frame: { chatId: 'a', sequence: 103, running: false, live: null } };
  const stream = [baseline, ...Array.from({ length: 100 }, (_, n) => snapshot(n + 1)), approval, tool, snapshot(102), end];
  for (const message of stream) { slow.send(message); fast.send(message); }
  slow.heartbeat();
  assert.deepEqual(fast.res.messages, stream);
  assert.deepEqual(slow.res.messages, [baseline]);
  slow.res.blocked = false;
  slow.res.emit('drain');
  assert.deepEqual(slow.res.messages, [baseline, snapshot(100), approval, tool, snapshot(102), end]);
  slow.dispose(); fast.dispose();
});

test('overflow or an expired queue reconnects only the slow viewer and releases drain listeners', async () => {
  for (const options of [{ maxBytes: 1 }, { maxWaitMs: 5 }]) {
    const viewer = subscriber(options);
    viewer.send({ baseline: true, payload: 'large'.repeat(100) });
    assert.equal(viewer.res.destroyed, false);
    viewer.send(snapshot(1));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(viewer.res.destroyed, true);
    assert.equal(viewer.res.listenerCount('drain'), 0);
    viewer.res.emit('drain');
    assert.equal(viewer.res.messages.length, 1);
    viewer.dispose();
  }
});
