import { runProcess } from '../process-runner.js';
import { runGh } from '../git/gh-cli.js';
import { parseRemoteHost } from '../git/remote-url.js';
import { readGitOperation } from '../git/git-ops.js';
import { withCoordinatedWorktreeMutation } from '../git/action-run-lock.js';
import { checkoutKey } from './checkout-identity.js';
import { wrapUntrusted } from '../../src/lib/untrusted.mjs';

const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
function check(ok, message = 'Invalid Lead operation or arguments') {
  if (!ok) throw new Error(message);
}
function exact(args, keys) {
  check(keys.length === Object.keys(args).length && keys.every(k => Object.hasOwn(args, k)));
}

async function pullRequest(args, git, gh, authorize) {
  const { action, number, head, base, repository } = args;
  const write = action === 'close' || action === 'merge';
  check(write || action === 'view' || action === 'list');
  exact(args, write ? ['action', 'number', 'head', 'base', 'repository'] : action === 'view' ? ['action', 'number'] : ['action']);
  if (action !== 'list') check(Number.isSafeInteger(number) && number > 0);
  const { hostname, slug } = parseRemoteHost(await git('remote', 'get-url', 'origin'));
  check(hostname === 'github.com' && /^[\w-]+\/[\w.-]+$/.test(slug), 'A github.com origin is required');
  const repo = ['--repo', 'github.com/' + slug];
  const fields = 'number,title,url,state,baseRefName,headRefName,headRefOid,isDraft,mergeable,statusCheckRollup';
  const read = async (...argv) => {
    const result = await gh(argv);
    check(result.code === 0 && !result.accumulationTruncated, 'GitHub read failed; check gh sign-in and inspect the PR before retrying');
    try { return JSON.parse(result.stdout); }
    catch { throw new Error('Invalid GitHub response; inspect the PR before retrying'); }
  };
  if (action === 'list') return { repository: slug, prs: await read('pr', 'list', ...repo, '--limit', '30', '--json', fields) };
  const view = () => read('pr', 'view', String(number), ...repo, '--json', fields + ',body,files,reviews');
  if (write) check(repository === slug && sha(head) && typeof base === 'string' && base.length);
  const pr = await view();
  check(pr.number === number);
  if (!write) return { repository: slug, pr };
  check(pr.state === 'OPEN' && pr.headRefOid === head && pr.baseRefName === base, 'PR changed; review it again');
  await authorize();
  const result = await gh(['pr', action, String(number), ...repo,
    ...(action === 'merge' ? ['--squash', '--match-head-commit', head] : [])]);
  check(result.code === 0, 'GitHub action failed; inspect the PR before retrying');
  const after = await view();
  check(after.number === number && after.headRefOid === head && after.baseRefName === base &&
    after.state === (action === 'merge' ? 'MERGED' : 'CLOSED'), 'Result not confirmed; inspect the PR before retrying');
  return { repository: slug, number, state: after.state, url: after.url };
}

export async function executeLeadRepo(name, args, { cwd, signal, authorize, gh = runGh }) {
  const git = async (...argv) => {
    const result = await runProcess('git', ['--no-optional-locks', '--literal-pathspecs', ...argv],
      { cwd, timeout: 60000, signal, ignoreStdin: true, env: { GIT_TERMINAL_PROMPT: '0' } });
    check(result.code === 0 && !result.accumulationTruncated, 'Git refused this operation. Inspect status and history before retrying.');
    return result.stdout.trimEnd();
  };
  const run = async () => {
    await authorize();
    check(checkoutKey(await git('rev-parse', '--show-toplevel')) === checkoutKey(cwd), 'Open the repository root as the Lead checkout');
    if (name === 'lead_pr') return pullRequest(args, git, argv => gh(argv, {
      cwd, signal, timeout: 45000, ignoreStdin: true, env: { GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat' },
    }), authorize);
    const branch = await git('symbolic-ref', '--short', 'HEAD');
    const head = await git('rev-parse', 'HEAD');
    const beforeWrite = async () => {
      await authorize();
      check(await git('symbolic-ref', '--short', 'HEAD') === branch && await git('rev-parse', 'HEAD') === head,
        'Target branch or HEAD changed; inspect again');
    };
    if (name === 'lead_inspect') {
      exact(args, []);
      return { branch, head, status: await git('status', '--porcelain=v1', '--untracked-files=all'),
        history: await git('log', '-15', '--format=%H %s'),
        branches: await git('for-each-ref', '--count=100', '--sort=-committerdate', '--format=%(objectname) %(refname:short)', 'refs/heads') };
    }
    check(sha(head) && head === args.head && args.branch === branch && !await readGitOperation(cwd),
      'Checkout changed or a Git operation is in progress; inspect again');
    if (name === 'lead_commit') {
      exact(args, ['branch', 'head', 'message', 'paths']);
      const { paths, message } = args;
      check(typeof message === 'string' && message.trim() && message.length <= 4000 && !message.includes('\0'));
      check(Array.isArray(paths) && paths.length && paths.length <= 64 && new Set(paths).size === paths.length);
      for (const file of paths) {
        check(typeof file === 'string' && file.length <= 512 && !/[\\:\x00-\x1f*?[\]]/.test(file) &&
          file.split('/').every(part => part && part === part.trim() && !/^(?:\.{1,2}|\.git)$/i.test(part)),
          'Use exact checkout-relative files only');
      }
      const listed = (await git('ls-files', '--cached', '-z', '--', ...paths)).split('\0').filter(Boolean);
      check(listed.length === paths.length && paths.every(file => listed.includes(file)), 'Use tracked or already staged files, not directories');
      const staged = await git('diff', '--cached', '--name-only', '-z', '--', ...paths);
      const changed = await git('diff', '--name-only', '-z', '--', ...paths);
      check(!paths.some(file => staged.split('\0').includes(file) && changed.split('\0').includes(file)), 'Refusing partially staged paths');
      await beforeWrite();
      await git('commit', '--only', '-m', message, '--', ...paths);
    } else {
      check(name === 'lead_merge');
      exact(args, ['branch', 'head', 'source', 'source_head']);
      check(typeof args.source === 'string' && /^[\w][\w./-]{0,200}$/.test(args.source) && sha(args.source_head));
      const ref = 'refs/heads/' + args.source;
      await git('check-ref-format', ref);
      check(await git('show-ref', '--verify', '--hash', ref) === args.source_head, 'Source branch changed');
      check(!await git('status', '--porcelain=v1', '--untracked-files=all'), 'Merge requires a clean checkout');
      // Detect conflicts without touching the current index or working tree.
      await git('merge-tree', '--write-tree', head, args.source_head);
      await beforeWrite();
      check(await git('show-ref', '--verify', '--hash', ref) === args.source_head, 'Source branch changed');
      await git('merge', '--no-autostash', '--no-edit', '--no-overwrite-ignore', '--', args.source_head);
      await git('merge-base', '--is-ancestor', args.source_head, 'HEAD');
    }
    return { branch, before: head, head: await git('rev-parse', 'HEAD') };
  };
  try {
    const value = name === 'lead_inspect' || name === 'lead_pr' ? await run()
      : await withCoordinatedWorktreeMutation(cwd, run, { signal });
    const body = JSON.stringify(value);
    return { content: wrapUntrusted(body.length > 32000 ? body.slice(0, 32000) + '\n[truncated]' : body, { source: 'lead-repository' }) };
  } catch (error) {
    signal?.throwIfAborted();
    return { content: 'Error: ' + error.message, isError: true };
  }
}
