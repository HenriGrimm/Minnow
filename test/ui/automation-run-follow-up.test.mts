import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runFailureView, runFollowUpDraft, runGroup } from '../../src/ui/automations/run-follow-up.ts';

const base = { startedAt: '2026-12-16T15:04:00.000Z', headline: '', output: '', exitCode: undefined };

describe('automation run follow-up', () => {
  it('only failed or timed-out runs get a failure card', () => {
    assert.equal(runFailureView({ ...base, status: 'completed', error: '' } as never), null);
    assert.equal(runFailureView({ ...base, status: 'running', error: '' } as never), null);
    assert.ok(runFailureView({ ...base, status: 'failed', error: 'boom' } as never));
    assert.ok(runFailureView({ ...base, status: 'timeout', error: '' } as never));
  });

  it('says what went wrong in plain words and keeps the raw error as detail', () => {
    const restart = runFailureView({ ...base, status: 'failed', error: 'Minnow stopped before this run finished.' } as never)!;
    assert.equal(restart.title, 'Minnow closed during this run');
    assert.match(restart.detail ?? '', /Minnow stopped before this run finished/);

    assert.equal(runFailureView({ ...base, status: 'timeout', error: '' } as never)!.title, 'The run took too long');
    assert.equal(runFailureView({ ...base, status: 'failed', error: 'HTTP 429 rate limit exceeded' } as never)!.title, 'The provider limited requests');
    assert.equal(runFailureView({ ...base, status: 'failed', error: 'fetch failed: ECONNREFUSED 127.0.0.1:11434' } as never)!.title, 'The model stopped answering');

    const generic = runFailureView({ ...base, status: 'failed', error: 'Something odd\nstack line', exitCode: 2, output: 'tail of output' } as never)!;
    assert.equal(generic.title, 'This run failed');
    assert.equal(generic.body, 'Something odd');
    assert.match(generic.detail ?? '', /Exit code 2/);
    assert.match(generic.detail ?? '', /tail of output/);
  });

  it('drafts a follow-up that quotes the last reply', () => {
    const draft = runFollowUpDraft('Nightly deps', { ...base, status: 'completed', error: '' } as never, [
      { role: 'user', content: 'check deps' },
      { role: 'assistant', content: 'Two packages are outdated.\nvite 6 → 7' },
    ] as never);
    assert.match(draft, /^Following up on the "Nightly deps" automation run from /);
    assert.match(draft, /Its last reply:\n> Two packages are outdated\.\n> vite 6 → 7/);
    assert.doesNotMatch(draft, /It failed/);
  });

  it('names the failure in the draft and falls back to the headline', () => {
    const draft = runFollowUpDraft('Nightly deps', { ...base, status: 'failed', error: 'npm exited 1\nmore', headline: 'Ran npm outdated' } as never, []);
    assert.match(draft, /It failed: npm exited 1\n/);
    assert.match(draft, /> Ran npm outdated/);
  });

  it('groups runs like an inbox', () => {
    assert.equal(runGroup({ status: 'running' } as never), 'running');
    assert.equal(runGroup({ status: 'failed' } as never), 'needs');
    assert.equal(runGroup({ status: 'timeout' } as never), 'needs');
    assert.equal(runGroup({ status: 'completed', quiet: true } as never), 'quiet');
    assert.equal(runGroup({ status: 'completed', quiet: false } as never), 'findings');
  });
});
