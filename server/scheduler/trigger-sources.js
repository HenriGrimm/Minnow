/** Production effects for event triggers: git and gh in the automation's checkout, and the Issues store. */
import { runGh } from '../git/gh-cli.js';
import { runProcess } from '../process-runner.js';
import { readResource } from '../config/store.js';
import { validateIssuesState } from '../config/validators.js';
import { resolveJobWorkspacePath } from './workspace.js';

/** Same comparison the Issues hub uses (server/mcp-hub/issues.js). */
function samePath(a, b) {
  const norm = (value) => {
    const result = String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[a-z]:/i.test(result) ? result.toLowerCase() : result;
  };
  return norm(a) === norm(b);
}

async function checked(result) {
  const value = await result;
  if (value.code !== 0 || value.timedOut || value.accumulationTruncated) {
    throw new Error((value.stderr || 'Command failed or returned incomplete output').trim().split('\n')[0]);
  }
  return value.stdout;
}

const labelNames = (labels) => (labels ?? []).map((label) => ({ name: label?.name ?? String(label) }));

/** REST rows in the shape the pollers read (triggers.js). REST costs less rate limit than gh's GraphQL lists. */
export function mapPull(row) {
  return {
    number: row.number, title: row.title, url: row.html_url, author: { login: row.user?.login ?? '' },
    isDraft: Boolean(row.draft), headRefOid: row.head?.sha, baseRefName: row.base?.ref, headRefName: row.head?.ref,
    state: row.state === 'open' ? 'OPEN' : row.merged_at ? 'MERGED' : 'CLOSED',
    labels: labelNames(row.labels), createdAt: row.created_at,
  };
}

export function mapIssue(row) {
  return {
    number: row.number, title: row.title, url: row.html_url, author: { login: row.user?.login ?? '' },
    labels: labelNames(row.labels), state: row.state === 'open' ? 'OPEN' : 'CLOSED', createdAt: row.created_at,
  };
}

export function mapRun(row) {
  return {
    databaseId: row.id, status: row.status, conclusion: row.conclusion ?? '', workflowName: row.name ?? '',
    headSha: row.head_sha, url: row.html_url, displayTitle: row.display_title ?? row.head_commit?.message?.split('\n')[0] ?? '', event: row.event,
  };
}

export const triggerSources = {
  async forJob(job) {
    const cwd = await resolveJobWorkspacePath(job);
    const api = async (route) => JSON.parse(await checked(runGh(['api', '-H', 'Accept: application/vnd.github+json', route],
      { cwd, timeout: 60_000, env: { GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' } })));
    return {
      git: (args) => checked(runProcess('git', args, { cwd, timeout: 60_000 })),
      listPulls: async (trigger, limit) => {
        const base = trigger.branch ? `&base=${encodeURIComponent(trigger.branch)}` : '';
        return (await api(`repos/${trigger.repository}/pulls?state=all&sort=updated&direction=desc&per_page=${limit}${base}`)).map(mapPull);
      },
      listIssues: async (trigger, limit) => (await api(`repos/${trigger.repository}/issues?state=all&sort=updated&direction=desc&per_page=${limit}`))
        // The issues endpoint lists pull requests too.
        .filter((row) => !row.pull_request).map(mapIssue),
      listRuns: async (trigger, limit) => (await api(`repos/${trigger.repository}/actions/runs?branch=${encodeURIComponent(trigger.branch)}&per_page=${limit}`))
        .workflow_runs.map(mapRun),
      minnowIssues: async () => {
        const state = validateIssuesState(await readResource('issues'));
        const taxonomy = await readResource('issues-taxonomy').catch(() => null);
        const closedStatuses = (taxonomy?.statuses ?? []).filter((row) => row.isClosed).map((row) => row.id);
        return {
          issues: state.issues.filter((row) => row.workspacePath && samePath(row.workspacePath, cwd)),
          closedStatuses: closedStatuses.length ? closedStatuses : ['done', 'canceled'],
        };
      },
    };
  },
};
