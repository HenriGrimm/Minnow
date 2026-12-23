import { gh, parseJson, processError, requireForge } from './forge-ops.js';
import { ghFailureText } from './gh-requests.js';
import { isGithubRateLimitError } from '../../src/lib/github-rate-limit.mjs';

const MAX_ISSUE_BODY_CHARS = 65_536;
export const ISSUE_BATCH_SIZE = 50;
// Keep the selection in a fragment: repeating it 50 times overflows Windows argv.
const EVENTS = ['ClosedEvent', 'ReopenedEvent', 'AssignedEvent', 'UnassignedEvent', 'LabeledEvent', 'UnlabeledEvent', 'RenamedTitleEvent'];
function timelineSelection(page) {
  return `timelineItems(${page},itemTypes:[ISSUE_COMMENT,CLOSED_EVENT,REOPENED_EVENT,ASSIGNED_EVENT,UNASSIGNED_EVENT,LABELED_EVENT,UNLABELED_EVENT,RENAMED_TITLE_EVENT]){
    pageInfo{hasPreviousPage startCursor}
    nodes{__typename
      ... on IssueComment{id createdAt lastEditedAt body author{login}}
      ${EVENTS.map(type => `... on ${type}{id createdAt actor{login}
        ${type.endsWith('ssignedEvent') ? 'assignee{... on User{login}}' :
          type.endsWith('abeledEvent') ? 'label{name}' :
          type === 'RenamedTitleEvent' ? 'previousTitle currentTitle' : ''}}`).join(' ')}
    }
  }`;
}
const ISSUE_GRAPHQL_FIELDS = `number title body state url createdAt updatedAt labels(first:100){nodes{name} pageInfo{hasNextPage}} assignees(first:100){nodes{login} pageInfo{hasNextPage}} ${timelineSelection('last:10')}`;

function timelinePage(connection) {
  if (!Array.isArray(connection?.nodes) || typeof connection.pageInfo?.hasPreviousPage !== 'boolean' ||
      (connection.pageInfo.hasPreviousPage && !connection.pageInfo.startCursor)) {
    throw new Error('Incomplete GitHub issue timeline');
  }
  const timeline = connection.nodes.filter(Boolean).map(node => {
    const at = Date.parse(node.createdAt);
    if (!node.id || !Number.isFinite(at)) throw new Error('Invalid GitHub timeline entry');
    const base = { id: node.id, at, actor: node.author?.login ?? node.actor?.login ?? 'ghost' };
    if (node.__typename === 'IssueComment') {
      return { ...base, kind: 'comment', body: node.body, editedAt: Date.parse(node.lastEditedAt) || undefined };
    }
    if (!EVENTS.includes(node.__typename)) throw new Error('Unknown GitHub issue event');
    const data = node.label ? { label: node.label.name } : node.assignee?.login ? { user: node.assignee.login }
      : node.currentTitle ? { from: node.previousTitle, to: node.currentTitle } : {};
    return { ...base, kind: node.__typename.replace('Event', '').replace('Title', ' title').toLowerCase(), data };
  });
  return { timeline, before: connection.pageInfo.hasPreviousPage ? connection.pageInfo.startCursor : undefined };
}

async function completeTimelines(gate, issues) {
  const [owner, name] = gate.status.repo.split('/');
  for (const issue of issues) {
    const seen = new Set();
    while (issue.before) {
      if (seen.has(issue.before)) throw new Error('GitHub repeated an issue timeline page');
      seen.add(issue.before);
      const query = `query($owner:String!,$name:String!,$before:String!){repository(owner:$owner,name:$name){issue(number:${issue.number}){${timelineSelection('last:50,before:$before')}}}}`;
      const result = await gh(['api', '--hostname', gate.status.hostname, 'graphql', '-f', `query=${query}`,
        '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `before=${issue.before}`], gate.cwd);
      if (result.code !== 0) throw new Error(processError(result, 'Could not read GitHub issue timeline'));
      const raw = parseJson(result.stdout, null);
      if (result.accumulationTruncated || raw?.errors?.length) throw new Error('Incomplete GitHub issue timeline');
      const page = timelinePage(raw?.data?.repository?.issue?.timelineItems);
      issue.timeline.unshift(...page.timeline);
      issue.before = page.before;
    }
  }
  return issues;
}

export function buildIssueBatchQuery(numbers) {
  if (!Array.isArray(numbers) || !numbers.length || numbers.length > ISSUE_BATCH_SIZE ||
      numbers.some((number) => !Number.isSafeInteger(number) || number <= 0)) {
    throw new Error('Provide between 1 and 50 positive issue numbers');
  }
  return `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${[...new Set(numbers)].map((number) => `i${number}:issue(number:${number}){...MinnowIssue}`).join(' ')}}} fragment MinnowIssue on Issue{${ISSUE_GRAPHQL_FIELDS}}`;
}

function normalizeGraphqlIssue(issue) {
  if (issue.labels?.pageInfo?.hasNextPage || issue.assignees?.pageInfo?.hasNextPage) {
    throw new Error(`Issue #${issue.number} has more labels or assignees than Minnow can sync at once`);
  }
  const row = normalizeForgeIssue({ ...issue, labels: issue.labels?.nodes, assignees: issue.assignees?.nodes });
  return row && issue.timelineItems ? { ...row, ...timelinePage(issue.timelineItems) } : row;
}

export function parseIssueBatch(stdout, numbers) {
  const raw = parseJson(stdout, null);
  if (!raw?.data?.repository || raw.errors?.some((error) => error.type !== 'NOT_FOUND' ||
      error.path?.[0] !== 'repository' || !numbers.some((number) => error.path?.[1] === `i${number}`))) {
    throw new Error('Could not read the GitHub issue batch');
  }
  return [...new Set(numbers)].map((number) => {
    const issue = raw.data.repository[`i${number}`];
    // Missing/deleted issues are left out; callers report them without clearing local data.
    if (!issue) return null;
    return normalizeGraphqlIssue(issue);
  }).filter(Boolean);
}

/** Exact linked identities, including closed/reopened issues, in one GraphQL request. */
export async function issueBatch({ cwd, numbers } = {}) {
  try {
    const query = buildIssueBatchQuery(numbers);
    const gate = await requireForge(cwd);
    if (!gate.ok) return gate;
    const [owner, name] = gate.status.repo.split('/');
    const result = await gh(['api', '--hostname', gate.status.hostname, 'graphql',
      '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`], gate.cwd);
    if (result.accumulationTruncated) return { ok: false, error: 'GitHub issue batch exceeded the response size limit' };
    // gh exits 1 when any linked issue was deleted or transferred, but still
    // prints the other issues; those NOT_FOUND entries are not a batch failure.
    try {
      return { ok: true, issues: await completeTimelines(gate, parseIssueBatch(result.stdout, numbers)) };
    } catch (err) {
      if (result.code !== 0 || isGithubRateLimitError(ghFailureText(result))) {
        return { ok: false, error: processError(result, 'Could not read the GitHub issue batch') };
      }
      throw err;
    }
  } catch (err) {
    return forgeCatch(err, 'Could not read the GitHub issue batch');
  }
}

function forgeCatch(err, fallback) {
  const message = err instanceof Error ? err.message : String(err);
  return { ok: false, error: message || fallback };
}

/**
 * @param {any} raw
 */
export function normalizeForgeIssue(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const number = Number(raw.number);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return {
    number,
    title: String(raw.title ?? ''),
    body: validateIssueBody(String(raw.body ?? '')),
    state: String(raw.state ?? '').toLowerCase(),
    url: String(raw.url ?? ''),
    labels: Array.isArray(raw.labels)
      ? raw.labels.map((l) => String(l?.name ?? l ?? '')).filter(Boolean)
      : [],
    assignees: Array.isArray(raw.assignees)
      ? raw.assignees.map((a) => String(a?.login ?? a ?? '')).filter(Boolean)
      : [],
    createdAt: raw.createdAt ? Date.parse(raw.createdAt) || undefined : undefined,
    updatedAt: raw.updatedAt ? Date.parse(raw.updatedAt) || undefined : undefined,
  };
}

export function validateIssueBody(body) {
  if (body.length > MAX_ISSUE_BODY_CHARS) throw new Error('Issue body exceeds 65,536 characters. Shorten the description or comments before syncing.');
  return body;
}

/**
 * @param {string} stdout
 */
export function parseIssueCreateOutput(stdout) {
  const url = String(stdout ?? '')
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .find((line) => /^https?:\/\//.test(line));
  const match = url ? /\/issues\/(\d+)/.exec(url) : null;
  return { url: url ?? '', number: match ? Number(match[1]) : undefined };
}

async function listIssuePage(gate, cursor) {
  const [owner, name] = gate.status.repo.split('/');
  const query = `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){
    hasIssuesEnabled
    issues(first:25,after:$cursor,orderBy:{field:CREATED_AT,direction:ASC}){
      pageInfo{hasNextPage endCursor}
      nodes{${ISSUE_GRAPHQL_FIELDS}}
    }
  }}`;
  const args = ['api', '--hostname', gate.status.hostname, 'graphql',
    '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`];
  if (cursor) args.push('-f', `cursor=${cursor}`);
  const result = await gh(args, gate.cwd);
  if (result.code !== 0) return { ok: false, error: processError(result, 'Could not list issues') };
  if (result.accumulationTruncated) return { ok: false, error: 'GitHub issue page exceeded the response size limit' };
  const page = parseIssuePage(result.stdout, cursor);
  await completeTimelines(gate, page.issues);
  return page;
}

export function parseIssuePage(stdout, cursor) {
  const raw = parseJson(stdout, null);
  const repo = raw?.data?.repository;
  if (raw?.errors?.length || !repo) throw new Error('Could not read the GitHub issue page');
  if (repo.hasIssuesEnabled === false) return { ok: true, issues: [] };
  const page = repo.issues;
  if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') {
    throw new Error('Could not read the GitHub issue page');
  }
  const nextCursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : undefined;
  if (page.pageInfo.hasNextPage && (typeof nextCursor !== 'string' || !nextCursor || nextCursor === cursor)) {
    throw new Error('GitHub did not return the next issue page');
  }
  return { ok: true, issues: page.nodes.filter(Boolean).map(normalizeGraphqlIssue).filter(Boolean), nextCursor };
}

export async function issueList({ cwd, state = 'open', limit = 100, labels, cursor } = {}) {
  try {
    const gate = await requireForge(cwd);
    if (!gate.ok) return gate;
    if (cursor !== undefined) {
      if (state !== 'all' || labels || (cursor !== null && typeof cursor !== 'string')) {
        return { ok: false, error: 'Issue pagination requires all states and a valid cursor' };
      }
      return await listIssuePage(gate, cursor);
    }

    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const args = [
      'issue',
      'list',
      '--state',
      String(state),
      '--limit',
      String(safeLimit),
      '--json',
      'number',
    ];
    if (typeof labels === 'string' && labels.trim()) {
      args.push('--label', labels.trim());
    }

    const result = await gh(args, gate.cwd);
    if (result.code !== 0) {
      return { ok: false, error: processError(result, 'Could not list issues') };
    }
    if (result.accumulationTruncated) {
      return {
        ok: false,
        error:
          'GitHub returned more issue data than Minnow can import at once. Try again with fewer open issues, or import later.',
      };
    }
    const raw = parseJson(result.stdout, null);
    if (!Array.isArray(raw)) {
      return { ok: false, error: 'Could not parse the GitHub issue list' };
    }
    const issues = [];
    for (let i = 0; i < raw.length; i += ISSUE_BATCH_SIZE) {
      const batch = await issueBatch({ cwd, numbers: raw.slice(i, i + ISSUE_BATCH_SIZE).map(row => row.number) });
      if (!batch.ok) return batch;
      issues.push(...batch.issues);
    }
    return { ok: true, issues };
  } catch (err) {
    return forgeCatch(err, 'Could not list issues');
  }
}

export async function issueView({ cwd, number } = {}) {
  const num = Number(number);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return { ok: false, error: 'An issue number is required' };
  }
  const result = await issueBatch({ cwd, numbers: [num] });
  if (!result.ok) return result;
  const [issue] = result.issues;
  if (!issue) return { ok: false, error: `Issue #${num} could not be parsed` };
  return { ok: true, issue };
}

/**
 * Deduplicate label names case-insensitively while keeping first-seen casing.
 * @param {unknown} labels
 * @returns {string[]}
 */
export function cleanLabelNames(labels) {
  if (!Array.isArray(labels)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of labels) {
    const name = String(raw ?? '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/**
 * Parse `gh label list --json name` stdout into unique names.
 * @param {string} stdout
 * @returns {string[]}
 */
export function parseLabelListJson(stdout) {
  const raw = parseJson(stdout, []);
  if (!Array.isArray(raw)) return [];
  return cleanLabelNames(raw.map((row) => (row && typeof row === 'object' ? row.name : row)));
}

/**
 * Names in `wanted` that are not already in the repo catalog.
 * @param {unknown} wanted
 * @param {unknown} existing
 * @returns {string[]}
 */
export function labelsMissingFromRepo(wanted, existing) {
  const have = new Set(cleanLabelNames(existing).map((name) => name.toLowerCase()));
  return cleanLabelNames(wanted).filter((name) => !have.has(name.toLowerCase()));
}

/**
 * True when `gh label create` failed because the name is already in the repo.
 * @param {string} [stderr]
 * @param {string} [stdout]
 */
export function labelAlreadyExists(stderr, stdout) {
  return /already exists|already_exists/i.test(`${stderr ?? ''}\n${stdout ?? ''}`);
}

/** GitHub's default gray — names sync; Minnow swatches stay local. */
const DEFAULT_LABEL_COLOR = 'ededed';

/**
 * Create repo labels that `gh issue create/edit --label` would otherwise reject.
 * @param {string} cwd
 * @param {string[]} names
 */
async function ensureRepoLabels(cwd, names) {
  const wanted = cleanLabelNames(names);
  if (!wanted.length) return;

  const listed = await gh(['label', 'list', '--limit', '1000', '--json', 'name'], cwd);
  const existing = listed.code === 0 ? parseLabelListJson(listed.stdout) : [];

  // Failures are fine here: create/edit still retry without new names.
  for (const name of labelsMissingFromRepo(wanted, existing)) {
    await gh(['label', 'create', name, '--color', DEFAULT_LABEL_COLOR], cwd);
  }
}

function looksLikeLabelError(stderr) {
  return /label/i.test(String(stderr ?? ''));
}

/**
 * @param {{ number: number, title?: unknown, body?: unknown, addLabels?: unknown, removeLabels?: unknown, addAssignees?: unknown, removeAssignees?: unknown }} input
 * @returns {string[]}
 */
export function buildIssueEditArgs(input) {
  const args = ['issue', 'edit', String(input.number)];
  if (typeof input.title === 'string' && input.title.trim()) {
    args.push('--title', input.title.trim());
  }
  if (typeof input.body === 'string') args.push('--body', input.body);
  for (const name of cleanLabelNames(input.addLabels)) {
    args.push('--add-label', name);
  }
  for (const name of cleanLabelNames(input.removeLabels)) {
    args.push('--remove-label', name);
  }
  for (const login of validatedLogins(input.addAssignees)) args.push('--add-assignee', login);
  for (const login of validatedLogins(input.removeAssignees)) args.push('--remove-assignee', login);
  return args;
}

function validatedLogins(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 10 ||
      input.some(login => typeof login !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,99}$/i.test(login))) {
    throw new Error('Invalid GitHub assignee list');
  }
  return cleanLabelNames(input);
}

// Embedded screenshots routinely exceed Windows' command-line length limit.
function writeIssue(args, cwd) {
  const index = args[1] === 'create' ? 4 : args[3] === '--title' ? 5 : 3;
  if (args[index] !== '--body' || args[index + 1].length < 16000) return gh(args, cwd);
  const command = [...args];
  command.splice(index, 2, '--body-file', '-');
  return gh(command, cwd, undefined, args[index + 1]);
}

export async function issueCreate({ cwd, title, body, labels, assignees } = {}) {
  try { validateIssueBody(String(body ?? '')); } catch (err) { return forgeCatch(err, 'Issue body is too large'); }
  const gate = await requireForge(cwd);
  if (!gate.ok) return gate;

  const cleanTitle = String(title ?? '').trim();
  if (!cleanTitle) return { ok: false, error: 'A title is required' };

  const labelNames = cleanLabelNames(labels);
  await ensureRepoLabels(gate.cwd, labelNames);

  const base = ['issue', 'create', '--title', cleanTitle, '--body', String(body ?? '')];
  for (const login of validatedLogins(assignees)) base.push('--assignee', login);
  const args = [...base];
  for (const name of labelNames) {
    args.push('--label', name);
  }

  const result = await writeIssue(args, gate.cwd);
  if (result.code === 0) {
    return { ok: true, ...parseIssueCreateOutput(result.stdout) };
  }

  // Permission or remaining unknown names must not lose the issue itself.
  if (labelNames.length && looksLikeLabelError(result.stderr)) {
    const retry = await writeIssue(base, gate.cwd);
    if (retry.code === 0) {
      return { ok: true, ...parseIssueCreateOutput(retry.stdout), droppedLabels: true };
    }
  }
  return { ok: false, error: processError(result, 'Could not create the issue') };
}

export async function issueEdit({ cwd, number, title, body, addLabels, removeLabels, addAssignees, removeAssignees } = {}) {
  try { if (typeof body === 'string') validateIssueBody(body); } catch (err) { return forgeCatch(err, 'Issue body is too large'); }
  const gate = await requireForge(cwd);
  if (!gate.ok) return gate;

  const num = Number(number);
  if (!Number.isFinite(num) || num <= 0) {
    return { ok: false, error: 'An issue number is required' };
  }

  const toAdd = cleanLabelNames(addLabels);
  const toRemove = cleanLabelNames(removeLabels);
  await ensureRepoLabels(gate.cwd, toAdd);

  const args = buildIssueEditArgs({
    number: num,
    title,
    body,
    addLabels: toAdd,
    removeLabels: toRemove,
    addAssignees, removeAssignees,
  });
  if (args.length === 3) return { ok: false, error: 'Nothing to update' };

  const result = await writeIssue(args, gate.cwd);
  if (result.code === 0) {
    return { ok: true, number: num };
  }

  // A missing add must not roll back title/body/removes already in this command.
  if (toAdd.length && looksLikeLabelError(result.stderr)) {
    const retryArgs = buildIssueEditArgs({
      number: num,
      title,
      body,
      addLabels: [],
      removeLabels: toRemove,
      addAssignees, removeAssignees,
    });
    if (retryArgs.length > 3) {
      const retry = await writeIssue(retryArgs, gate.cwd);
      if (retry.code === 0) {
        return { ok: true, number: num, droppedLabels: true };
      }
    }
  }
  return { ok: false, error: processError(result, `Could not update issue #${num}`) };
}

export async function issueState({ cwd, number, state = 'closed', reason } = {}) {
  const gate = await requireForge(cwd);
  if (!gate.ok) return gate;

  const num = Number(number);
  if (!Number.isFinite(num) || num <= 0) {
    return { ok: false, error: 'An issue number is required' };
  }
  const verb = String(state).toLowerCase() === 'open' ? 'reopen' : 'close';
  const args = ['issue', verb, String(num)];
  if (verb === 'close' && typeof reason === 'string' && reason.trim()) {
    args.push('--reason', reason.trim());
  }

  const result = await gh(args, gate.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result, `Could not ${verb} issue #${num}`) };
  }
  return { ok: true, number: num, state: verb === 'close' ? 'closed' : 'open' };
}

export async function issueDelete({ cwd, number } = {}) {
  const gate = await requireForge(cwd);
  if (!gate.ok) return gate;

  const num = Number(number);
  if (!Number.isFinite(num) || num <= 0) {
    return { ok: false, error: 'An issue number is required' };
  }

  const result = await gh(buildIssueDeleteArgs(num), gate.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result, `Could not delete issue #${num}`) };
  }
  return { ok: true, number: num };
}

export function buildIssueDeleteArgs(number) {
  return ['issue', 'delete', String(number), '--yes'];
}

const posting = new Map();

export async function issueComment({ cwd, number, body, commentId } = {}) {
  const gate = await requireForge(cwd);
  if (!gate.ok) return gate;

  const num = Number(number);
  if (!Number.isFinite(num) || num <= 0) {
    return { ok: false, error: 'An issue number is required' };
  }
  const text = String(body ?? '').trim();
  if (!text) return { ok: false, error: 'A comment body is required' };

  if (text.length > MAX_ISSUE_BODY_CHARS) return { ok: false, error: 'GitHub comment exceeds 65,536 characters' };
  const repo = `${gate.status.hostname}/${gate.status.repo}`;
  async function send() {
    const result = await gh(['issue', 'comment', String(num), '--repo', repo, '--body-file', '-'], gate.cwd, undefined, text);
    if (result.code !== 0) return { ok: false, error: processError(result, `Could not comment on issue #${num}`) };
    return { ok: true, number: num };
  }
  if (commentId === undefined) return send();
  if (!/^[\w-]{1,128}$/.test(commentId) || !text.endsWith(`<!-- minnow-comment:v1:${commentId} -->`)) {
    return { ok: false, error: 'Invalid Minnow comment identifier' };
  }
  // A response can be lost after gh succeeds, or a second window can hold
  // a stale batch. Reconcile with a fresh, complete timeline before any POST.
  const key = `${repo.toLowerCase()}#${num}:${commentId}`;
  if (posting.has(key)) return posting.get(key);
  const request = (async () => {
    const current = await issueView({ cwd, number: num });
    if (!current.ok) return current;
    if (!current.issue.timeline) return { ok: false, error: 'Cannot verify GitHub comment history' };
    if (current.issue.timeline.some(row => row.body?.trim().endsWith(`<!-- minnow-comment:v1:${commentId} -->`))) {
      return { ok: true, number: num };
    }
    return send();
  })();
  posting.set(key, request);
  try { return await request; } finally { posting.delete(key); }
}
