import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const calls = [];
let nodes = [];
mock.module('../../server/git/forge-ops.js', {
  namedExports: {
    gh: async (args, cwd, timeout, stdin) => {
      calls.push({ args, cwd, stdin });
      if (args[0] === 'issue') return { code: 0, stdout: 'https://github.com/o/r/issues/7' };
      const older = args.includes('before=next');
      const timelineItems = { nodes: older ? nodes : [], pageInfo: { hasPreviousPage: !older, startCursor: 'next' } };
      const issue = { number: 7, timelineItems };
      return { code: 0, stdout: JSON.stringify({ data: { repository: { i7: issue, issue } } }) };
    },
    requireForge: async () => ({ ok: true, cwd: '/scratch', status: { repo: 'o/r', hostname: 'github.com' } }),
    processError: () => 'Request failed', parseJson: JSON.parse,
  },
});
const { issueView, issueCreate, issueEdit, issueComment } = await import('../../server/git/forge-issue-ops.js');

test('gh assignment flags are explicit, including on create', async () => {
  await issueCreate({ title: 'Test', assignees: ['ada'] });
  assert.deepEqual(calls.at(-1).args.slice(-2), ['--assignee', 'ada']);
  await issueEdit({ number: 7, addAssignees: ['lin'], removeAssignees: ['ada'] });
  assert.deepEqual(calls.at(-1).args.slice(-4), ['--add-assignee', 'lin', '--remove-assignee', 'ada']);
});

test('native posts are single-flight and reconcile markers on earlier pages before retrying', async () => {
  const body = '**Minnow agent**\n\nReady\n\n<!-- minnow-comment:v1:local-1 -->';
  const send = () => issueComment({ cwd: '/scratch', number: 7, body, commentId: 'local-1' });
  await Promise.all([send(), send()]);
  const createdAt = new Date(1000).toISOString();
  nodes = [
    { __typename: 'IssueComment', body, id: 'id', author: { login: 'real' }, createdAt },
    { __typename: 'LabeledEvent', id: 'evt', label: { name: 'api' }, actor: { login: 'ada' }, createdAt },
  ];
  assert.equal((await send()).ok, true);
  const { issue } = await issueView({ number: 7 });
  assert.equal(issue.timeline[0].actor, 'real');
  assert.equal(issue.timeline[1].data.label, 'api');
  const posts = calls.filter(call => call.args[1] === 'comment');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].stdin, body);
  assert.ok(posts[0].args.includes('github.com/o/r'));
});
