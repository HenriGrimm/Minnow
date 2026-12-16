import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatSchedulerRunSummary } from '../../src/scheduler/run-summary.ts';

test('run rows read as plain one-line titles, without markdown marks', () => {
  const output = JSON.stringify({ assistantFinal: '## Summary\n\n**Two** packages are `outdated`. See [the list](https://example.test).' });
  assert.equal(formatSchedulerRunSummary({ id: 'r', jobId: 'j', startedAt: '', status: 'completed', output } as never),
    'Summary Two packages are outdated. See the list.');
  assert.equal(formatSchedulerRunSummary({ id: 'r', jobId: 'j', startedAt: '', status: 'completed' } as never), '—');
});
