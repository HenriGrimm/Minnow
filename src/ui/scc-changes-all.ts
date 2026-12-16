/**
 * Changes for every repository of a workspace on one page.
 *
 * Each repository is its own group with its own selection, staging and errors,
 * so the same path in two repositories can never be mistaken for one file. One
 * message can be committed to several of them, as one commit each.
 */

import '../styles/scc-all-repos.css';
import { createGitChangeSelection, type GitChangeSelectionEntry } from './git-change-selection';
import {
  gitDiff,
  gitDiscard,
  gitFetch,
  gitStage,
  gitStageAll,
  gitUnstage,
  type GitFileEntry,
  type GitOpResult,
} from '../state/git-api';
import { appConfirm } from './app-dialog';
import { wrapWithCommitGenerationOverlay } from './commit-generation-status';
import { isMacComposerPlatform } from './composer-shortcuts';
import { openContextMenu } from './context-menu';
import { fetchGitCommitMessage } from './git-commit-message-client';
import { pullWithStrategyChoice } from './git-pull-choice';
import { pushWithPublishPrompt } from './git-publish-push';
import { gitStatusRenderKey } from './git-status-render-key';
import { gitUiCtx, inferGitUiLabel, runGitUiOp } from './git-ui-op';
import { createIcon } from './icon';
import { showToast } from './toast';
import { buildChangeRow, createChangeDiffPane, isGraphiteApps, type ChangeBucket } from './scc-change-parts';
import {
  commitRepositories,
  isCompleteCommit,
  listRepositories,
  renderCommitResults,
  retryPush,
  type RepoCommitResult,
} from './scc-multi-commit';
import { eachLimited, getRepoStatus, readRepoStatus } from './scc-repo-status';
import { button, el, errorStrip, listNavigator, type SccAllContext, type SccRepoTarget, type SccView } from './scc-shared';

/** Closed and unchanged repositories are read less often than the ones showing files. */
const QUIET_REPO_MS = 15_000;

interface Selection {
  repoId: string;
  path: string;
  bucket: ChangeBucket;
}

interface RepoGroup {
  id: string;
  target: SccRepoTarget;
  root: HTMLElement;
  body: HTMLElement;
  selection: ReturnType<typeof createGitChangeSelection>;
  status: GitOpResult | null;
  /** When this page last read it, whatever the answer. */
  readAt: number;
  sequence: number;
  listKey: string | null;
  /** Opened or closed by hand. Null follows whether there are changes. */
  open: boolean | null;
  /** Repaint the header from the latest status. */
  update: () => void;
}

let groupSerial = 0;

const filesOf = (status: GitOpResult | null, bucket: ChangeBucket): GitFileEntry[] => (status?.ok ? status[bucket] ?? [] : []);
const distinctPaths = (files: GitFileEntry[]): number => new Set(files.map((file) => file.path)).size;
const stagedCount = (group: RepoGroup): number => distinctPaths(filesOf(group.status, 'staged'));
const unstagedFiles = (group: RepoGroup): GitFileEntry[] => [...filesOf(group.status, 'unstaged'), ...filesOf(group.status, 'untracked')];
const changeCount = (group: RepoGroup): number => distinctPaths([...filesOf(group.status, 'staged'), ...unstagedFiles(group)]);
const isOpen = (group: RepoGroup): boolean => group.open ?? changeCount(group) > 0;

export function createAllChangesView(ctx: SccAllContext): SccView {
  const root = el('div', 'scc-changes scc-changes--all');
  const listCol = el('div', 'scc-changes__list-col');
  const toolbar = el('div', 'scc-changes__list-toolbar');
  const heading = el('h2', 'scc-changes__heading', 'Changes');
  const headingCount = el('span');
  headingCount.dataset.count = '';
  heading.append(headingCount);
  const stageAllBtn = button({ label: 'Stage all', title: 'Stage every change in every repository', onClick: () => void stageEverything() });
  toolbar.append(heading, stageAllBtn);
  const listScroll = el('div', 'scc-changes__list');
  const missingList = el('div', 'scc-repomissing');
  const results = el('div', 'scc-commit-results');
  results.setAttribute('role', 'status');
  results.hidden = true;
  const commitBox = el('form', 'scc-commit');
  commitBox.addEventListener('submit', (event) => event.preventDefault());
  const diffCol = el('div', 'scc-changes__diff-col');
  const diffPane = createChangeDiffPane(diffCol);
  listCol.append(toolbar, listScroll, commitBox);
  root.append(listCol, diffCol);

  const groups = new Map<string, RepoGroup>();
  /** Repositories ticked or unticked by hand. The rest follow what is staged. */
  const picked = new Map<string, boolean>();
  let selection: Selection | null = null;
  let showInitialDiff = true;
  let busy = false;
  let committing = false;
  let destroyed = false;
  let generateAbort: AbortController | null = null;
  let lastResults: RepoCommitResult[] = [];

  // ── Counts ─────────────────────────────────────────────────────────────────

  const ordered = (): RepoGroup[] => ctx.repos().flatMap((target) => groups.get(target.id) ?? []);

  function isIncluded(group: RepoGroup): boolean {
    if (!changeCount(group)) return false;
    const choice = picked.get(group.id);
    if (choice !== undefined) return choice;
    // As in a single repository: staged files if there are any, otherwise everything.
    return ordered().some((other) => stagedCount(other) > 0) ? stagedCount(group) > 0 : true;
  }

  function paintCounts(): void {
    const total = ordered().reduce((sum, group) => sum + changeCount(group), 0);
    headingCount.textContent = String(total);
    stageAllBtn.disabled = !ordered().some((group) => unstagedFiles(group).length);
    // Before the first answer, whatever the rail already says is the better number.
    if (ordered().some((group) => group.status)) ctx.setBadge('changes', total ? { kind: 'count', value: total } : null);
    for (const group of ordered()) group.update();
    syncCommit();
  }

  // ── Groups ─────────────────────────────────────────────────────────────────

  function createGroup(target: SccRepoTarget): RepoGroup {
    const section = el('section', 'scc-repogroup');
    section.dataset.repo = target.id;
    const head = el('header', 'scc-repogroup__head');
    const include = el('input', 'scc-repogroup__include');
    include.type = 'checkbox';
    include.addEventListener('change', () => {
      picked.set(group.id, include.checked);
      paintCounts();
    });
    const toggle = el('button', 'scc-repogroup__toggle');
    toggle.type = 'button';
    const name = el('span', 'scc-repogroup__name');
    const branch = el('span', 'scc-repogroup__branch');
    const summary = el('span', 'scc-repogroup__summary');
    toggle.append(createIcon('chevronRight', { size: 14, className: 'scc-repogroup__chevron' }), name, branch, summary);
    toggle.addEventListener('click', () => {
      group.open = !isOpen(group);
      group.update();
    });
    const pull = button({ label: 'Pull', icon: 'gitPull', variant: 'ghost', className: 'scc-repogroup__sync', onClick: () => void sync(group, 'Pull') });
    const push = button({ label: 'Push', icon: 'gitPush', variant: 'ghost', className: 'scc-repogroup__sync', onClick: () => void sync(group, 'Push') });
    const more = button({ icon: 'more', title: 'Repository actions', variant: 'ghost', className: 'scc-repogroup__more', onClick: () => openGroupMenu(group, more) });
    more.setAttribute('aria-haspopup', 'menu');
    head.append(include, toggle, pull, push, more);
    const body = el('div', 'scc-repogroup__body');
    groupSerial += 1;
    body.id = `scc-repo-${groupSerial}`;
    toggle.setAttribute('aria-controls', body.id);
    section.append(head, body);

    const changes = createGitChangeSelection({
      root: body,
      repo: () => group.target.label,
      // A repository that moves gets a new group, so this never changes.
      getCwd: () => target.absPath,
      run: (fn, message) => run(group, fn, message),
      onOpen: (entry) => void select(group, entry),
    });
    // One repository at a time holds the selection, so a batch action is never ambiguous.
    body.addEventListener('click', () => clearOtherSelections(group));

    const group: RepoGroup = {
      id: target.id, target, root: section, body, selection: changes,
      status: null, readAt: 0, sequence: 0, listKey: null, open: null,
      update() {
        const { label, absPath, sharedFolders } = group.target;
        const known = getRepoStatus(group.target);
        const failed = group.status?.ok === false;
        const changed = changeCount(group);
        const staged = stagedCount(group);
        const open = failed || (changed > 0 && isOpen(group));
        section.setAttribute('aria-label', `${label} repository`);
        section.classList.toggle('is-open', open);
        name.textContent = label;
        branch.textContent = known?.branch || (known?.ok ? 'detached HEAD' : '');
        summary.textContent = failed ? 'Could not be read'
          : !group.status ? 'Loading…'
            : !changed ? 'No changes'
              : !staged ? String(changed)
                : staged === changed ? `${staged} staged` : `${staged} of ${changed} staged`;
        toggle.title = sharedFolders.length ? `${absPath}\nIncludes ${sharedFolders.join(', ')}` : absPath;
        toggle.disabled = !changed;
        toggle.setAttribute('aria-expanded', String(open));
        toggle.setAttribute('aria-label', [label, branch.textContent, failed ? 'could not be read'
          : changed ? `${changed} changed${staged ? `, ${staged} staged` : ''}` : 'no changes'].filter(Boolean).join(', '));
        include.hidden = !changed;
        include.checked = isIncluded(group);
        include.disabled = committing;
        include.title = `Include ${label} in the commit`;
        include.setAttribute('aria-label', include.title);
        paintSync(pull, 'Pull', known?.ok ? known.behind : 0, label);
        paintSync(push, 'Push', known?.ok ? known.ahead : 0, label);
        more.setAttribute('aria-label', `Actions for ${label}`);
        body.hidden = !open;
      },
    };
    return group;
  }

  function paintSync(action: HTMLButtonElement, verb: 'Pull' | 'Push', count: number, label: string): void {
    action.hidden = count === 0;
    action.querySelector('.scc-btn__label')!.textContent = String(count);
    action.title = `${verb} ${count} ${count === 1 ? 'commit' : 'commits'} ${verb === 'Pull' ? 'into' : 'from'} ${label}`;
    action.setAttribute('aria-label', action.title);
  }

  /** Match the groups to the workspace's repositories, keeping the ones that stayed. */
  function syncGroups(): void {
    const targets = ctx.repos();
    for (const [id, group] of groups) {
      if (targets.some((target) => target.id === id && target.absPath === group.target.absPath)) continue;
      group.selection.destroy();
      group.root.remove();
      groups.delete(id);
      picked.delete(id);
      if (selection?.repoId === id) selection = null;
    }
    for (const target of targets) {
      const group = groups.get(target.id) ?? createGroup(target);
      group.target = target;
      groups.set(target.id, group);
    }
    const wanted = [...ordered().map((group) => group.root), missingList];
    if (listScroll.childElementCount !== wanted.length || wanted.some((node, index) => listScroll.children[index] !== node)) {
      listScroll.replaceChildren(...wanted);
    }
    const missing = ctx.missing();
    missingList.hidden = !missing.length;
    missingList.replaceChildren(...missing.map((folder) => {
      const row = el('div', 'scc-repomissing__row');
      row.dataset.folder = folder.id;
      row.title = folder.path;
      row.append(
        createIcon('warning', { size: 14 }),
        el('span', 'scc-repogroup__name', folder.name),
        el('span', 'scc-repomissing__state', 'Not found'),
      );
      return row;
    }));
  }

  function renderGroup(group: RepoGroup): void {
    const { status, body } = group;
    if (!status) return;
    if (!status.ok) {
      const key = `error\0${status.error ?? ''}`;
      if (group.listKey === key) return;
      group.listKey = key;
      group.selection.clear();
      group.selection.setEntries([]);
      body.replaceChildren(errorStrip(status.error ?? 'Could not read git status', () => void readGroup(group)));
      return;
    }
    const graphite = isGraphiteApps();
    const key = `${graphite}\0${gitStatusRenderKey(group.target.absPath, status)}`;
    if (group.listKey === key) return;
    group.listKey = key;
    const staged = filesOf(status, 'staged');
    const unstaged = filesOf(status, 'unstaged');
    const untracked = filesOf(status, 'untracked');
    group.selection.setEntries([
      ...staged.map((entry) => ({ path: entry.path, bucket: 'staged' as const })),
      ...unstaged.map((entry) => ({ path: entry.path, bucket: 'unstaged' as const })),
      ...untracked.map((entry) => ({ path: entry.path, bucket: 'untracked' as const })),
    ]);
    const lists: HTMLElement[] = [];
    if (staged.length) lists.push(buildFiles(group, 'Staged', [['staged', staged]], graphite));
    if (unstaged.length || untracked.length) {
      lists.push(buildFiles(group, 'Changes', [['unstaged', unstaged], ['untracked', untracked]], graphite));
    }
    body.replaceChildren(...lists);
  }

  function buildFiles(group: RepoGroup, title: string, buckets: [ChangeBucket, GitFileEntry[]][], graphite: boolean): HTMLElement {
    const list = el('div', 'scc-filegroup');
    const head = el('div', 'scc-filegroup__head');
    head.append(
      el('span', 'scc-filegroup__title', title),
      el('span', 'scc-filegroup__count', String(buckets.reduce((sum, [, files]) => sum + files.length, 0))),
    );
    list.append(head);
    for (const [bucket, files] of buckets) {
      for (const entry of files) {
        const { row, trigger, actions } = buildChangeRow(entry, bucket, graphite, {
          discard: () => void group.selection.discard([{ path: entry.path, bucket }]),
          toggleStage: () => void toggleStage(group, entry.path, bucket),
        });
        row.dataset.repo = group.id;
        group.selection.bindRow(row, { path: entry.path, bucket }, trigger, actions);
        list.append(row);
      }
    }
    return list;
  }

  // ── Reading ────────────────────────────────────────────────────────────────

  async function readGroup(group: RepoGroup): Promise<void> {
    const sequence = ++group.sequence;
    const status = await readRepoStatus(group.target, isGraphiteApps() ? { lineStats: true } : undefined);
    if (destroyed || sequence !== group.sequence || groups.get(group.id) !== group) return;
    group.status = status;
    group.readAt = Date.now();
    if (selection?.repoId === group.id && !filesOf(status, selection.bucket).some((file) => file.path === selection?.path)) {
      selection = null;
    }
    renderGroup(group);
    paintCounts();
  }

  async function read(due: RepoGroup[]): Promise<void> {
    await eachLimited(due, readGroup);
    if (destroyed) return;
    if (showInitialDiff && !selection && isGraphiteApps()) {
      for (const group of ordered()) {
        const bucket = (['staged', 'unstaged', 'untracked'] as const).find((name) => filesOf(group.status, name).length);
        if (!bucket || !isOpen(group)) continue;
        selection = { repoId: group.id, path: filesOf(group.status, bucket)[0]!.path, bucket };
        showInitialDiff = false;
        break;
      }
    }
    await renderDiff();
  }

  async function refresh(): Promise<void> {
    if (destroyed) return;
    syncGroups();
    paintCounts();
    await read(ordered());
  }

  /** The timer's refresh: repositories showing files every time, the rest now and then. */
  async function poll(): Promise<void> {
    if (destroyed) return;
    syncGroups();
    await read(ordered().filter((group) => (isOpen(group) && changeCount(group) > 0)
      || Date.now() - group.readAt >= QUIET_REPO_MS));
  }

  // ── Diff ───────────────────────────────────────────────────────────────────

  async function select(group: RepoGroup, entry: GitChangeSelectionEntry): Promise<void> {
    clearOtherSelections(group);
    const bucket = entry.bucket === 'conflicted' ? 'unstaged' : entry.bucket;
    if (selection?.repoId === group.id && selection.path === entry.path && selection.bucket === bucket) return;
    selection = { repoId: group.id, path: entry.path, bucket };
    await renderDiff();
  }

  function clearOtherSelections(group: RepoGroup): void {
    for (const other of groups.values()) {
      if (other !== group && other.body.querySelector('.scc-filerow.is-selected')) other.selection.clear();
    }
  }

  async function renderDiff(): Promise<void> {
    for (const row of listScroll.querySelectorAll<HTMLElement>('.scc-filerow')) {
      const current = row.dataset.repo === selection?.repoId
        && row.dataset.path === selection?.path && row.dataset.bucket === selection?.bucket;
      row.classList.toggle('is-diff-current', current);
      const trigger = row.querySelector('.scc-filerow__trigger');
      if (current) trigger?.setAttribute('aria-current', 'true');
      else trigger?.removeAttribute('aria-current');
    }
    const shown = selection;
    const target = shown && groups.get(shown.repoId)?.target;
    await diffPane.show(shown && target
      ? { cwd: target.absPath, path: shown.path, bucket: shown.bucket, repo: target.label } : null, () => selection === shown);
  }

  // ── Actions on one repository ──────────────────────────────────────────────

  async function run(group: RepoGroup, fn: () => Promise<GitOpResult>, successMessage?: string): Promise<boolean> {
    if (busy) return false;
    busy = true;
    try {
      const result = await runGitUiOp(fn, {
        label: inferGitUiLabel(successMessage),
        successMessage: successMessage && `${successMessage} in ${group.target.label}`,
        ctx: gitUiCtx(group.target.absPath, group.target.ctx.getBranch()),
      });
      // A failed pull can still have moved the files, so read the repository either way.
      await readGroup(group);
      await renderDiff();
      return result.ok;
    } finally {
      busy = false;
    }
  }

  async function toggleStage(group: RepoGroup, path: string, bucket: ChangeBucket): Promise<void> {
    const cwd = group.target.absPath;
    const staged = bucket === 'staged';
    if (selection?.repoId === group.id && selection.path === path) {
      selection = { repoId: group.id, path, bucket: staged ? 'unstaged' : 'staged' };
    }
    await run(group, () => (staged ? gitUnstage({ paths: [path], cwd }) : gitStage({ paths: [path], cwd })));
  }

  function sync(group: RepoGroup, action: 'Fetch' | 'Pull' | 'Push'): Promise<boolean> {
    const { absPath, label } = group.target;
    if (action === 'Fetch') return run(group, () => gitFetch(absPath), 'Fetched remotes');
    if (action === 'Pull') return run(group, () => pullWithStrategyChoice(absPath, label, () => !destroyed), 'Pulled changes');
    return run(group, () => pushWithPublishPrompt(absPath, undefined, label), 'Pushed changes');
  }

  async function discardAll(group: RepoGroup): Promise<void> {
    const { absPath, label } = group.target;
    const paths = [...new Set(unstagedFiles(group).map((file) => file.path))];
    if (!paths.length) return;
    const confirmed = await appConfirm(
      `Discard changes to ${paths.length} ${paths.length === 1 ? 'file' : 'files'} in ${label}? New files move to the trash. Edits to tracked files cannot be undone.`,
      { title: `Discard all changes in ${label}`, confirmLabel: 'Discard all', danger: true },
    );
    if (!confirmed || destroyed) return;
    await run(group, () => gitDiscard({ paths, cwd: absPath }), 'Discarded working tree changes');
  }

  function openGroupMenu(group: RepoGroup, anchor: HTMLElement): void {
    const { absPath, label, id } = group.target;
    const loose = unstagedFiles(group).length;
    const staged = filesOf(group.status, 'staged').map((file) => file.path);
    const unread = !group.status?.ok;
    openContextMenu({ anchor, restoreFocus: anchor, label: `Actions for ${label}`, items: [
      { id: 'stage-all', label: 'Stage all', disabled: !loose, onSelect: () => void run(group, () => gitStageAll(absPath), 'Staged every change') },
      { id: 'unstage-all', label: 'Unstage all', disabled: !staged.length, onSelect: () => void run(group, () => gitUnstage({ paths: staged, cwd: absPath }), 'Unstaged everything') },
      { id: 'discard-all', label: 'Discard all…', danger: true, disabled: !loose, onSelect: () => void discardAll(group) },
      { kind: 'separator' },
      { id: 'fetch', label: 'Fetch', disabled: unread, onSelect: () => void sync(group, 'Fetch') },
      { id: 'pull', label: 'Pull', disabled: unread, onSelect: () => void sync(group, 'Pull') },
      { id: 'push', label: 'Push', disabled: unread, onSelect: () => void sync(group, 'Push') },
      { kind: 'separator' },
      { id: 'only', label: 'Show only this repository', onSelect: () => ctx.showRepository(id) },
    ] });
  }

  async function stageEverything(): Promise<void> {
    const due = ordered().filter((group) => unstagedFiles(group).length);
    if (busy || !due.length) return;
    busy = true;
    try {
      await runGitUiOp(async () => {
        const failed: string[] = [];
        for (const group of due) {
          const result = await gitStageAll(group.target.absPath);
          if (!result.ok) failed.push(`${group.target.label}: ${result.error ?? 'Could not stage changes'}`);
        }
        return failed.length ? { ok: false, error: failed.join('\n') } : { ok: true };
      }, { label: 'Staging…', successMessage: `Staged every change in ${listRepositories(due.map((group) => group.target.label))}` });
      await read(due);
    } finally {
      busy = false;
    }
  }

  // ── Commit ─────────────────────────────────────────────────────────────────

  const messageInput = el('textarea', 'scc-commit__input');
  messageInput.placeholder = 'Commit message';
  messageInput.rows = 2;
  messageInput.setAttribute('aria-label', 'Commit message');
  messageInput.addEventListener('input', () => syncCommit());
  messageInput.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void commit(false);
    }
  });
  const generateBtn = button({ icon: 'sparkles', title: 'Write a commit message from the diff', variant: 'ghost', onClick: () => void generateMessage() });
  const commitBtn = button({ label: 'Commit', icon: 'gitCommit', variant: 'primary', onClick: () => void commit(false) });
  commitBtn.title = `Commit (${isMacComposerPlatform() ? '⌘↵' : 'Ctrl+↵'})`;
  const commitPushBtn = button({ icon: 'gitPush', title: 'Commit and push', onClick: () => void commit(true) });
  const commitHint = el('span', 'scc-commit__hint');
  const overlay = wrapWithCommitGenerationOverlay(messageInput);
  const actions = el('div', 'scc-commit__actions');
  actions.append(generateBtn, commitHint, commitPushBtn, commitBtn);
  const field = el('div', 'scc-commit__field');
  field.append(overlay.host, actions);
  field.addEventListener('mousedown', (event) => {
    if (event.target !== field && event.target !== actions && event.target !== commitHint) return;
    if (messageInput.disabled) return;
    event.preventDefault();
    messageInput.focus();
  });
  commitBox.append(results, field);

  function syncCommit(): void {
    const included = ordered().filter(isIncluded);
    const ready = !committing && !generateAbort && included.length > 0;
    messageInput.disabled = committing;
    generateBtn.disabled = !ready;
    commitBtn.disabled = commitPushBtn.disabled = !ready || !messageInput.value.trim();
    const names = listRepositories(included.map((group) => group.target.label));
    commitBtn.querySelector('.scc-btn__label')!.textContent = names ? `Commit to ${names}` : 'Commit';
    commitPushBtn.title = names ? `Commit to ${names} and push` : 'Commit and push';
    commitPushBtn.setAttribute('aria-label', commitPushBtn.title);
    if (committing) return;
    // Say what goes in where, because a repository with nothing staged commits everything.
    commitHint.textContent = included.map((group) => (stagedCount(group)
      ? `${group.target.label}: ${stagedCount(group)} staged` : `${group.target.label}: all ${changeCount(group)}`)).join(' · ');
    commitHint.title = commitHint.textContent;
  }

  function paintResults(): void {
    renderCommitResults(results, lastResults, {
      retryPush: (result) => void pushAgain(result),
      dismiss: () => {
        lastResults = [];
        picked.clear();
        paintResults();
        paintCounts();
        messageInput.focus();
      },
    });
  }

  async function commit(push: boolean): Promise<void> {
    const message = messageInput.value.trim();
    const included = ordered().filter(isIncluded);
    if (!message || !included.length || busy || committing || generateAbort) return;
    busy = committing = true;
    lastResults = [];
    paintResults();
    commitBox.classList.add('is-busy');
    paintCounts();
    try {
      const targets = included.map((group) => ({
        id: group.id, label: group.target.label, cwd: group.target.absPath, all: stagedCount(group) === 0,
      }));
      let outcome: RepoCommitResult[] = [];
      await runGitUiOp(async () => {
        outcome = await commitRepositories(targets, message, {
          push, onProgress: (label) => { commitHint.textContent = label; },
        });
        return { ok: true };
      }, { label: targets.length === 1 ? 'Committing…' : `Committing to ${targets.length} repositories…`, skipSuccessToast: true });
      if (destroyed) return;

      const failed = outcome.filter((result) => !result.committed);
      picked.clear();
      if (failed.length) {
        // Keep the message, and tick only the repositories that still need it.
        for (const group of ordered()) picked.set(group.id, failed.some((result) => result.target.id === group.id));
      } else {
        messageInput.value = '';
      }
      const clean = outcome.every((result) => isCompleteCommit(result) && result.push !== 'skipped');
      if (clean) showToast(`Committed ${push ? 'and pushed ' : ''}to ${listRepositories(outcome.map((result) => result.target.label))}`, 'success');
      lastResults = clean ? [] : outcome;
      paintResults();
      await read(included);
    } finally {
      busy = committing = false;
      commitBox.classList.remove('is-busy');
      if (!destroyed) paintCounts();
    }
  }

  async function pushAgain(result: RepoCommitResult): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      let next = result;
      await runGitUiOp(async () => {
        next = await retryPush(result);
        return { ok: true };
      }, { label: `Pushing ${result.target.label}…`, skipSuccessToast: true });
      lastResults = lastResults.map((row) => (row === result ? next : row));
      paintResults();
      const group = groups.get(result.target.id);
      if (group && !destroyed) await readGroup(group);
    } finally {
      busy = false;
    }
  }

  /** One message from the changes of every included repository. */
  async function generateMessage(): Promise<void> {
    const included = ordered().filter(isIncluded);
    if (generateAbort || destroyed || !included.length) return;
    const controller = new AbortController();
    generateAbort = controller;
    overlay.start();
    generateBtn.setAttribute('aria-busy', 'true');
    syncCommit();
    try {
      const changedPaths: string[] = [];
      const patches: string[] = [];
      for (const group of included) {
        const { label, absPath } = group.target;
        const staged = filesOf(group.status, 'staged');
        const diff = await gitDiff(staged.length ? { cached: true, cwd: absPath } : { workingTree: true, cwd: absPath });
        if (controller.signal.aborted) return;
        if (!diff.ok) {
          showToast(`Could not read the diff in ${label}`, 'error');
          return;
        }
        changedPaths.push(...(staged.length ? staged : unstagedFiles(group)).map((file) => `${label}/${file.path}`));
        if (diff.patch?.trim()) patches.push(`# Repository: ${label}\n${diff.patch.trim()}`);
      }
      if (!patches.length) {
        showToast('No changes to describe', 'error');
        return;
      }
      const result = await fetchGitCommitMessage({
        changedPaths,
        patch: patches.join('\n'),
        scope: included.every((group) => stagedCount(group) > 0) ? 'staged' : 'working-tree',
        signal: controller.signal,
        onPartial: (text) => {
          if (controller.signal.aborted) return;
          messageInput.value = text;
          if (text) overlay.streaming();
        },
      });
      if (controller.signal.aborted) return;
      if (result.error) {
        showToast(result.error, 'error');
        return;
      }
      if (result.text) {
        messageInput.value = result.text;
        messageInput.focus();
      }
    } catch (error) {
      if (!controller.signal.aborted) showToast(error instanceof Error ? error.message : 'Could not generate commit message', 'error');
    } finally {
      overlay.stop();
      if (generateAbort === controller) generateAbort = null;
      generateBtn.removeAttribute('aria-busy');
      if (!destroyed) syncCommit();
    }
  }

  // ── Keys ───────────────────────────────────────────────────────────────────

  const triggers = (): HTMLElement[] => [...listScroll.querySelectorAll<HTMLElement>('.scc-repogroup.is-open .scc-filerow__trigger')];
  const navigate = listNavigator({ getRows: triggers });

  /** Arrow keys run on from the last file of one repository to the first of the next. */
  function crossRepository(event: KeyboardEvent): boolean {
    if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || event.shiftKey) return false;
    const rows = triggers();
    const index = rows.indexOf(event.target as HTMLElement);
    const next = index < 0 ? undefined : rows[index + (event.key === 'ArrowDown' ? 1 : -1)];
    if (!next || next.closest('.scc-repogroup') === rows[index]!.closest('.scc-repogroup')) return false;
    event.preventDefault();
    next.click();
    next.focus();
    next.scrollIntoView({ block: 'nearest' });
    return true;
  }

  function onKey(event: KeyboardEvent): boolean {
    if (event.defaultPrevented) return true;
    const { target } = event;
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void commit(false);
      return true;
    }
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) return false;
    if (crossRepository(event)) return true;
    const repoId = target instanceof Element ? target.closest<HTMLElement>('.scc-repogroup')?.dataset.repo : undefined;
    if (repoId !== undefined && groups.get(repoId)?.selection.onKey(event)) return true;
    if (target instanceof Element && target.closest('button, a, select, summary')) return false;
    return navigate(event);
  }

  void refresh();

  return {
    root,
    refresh,
    poll,
    onKey,
    destroy: () => {
      destroyed = true;
      for (const group of groups.values()) group.selection.destroy();
      generateAbort?.abort();
      generateAbort = null;
      diffPane.destroy();
      root.remove();
    },
  };
}
