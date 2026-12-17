import { createGitChangeSelection } from './git-change-selection';
import { wrapWithCommitGenerationOverlay } from './commit-generation-status';
import { gitStatusRenderKey } from './git-status-render-key';
import { getWorkspacePath } from '../state/workspace';
import { pushWithPublishPrompt } from './git-publish-push';
import { appConfirm } from './app-dialog';
import { openContextMenu } from './context-menu';
import {
  gitCommit,
  gitDiff,
  gitDiscard,
  gitStage,
  gitStageAll,
  gitStatus,
  gitUnstage,
  issueWorkOperation,
  type GitFileEntry,
  type GitOpResult,
} from '../state/git-api';
import { fetchGitCommitMessage } from './git-commit-message-client';
import { buildChangeRow, createChangeDiffPane, isGraphiteApps, type ChangeBucket } from './scc-change-parts';
import { gitUiCtx, inferGitUiLabel, runGitUiOp, showGitUiFailure } from './git-ui-op';
import { showToast } from './toast';
import { isMacComposerPlatform } from './composer-shortcuts';
import {
  button,
  el,
  emptyState,
  errorStrip,
  listNavigator,
  skeletonRows,
  type SccContext,
  type SccView,
} from './scc-shared';

interface Selection {
  path: string;
  bucket: ChangeBucket;
}

// ── Changes view ─────────────────────────────────────────────────────────────

export function createChangesView(ctx: SccContext): SccView {
  const root = el('div', 'scc-changes');

  const listCol = el('div', 'scc-changes__list-col');
  const listToolbar = el('div', 'scc-changes__list-toolbar');
  const listHeading = el('h2', 'scc-changes__heading', 'Changes');
  const listCount = el('span');
  listCount.dataset.count = '';
  listHeading.append(listCount);
  const listScroll = el('div', 'scc-changes__list');
  const commitBox = el('form', 'scc-commit');

  const diffCol = el('div', 'scc-changes__diff-col');
  const diffPane = createChangeDiffPane(diffCol);

  listCol.append(listToolbar, listScroll, commitBox);
  root.append(listCol, diffCol);

  let selection: Selection | null = null;
  let busy = false;
  /** True from the first click of Commit until its push (if any) settles. */
  let committing = false;
  let destroyed = false;
  let generateAbort: AbortController | null = null;
  let showInitialDiff = true;
  let lastCounts = { staged: 0, unstaged: 0, untracked: 0 };
  let listKey: string | null = null;
  /** Branch of a repository with no commits yet, '' otherwise. */
  let unbornBranch = '';
  let refreshSequence = 0;
  let renderedCwd: string | undefined;

  const effectiveCwd = (): string => ctx.getCwd() ?? getWorkspacePath().trim();
  const changesSelection = createGitChangeSelection({
    root: listScroll,
    getCwd: effectiveCwd,
    run: (fn, message) => run(fn, message),
    onOpen: (entry) => void select(entry.path, entry.bucket === 'conflicted' ? 'unstaged' : entry.bucket),
  });

  const messageInput = el('textarea', 'scc-commit__input');
  messageInput.placeholder = 'Commit message';
  messageInput.rows = 2;
  messageInput.setAttribute('aria-label', 'Commit message');
  messageInput.addEventListener('input', syncCommitButtons);
  messageInput.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void runCommit(false);
    }
  });

  const generateBtn = button({
    icon: 'sparkles',
    title: 'Write a commit message from the diff',
    variant: 'ghost',
    onClick: () => void generateMessage(),
  });

  const commitBtn = button({
    label: 'Commit',
    icon: 'gitCommit',
    variant: 'primary',
    onClick: () => void runCommit(false),
  });

  const commitPushBtn = button({
    icon: 'gitPush',
    title: 'Commit & push',
    onClick: () => void runCommit(true),
  });

  let merging = false;
  const mergeBtn = button({
    label: 'Merge worktree',
    icon: 'gitMerge',
    variant: 'ghost',
    title: 'Merge this worktree’s commits into its target branch',
    className: 'scc-commit__merge',
    onClick: () => void mergeChatRepository(),
  });
  mergeBtn.hidden = !ctx.chatWorktreeMerge?.();

  async function mergeChatRepository(): Promise<void> {
    const scope = ctx.chatWorktreeMerge?.();
    if (!scope || scope.busy || merging) return;
    merging = mergeBtn.disabled = true;
    const stillCurrent = () => {
      const current = ctx.chatWorktreeMerge?.();
      return !destroyed && current && !current.busy && current.request.mirror?.chatId === scope.request.mirror?.chatId;
    };
    try {
      const review = await issueWorkOperation('Inspect', scope.request);
      if (!stillCurrent()) return;
      if (!review.ok) { showToast(review.error || 'Could not review the worktree.', 'error'); return; }
      if (review.dirty) { showToast(`Commit changes in ${scope.repoLabel} before merging.`, 'error'); return; }
      if (!review.ahead) { showToast(`${scope.repoLabel} is already up to date with ${review.targetBranch}.`); return; }
      if (review.conflict) { showToast(`Resolve the merge conflicts in ${scope.repoLabel} before merging.`, 'error'); return; }
      if (!await appConfirm(`Merge ${review.ahead} ${review.ahead === 1 ? 'commit' : 'commits'} from ${review.sourceBranch} into ${review.targetBranch} in ${scope.repoLabel}?`, {
        title: 'Merge worktree changes', confirmLabel: 'Merge',
      }) || !stillCurrent()) return;
      const result = await issueWorkOperation('Merge', { ...scope.request, sourceBranch: review.sourceBranch,
        sourceHead: review.sourceHead, targetBranch: review.targetBranch, targetHead: review.targetHead, fingerprint: review.fingerprint });
      if (!result.ok) { showToast(result.error || 'Could not merge this repository.', 'error'); return; }
      showToast(`Merged ${scope.repoLabel} into ${result.targetBranch}.`);
      await ctx.refreshAll();
    } finally {
      merging = false;
      mergeBtn.disabled = Boolean(ctx.chatWorktreeMerge?.()?.busy);
    }
  }

  const commitHint = el('span', 'scc-commit__hint');

  const shortcut = isMacComposerPlatform() ? '⌘↵' : 'Ctrl+↵';
  commitBtn.title = `Commit (${shortcut})`;
  const shortcutHint = el('kbd', 'scc-commit__shortcut');
  shortcutHint.setAttribute('aria-hidden', 'true');
  shortcutHint.textContent = shortcut;
  const commitActions = el('div', 'scc-commit__actions');
  commitActions.append(generateBtn, commitHint, shortcutHint, commitPushBtn, commitBtn);
  const generationOverlay = wrapWithCommitGenerationOverlay(messageInput);
  // One field: message on top, its controls along the bottom edge (matches the issue launcher).
  const messageField = el('div', 'scc-commit__field');
  messageField.append(generationOverlay.host, commitActions);
  messageField.addEventListener('mousedown', (event) => {
    if (event.target !== messageField && event.target !== commitActions && event.target !== commitHint) return;
    if (messageInput.disabled) return;
    event.preventDefault();
    messageInput.focus();
  });
  commitBox.append(messageField, mergeBtn);
  commitBox.addEventListener('submit', (event) => event.preventDefault());

  const stageAllBtn = button({
    label: 'Stage all',
    onClick: () =>
      void run(() => gitStageAll(ctx.getCwd()), 'Staged every change'),
  });

  const unstageAllBtn = button({
    label: 'Unstage all',
    variant: 'ghost',
    className: 'scc-changes__legacy-action',
    onClick: () => void unstageAll(),
  });

  const discardAllBtn = button({
    label: 'Discard all',
    variant: 'ghost',
    className: 'scc-btn--danger-hover scc-changes__legacy-action',
    onClick: () => void discardAll(),
  });

  const listMore = button({
    icon: 'more',
    title: 'Working tree actions',
    variant: 'ghost',
    className: 'scc-changes__graphite-action',
    onClick: () => openContextMenu({ anchor: listMore, label: 'Working tree actions', items: [
      { id: 'unstage-all', label: 'Unstage all', disabled: unstageAllBtn.disabled, onSelect: () => void unstageAll() },
      { id: 'discard-all', label: 'Discard all', danger: true, disabled: discardAllBtn.disabled, onSelect: () => void discardAll() },
    ] }),
  });
  listMore.setAttribute('aria-haspopup', 'menu');
  listToolbar.append(listHeading, stageAllBtn, unstageAllBtn, discardAllBtn, listMore);

  async function refresh(): Promise<void> {
    if (destroyed) return;
    const mergeScope = ctx.chatWorktreeMerge?.();
    mergeBtn.hidden = !mergeScope;
    mergeBtn.disabled = merging || Boolean(mergeScope?.busy);
    const sequence = ++refreshSequence;
    const cwd = effectiveCwd();

    if (renderedCwd !== cwd) {
      renderedCwd = cwd;
      selection = null;
      showInitialDiff = true;
      changesSelection.clear();
      listKey = null;
      diffPane.reset();
    }

    if (!listScroll.firstChild) listScroll.appendChild(skeletonRows(7));

    const graphite = isGraphiteApps();
    const status = graphite ? await gitStatus(cwd || undefined, undefined, { lineStats: true }) : await gitStatus(cwd || undefined);
    if (destroyed || sequence !== refreshSequence || cwd !== effectiveCwd()) return;

    if (!status.ok) {
      changesSelection.clear();
      listKey = null;
      listScroll.replaceChildren(errorStrip(status.error ?? 'Could not read git status', () => void refresh()));
      ctx.setBadge('changes', null);
      return;
    }

    const staged = status.staged ?? [];
    const unstaged = status.unstaged ?? [];
    const untracked = status.untracked ?? [];
    lastCounts = { staged: staged.length, unstaged: unstaged.length, untracked: untracked.length };

    const total = staged.length + unstaged.length + untracked.length;
    ctx.setBadge('changes', total > 0 ? { kind: 'count', value: total } : null);
    listCount.textContent = String(total);

    if (showInitialDiff && total && graphite) {
      showInitialDiff = false;
      if (staged[0]) selection = { path: staged[0].path, bucket: 'staged' };
      else if (unstaged[0]) selection = { path: unstaged[0].path, bucket: 'unstaged' };
      else if (untracked[0]) selection = { path: untracked[0].path, bucket: 'untracked' };
    }

    if (selection && !status[selection.bucket]?.some((entry) => entry.path === selection?.path)) {
      selection = null;
    }
    unbornBranch = status.unborn ? status.branch || 'this branch' : '';
    const nextListKey = gitStatusRenderKey(cwd, status);
    if (listKey !== nextListKey) {
      renderList(staged, unstaged, untracked, graphite);
      listKey = nextListKey;
    }
    syncCommitButtons();
    await renderDiff();
  }

  function renderList(
    staged: GitFileEntry[],
    unstaged: GitFileEntry[],
    untracked: GitFileEntry[],
    graphite: boolean,
  ): void {
    const total = staged.length + unstaged.length + untracked.length;
    stageAllBtn.disabled = unstaged.length + untracked.length === 0;
    unstageAllBtn.disabled = staged.length === 0;
    discardAllBtn.disabled = unstaged.length + untracked.length === 0;

    changesSelection.setEntries([
      ...staged.map((entry) => ({ path: entry.path, bucket: 'staged' as const })),
      ...unstaged.map((entry) => ({ path: entry.path, bucket: 'unstaged' as const })),
      ...untracked.map((entry) => ({ path: entry.path, bucket: 'untracked' as const })),
    ]);
    if (total === 0) {
      listScroll.replaceChildren(
        emptyState(unbornBranch
          ? {
            icon: 'statusPass',
            title: 'No commits yet',
            body: `Add files to this folder, then commit them to start ${unbornBranch}’s history.`,
          }
          : {
            icon: 'statusPass',
            title: 'Working tree clean',
            body: 'Nothing to commit. Changes appear here as you edit, and while agents work.',
          }),
      );
      return;
    }

    const frag = document.createDocumentFragment();
    if (unbornBranch) frag.appendChild(el('p', 'scc-changes__first-commit', `Your first commit starts ${unbornBranch}’s history.`));
    if (staged.length) frag.appendChild(buildGroup('Staged', staged, 'staged', graphite));
    if (unstaged.length || (graphite && untracked.length)) {
      frag.appendChild(buildGroup('Changes', unstaged, 'unstaged', graphite, graphite ? untracked : []));
    }
    if (!graphite && untracked.length) frag.appendChild(buildGroup('Untracked', untracked, 'untracked', graphite));
    listScroll.replaceChildren(frag);
  }

  function buildGroup(title: string, files: GitFileEntry[], bucket: ChangeBucket, graphite: boolean, extraUntracked: GitFileEntry[] = []): HTMLElement {
    const group = el('section', 'scc-filegroup');
    const head = el('div', 'scc-filegroup__head');
    head.append(
      el('span', 'scc-filegroup__title', title),
      el('span', 'scc-filegroup__count', String(files.length + extraUntracked.length)),
    );
    group.appendChild(head);

    for (const entry of files) {
      group.appendChild(buildRow(entry, bucket, graphite));
    }
    for (const entry of extraUntracked) group.appendChild(buildRow(entry, 'untracked', graphite));
    return group;
  }

  function buildRow(entry: GitFileEntry, bucket: ChangeBucket, graphite: boolean): HTMLElement {
    const { row, trigger, actions } = buildChangeRow(entry, bucket, graphite, {
      discard: () => void changesSelection.discard([{ path: entry.path, bucket }]),
      toggleStage: () => void toggleStage(entry.path, bucket),
    });
    changesSelection.bindRow(row, { path: entry.path, bucket }, trigger, actions);
    return row;
  }

  async function select(path: string, bucket: ChangeBucket): Promise<void> {
    if (selection?.path === path && selection.bucket === bucket) return;
    selection = { path, bucket };
    await renderDiff();
  }

  async function renderDiff(): Promise<void> {
    const cwd = effectiveCwd();
    for (const row of listScroll.querySelectorAll<HTMLElement>('.scc-filerow')) {
      const current = row.dataset.path === selection?.path && row.dataset.bucket === selection?.bucket;
      row.classList.toggle('is-diff-current', current);
      const trigger = row.querySelector('.scc-filerow__trigger');
      if (current) trigger?.setAttribute('aria-current', 'true');
      else trigger?.removeAttribute('aria-current');
    }
    const shown = selection;
    await diffPane.show(shown && { cwd, ...shown }, () => cwd === effectiveCwd()
      && selection?.path === shown?.path && selection?.bucket === shown?.bucket);
  }

  async function run(
    fn: () => Promise<GitOpResult>,
    successMessage?: string,
    label?: string,
  ): Promise<boolean> {
    if (busy) return false;
    busy = true;
    try {
      const result = await runGitUiOp(fn, {
        label: label ?? inferGitUiLabel(successMessage),
        successMessage,
        ctx: gitUiCtx(ctx.getCwd(), ctx.getBranch()),
      });
      if (!result.ok) return false;
      await ctx.refreshAll();
      return true;
    } finally {
      busy = false;
    }
  }

  async function toggleStage(path: string, bucket: ChangeBucket): Promise<void> {
    const cwd = ctx.getCwd();
    const staged = bucket === 'staged';
    if (selection?.path === path) {
      selection = { path, bucket: staged ? 'unstaged' : 'staged' };
    }
    await run(() =>
      staged ? gitUnstage({ paths: [path], cwd }) : gitStage({ paths: [path], cwd }),
    );
  }

  async function unstageAll(): Promise<void> {
    const status = await gitStatus(ctx.getCwd());
    const paths = (status.staged ?? []).map((entry) => entry.path);
    if (paths.length === 0) return;
    await run(() => gitUnstage({ paths, cwd: ctx.getCwd() }), 'Unstaged everything');
  }

  async function discardAll(): Promise<void> {
    const cwd = effectiveCwd();
    const status = await gitStatus(cwd);
    if (destroyed || cwd !== effectiveCwd() || !status.ok) return;
    const paths = [...(status.unstaged ?? []), ...(status.untracked ?? [])].map((entry) => entry.path);
    if (paths.length === 0) return;

    const confirmed = await appConfirm(
      `Discard changes to ${paths.length} file${paths.length === 1 ? '' : 's'}? New files move to the trash. Edits to tracked files cannot be undone.`,
      { title: 'Discard all changes', confirmLabel: 'Discard all', danger: true },
    );
    if (!confirmed || destroyed || cwd !== effectiveCwd()) return;

    selection = null;
    await run(() => gitDiscard({ paths, cwd }), 'Discarded working tree changes');
  }

  function syncCommitButtons(): void {
    const hasMessage = messageInput.value.trim().length > 0;
    const hasStaged = lastCounts.staged > 0;
    const hasAny = hasStaged || lastCounts.unstaged > 0 || lastCounts.untracked > 0;

    commitBtn.disabled = !!generateAbort || !hasMessage || !hasAny;
    commitPushBtn.disabled = !!generateAbort || !hasMessage || !hasAny;
    generateBtn.disabled = !!generateAbort || !hasAny;
    const stageAll = hasAny && !hasStaged;
    commitBtn.querySelector('.scc-btn__label')!.textContent = stageAll ? 'Commit all files' : 'Commit';
    const pushLabel = stageAll ? 'Commit all and push' : 'Commit & push';
    commitPushBtn.title = pushLabel;
    commitPushBtn.setAttribute('aria-label', pushLabel);

    commitHint.textContent = hasStaged ? `${lastCounts.staged} staged` : '';
  }

  async function runCommit(andPush: boolean): Promise<void> {
    const message = messageInput.value.trim();
    // Claim the commit before the first await so a second click (or Enter)
    // while staging is in flight cannot start a second commit.
    if (!message || busy || committing || generateAbort) return;
    committing = true;
    const cwd = ctx.getCwd();
    setCommitBusy(true, lastCounts.staged === 0 ? 'Staging…' : 'Committing…');

    try {
      if (lastCounts.staged === 0) {
        const staged = await runGitUiOp(() => gitStageAll(cwd), {
          label: 'Staging…',
          ctx: gitUiCtx(cwd, ctx.getBranch()),
          skipSuccessToast: true,
        });
        if (!staged.ok || destroyed) return;
      }

      setCommitBusy(true, 'Committing…');
      let made: GitOpResult | null = null;
      const committed = await run(
        async () => (made = await gitCommit({ message, cwd })),
        andPush ? undefined : 'Committed',
        'Committing…',
      );
      if (!committed || destroyed) return;

      messageInput.value = '';
      selection = null;

      if (!andPush) {
        return;
      }

      // Push exactly the commit just made, to the branch it was made on, even
      // if someone switches branches while the push is starting.
      const sha = (made as GitOpResult | null)?.sha;
      const branch = (made as GitOpResult | null)?.branch;
      const acknowledged = sha && branch ? { sha, branch } : null;
      setCommitBusy(true, 'Pushing…');
      await run(
        () => pushWithPublishPrompt(cwd, undefined, undefined, acknowledged),
        'Committed and pushed',
        'Pushing…',
      );
    } finally {
      committing = false;
      if (!destroyed) {
        setCommitBusy(false);
        syncCommitButtons();
      }
    }
  }

  function setCommitBusy(active: boolean, label?: string): void {
    commitBox.classList.toggle('is-busy', active);
    messageInput.disabled = active;
    commitBtn.disabled = active;
    commitPushBtn.disabled = active;
    generateBtn.disabled = active;
    if (active && label) commitHint.textContent = label;
  }

  async function generateMessage(): Promise<void> {
    if (generateAbort || destroyed) return;
    const controller = new AbortController();
    generateAbort = controller;
    generationOverlay.start();
    generateBtn.setAttribute('aria-busy', 'true');
    syncCommitButtons();

    try {
      const cwd = ctx.getCwd();
      const status = await gitStatus(cwd);
      if (!status.ok) {
        showGitUiFailure(status.error ?? 'Could not read git status', {
          chatKind: 'generic',
          ctx: gitUiCtx(cwd, ctx.getBranch()),
        });
        return;
      }

      const staged = status.staged ?? [];
      const unstaged = status.unstaged ?? [];
      const untracked = status.untracked ?? [];
      if (staged.length + unstaged.length + untracked.length === 0) {
        showToast('No changes to describe', 'error');
        return;
      }

      const useStagedOnly = staged.length > 0;
      const diff = useStagedOnly
        ? await gitDiff({ cached: true, cwd })
        : await gitDiff({ workingTree: true, cwd });

      if (!diff.ok || !diff.patch?.trim()) {
        showGitUiFailure(diff.error ?? 'Could not read the diff', {
          chatKind: 'generic',
          ctx: gitUiCtx(cwd, ctx.getBranch()),
        });
        return;
      }

      if (controller.signal.aborted || destroyed) return;
      const result = await fetchGitCommitMessage({
        changedPaths: useStagedOnly
          ? staged.map((file) => file.path)
          : [...staged, ...unstaged, ...untracked].map((file) => file.path),
        excludedPaths: useStagedOnly ? [...unstaged, ...untracked].map((f) => f.path) : [],
        scope: useStagedOnly ? 'staged' : 'working-tree',
        patch: diff.patch,
        signal: controller.signal,
        onPartial: (text) => {
          if (controller.signal.aborted || destroyed) return;
          messageInput.value = text;
          if (text) generationOverlay.streaming();
        },
      });

      if (controller.signal.aborted || destroyed) return;
      if (result.error) {
        showToast(result.error, 'error');
        return;
      }
      if (result.text) {
        messageInput.value = result.text;
        messageInput.focus();
        messageInput.setSelectionRange(result.text.length, result.text.length);
      }
    } catch (error) {
      if (!controller.signal.aborted && !destroyed) {
        showToast(error instanceof Error ? error.message : 'Could not generate commit message', 'error');
      }
    } finally {
      generationOverlay.stop();
      if (generateAbort === controller) generateAbort = null;
      generateBtn.removeAttribute('aria-busy');
      syncCommitButtons();
    }
  }

  const navigate = listNavigator({
    getRows: () => [...listScroll.querySelectorAll<HTMLElement>('.scc-filerow__trigger')],
  });

  function onKey(event: KeyboardEvent): boolean {
    if (event.defaultPrevented) return true;
    const target = event.target;
    const inField = target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement;

    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void runCommit(false);
      return true;
    }

    if (inField) return false;
    if (changesSelection.onKey(event)) return true;
    if (target instanceof Element && target.closest('button, a, select')) return false;

    if (event.key === ' ' && selection) {
      event.preventDefault();
      void toggleStage(selection.path, selection.bucket);
      return true;
    }

    return navigate(event);
  }

  void refresh();

  return {
    root,
    refresh,
    onKey,
    activate: () => {
      const first = listScroll.querySelector<HTMLButtonElement>('.scc-filerow__trigger');
      if (!selection) first?.click();
    },
    destroy: () => {
      destroyed = true;
      changesSelection.destroy();
      generateAbort?.abort();
      generateAbort = null;
      diffPane.destroy();
      root.remove();
    },
  };
}

// ── Focus ────────────────────────────────────────────────────────────────────

/** Focus the commit message box if the Changes view is mounted (palette action). */
export function focusCommitMessage(root: HTMLElement): void {
  root.querySelector<HTMLTextAreaElement>('.scc-commit__input')?.focus();
}
