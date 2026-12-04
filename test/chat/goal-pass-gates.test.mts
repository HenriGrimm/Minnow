import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { assessGoalReport, successfulVerification } from '../../src/chat/goal/report.ts';
import type { GoalCheck } from '../../src/types.ts';

const check: GoalCheck = {
  requirement: 'Draw images', status: 'verified', method: 'tool', detail: 'Canvas test passed', evidence: [1],
};
const report = { met: true, reason: 'All checks passed', remaining: [], checks: [check] };
const assess = (value: unknown, prior: GoalCheck[] = [], tools = ['execute_command'], goal = 'Draw images') =>
  assessGoalReport(JSON.stringify(value), goal, prior, tools);

describe('whole-goal decisions', () => {
  test('Loquat prose verdict continues despite a trailing YES and many successful tools', () => {
    const raw = 'Verified the commit and 72 tests.\nYES: Image work passed, though the full design system remains an ongoing goal with items still open.';
    const result = assessGoalReport(raw, 'Build the full UI', [], Array(30).fill('execute_command'));
    assert.equal(result.met, false);
    assert.equal(result.failed, undefined);
    assert.match(result.reason, /still open/);
  });

  test('requires a complete report and real evidence IDs from this pass', () => {
    assert.equal(assess(report).met, true);
    for (const value of [{ met: true }, { ...report, checks: [] }, { ...report, remaining: undefined },
      { ...report, reason: 'The goal is incomplete' }, { ...report, checks: [check, check] },
      { ...report, checks: [{ ...check, evidence: [2] }] }]) {
      assert.equal(assess(value).met, false);
    }
    assert.equal(assessGoalReport('YES: done', 'goal', [], ['read_file']).met, false);
  });

  test('carries remaining work forward and rejects disappearing requirements', () => {
    const partial = assess({ ...report, remaining: ['Text styles'] });
    assert.equal(partial.met, false);
    assert.equal(partial.checks[1].status, 'open');
    assert.equal(assess(report, partial.checks).met, false);
    assert.equal(assess({ ...report, checks: [check, { ...check, requirement: 'Text styles' }] }, partial.checks).met, true);
  });

  test('requires live evidence in order and prevents downgrading an interaction to a file check', () => {
    const interaction: GoalCheck = { ...check, method: 'interaction', evidence: [1, 2] };
    const value = { ...report, checks: [interaction] };
    assert.equal(assess(report, [], ['execute_command'], 'Build a fully working UI').met, false);
    assert.equal(assess(report, [interaction]).met, false);
    assert.equal(assess(value, [], ['browser_snapshot', 'browser_click']).met, false);
    assert.equal(assess(value, [], ['browser_click', 'browser_snapshot']).met, true);
  });

  test('pauses for blocked verification alone and continues actionable work', () => {
    const blocked = { ...check, status: 'blocked', detail: 'Browser unavailable', evidence: [] };
    assert.equal(assess({ ...report, checks: [blocked] }).failed, true);
    const mixed = assess({ ...report, checks: [blocked], remaining: ['Implement styles'] });
    assert.equal(mixed.met, false);
    assert.equal(mixed.failed, undefined);
  });
});

test('only successful verification results receive evidence numbers', () => {
  function usable(name: string, content: string, parseError?: string) {
    return successfulVerification({
      toolCall: { id: 't', type: 'function', function: { name, arguments: '{}' } },
      result: { content }, parseError,
    });
  }
  assert.equal(usable('execute_command', 'pnpm test (exit 0)\n\nstdout:\npassed'), true);
  for (const text of ['pnpm test (exit 1)', 'started in background', 'Error: denied', 'Stopped by user.', '']) {
    assert.equal(usable('execute_command', text), false);
  }
  assert.equal(usable('read_file', 'data', 'bad arguments'), false);
  assert.equal(usable('browser_new_tab', 'Error: trusted runtime owner is required'), false);
  assert.equal(usable('read_file', 'Error: file not found'), false);
  assert.equal(usable('save_file', 'ok'), false);
});
