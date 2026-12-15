/**
 * Rows and the diff pane of the Changes page, shared by the page for one
 * repository (scc-changes.ts) and the one for all of them (scc-changes-all.ts).
 */

import { gitDiff, type GitFileEntry, type GitOpResult } from '../state/git-api';
import { appChoice } from './app-dialog';
import { createFileTypeIconElement } from './file-type-icons';
import { fetchGitChangeSummary, type GitCommitMessagePromptInput } from './git-commit-message-client';
import { parseUnifiedPatchToDiffLines } from './git-patch-parse';
import { paintGraphiteFileDiff } from './graphite-file-diff';
import { renderUnifiedPromptDiff } from './prompt-diff-unified';
import { renderSideBySidePatchDiff } from './side-by-side-patch-diff';
import { button, diffStat, el, emptyState, errorStrip, pathLabel } from './scc-shared';

/** Which bucket a row came from: drives the stage/unstage direction. */
export type ChangeBucket = 'staged' | 'unstaged' | 'untracked';

export const isGraphiteApps = (): boolean => document.documentElement.classList.contains('mn-graphite-apps');

// ── Status ───────────────────────────────────────────────────────────────────

const STATUS_TITLE: Record<string, string> = {
  M: 'Modified',
  A: 'Added',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  U: 'Conflicted',
  '?': 'Untracked',
};

function statusLetter(status: string): string {
  if (status === '?') return '?';
  const first = status.trim().slice(0, 1).toUpperCase();
  return first || 'M';
}

// ── Rows ─────────────────────────────────────────────────────────────────────

/** One changed file: status, path, line counts, and its discard and stage buttons. */
export function buildChangeRow(entry: GitFileEntry, bucket: ChangeBucket, graphite: boolean, on: {
  discard: () => void;
  toggleStage: () => void;
}): { row: HTMLElement; trigger: HTMLButtonElement; actions: HTMLElement } {
  const row = el('div', 'scc-filerow');
  const trigger = el('button', 'scc-filerow__trigger');
  trigger.type = 'button';

  const letter = graphite && bucket === 'untracked' ? 'U' : statusLetter(entry.status);
  const badge = el('span', `scc-filerow__status scc-filerow__status--${letter.toLowerCase()}`, letter);
  badge.title = bucket === 'untracked' ? 'Untracked' : STATUS_TITLE[letter] ?? 'Changed';
  badge.setAttribute('aria-label', badge.title);

  const actions = el('div', 'scc-filerow__actions');
  const staged = bucket === 'staged';

  const toggleBtn = button({
    icon: staged ? 'clear' : 'plus',
    title: staged ? `Unstage ${entry.path}` : `Stage ${entry.path}`,
    variant: 'ghost',
    onClick: (event) => {
      event.stopPropagation();
      on.toggleStage();
    },
  });

  const discardBtn = button({
    icon: 'undo',
    title: bucket === 'untracked' ? `Delete ${entry.path}` : `Discard changes to ${entry.path}`,
    variant: 'ghost',
    className: 'scc-btn--danger-hover',
    onClick: (event) => {
      event.stopPropagation();
      on.discard();
    },
  });

  actions.append(discardBtn, toggleBtn);
  const path = pathLabel(entry.path);
  if (graphite) {
    const icon = createFileTypeIconElement(entry.path);
    icon.classList.add('scc-filerow__file-icon');
    path.prepend(icon);
  }
  trigger.append(badge, path);
  if (graphite && ((entry.additions ?? 0) > 0 || (entry.deletions ?? 0) > 0)) {
    const counts = diffStat(entry.additions ?? 0, entry.deletions ?? 0);
    counts.classList.add('scc-filerow__counts');
    trigger.append(counts);
  }
  row.append(trigger, actions);

  row.addEventListener('dblclick', (event) => {
    if (!actions.contains(event.target as Node) && !event.shiftKey && !event.ctrlKey && !event.metaKey) on.toggleStage();
  });

  return { row, trigger, actions };
}

// ── Diff pane ────────────────────────────────────────────────────────────────

export interface ChangeDiffTarget {
  cwd: string;
  path: string;
  bucket: ChangeBucket;
  /** Repository name, when the page shows several. */
  repo?: string;
}

/** The diff of one selected file, kept in place while its patch does not change. */
export function createChangeDiffPane(root: HTMLElement) {
  const diffHead = el('div', 'scc-changes__diff-head');
  const diffBody = el('div', 'scc-changes__diff-body');
  root.append(diffHead, diffBody);

  let destroyed = false;
  let diffKey: string | null = null;
  let diffSequence = 0;
  let diffLayout: 'unified' | 'split' = 'unified';
  let summaryAbort: AbortController | null = null;

  async function show(target: ChangeDiffTarget | null, isCurrent: () => boolean = () => true): Promise<void> {
    const sequence = ++diffSequence;
    if (!target) {
      if (diffKey === 'empty') return;
      diffKey = 'empty';
      diffHead.replaceChildren();
      diffBody.replaceChildren(
        emptyState({
          icon: 'fileText',
          title: 'Select a file',
          body: 'Its diff shows here. Shift-click for a range; Command or Control-click to select multiple changes.',
        }),
      );
      return;
    }

    const { path, bucket, cwd } = target;
    const result = await gitDiff({
      path,
      cached: bucket === 'staged',
      cwd: cwd || undefined,
    });
    if (destroyed || sequence !== diffSequence || !isCurrent()) return;

    const graphite = isGraphiteApps();
    const nextDiffKey = JSON.stringify([cwd, path, bucket, graphite, result.ok, result.patch ?? '', result.error ?? '']);
    // Status M can remain unchanged while the file is edited: fetch every time,
    // but retain the DOM (and accessible text ranges) when the patch is identical.
    if (diffKey === nextDiffKey) return;
    diffKey = nextDiffKey;

    diffHead.replaceChildren();
    const label = el('div', 'scc-changes__diff-title');
    if (target.repo) label.append(el('span', 'scc-changes__diff-repo', target.repo));
    label.append(pathLabel(path));
    diffHead.append(
      label,
      el(
        'span',
        'scc-changes__diff-scope',
        bucket === 'staged' ? 'Staged' : bucket === 'untracked' ? 'New file' : 'Working tree',
      ),
    );

    if (!result.ok) {
      diffBody.replaceChildren(errorStrip(result.error ?? 'Could not load the diff'));
      return;
    }

    const patch = result.patch ?? '';
    const lines = parseUnifiedPatchToDiffLines(patch);
    if (lines.length === 0) {
      const binary = /^(?:Binary files .* differ|GIT binary patch)\r?$/m.test(patch);
      const emptyAddition = !binary && /^new file mode \d+\r?$/m.test(patch);
      const emptyDeletion = !binary && /^deleted file mode \d+\r?$/m.test(patch);
      const title = bucket === 'untracked' ? 'New file, not yet tracked'
        : binary ? 'Binary file changed'
        : emptyAddition ? 'Empty file added'
        : emptyDeletion ? 'Empty file removed'
        : 'No textual changes';
      diffBody.replaceChildren(emptyState({
        title,
        ...(bucket === 'untracked' ? { body: 'Stage it to see its contents as a diff.' } : {}),
      }));
      return;
    }

    const added = lines.filter((line) => line.type === 'add').length;
    const removed = lines.filter((line) => line.type === 'remove').length;
    diffHead.appendChild(diffStat(added, removed));

    if (graphite) {
      const options = el('div', 'scc-changes__diff-options');
      options.setAttribute('role', 'group');
      options.setAttribute('aria-label', 'Diff layout');
      for (const [mode, label] of [['unified', 'Unified'], ['split', 'Split']] as const) {
        const control = button({ label, variant: 'ghost', onClick: () => {
          if (diffLayout === mode) return;
          diffLayout = mode;
          for (const btn of options.querySelectorAll('button')) btn.setAttribute('aria-pressed', String(btn === control));
          paintDiff();
        } });
        control.setAttribute('aria-pressed', String(diffLayout === mode));
        options.append(control);
      }
      const summarize = button({ icon: 'sparkles', label: 'Summarize', variant: 'ghost', onClick: () => {
        showChangeSummary({ changedPaths: [path], patch, scope: bucket === 'staged' ? 'staged' : 'working-tree' });
      } });
      const actions = el('div', 'scc-changes__diff-actions');
      actions.append(options, summarize);
      diffHead.append(actions);
    }
    paintDiff();

    function paintDiff(): void {
      const mount = el('div', 'scc-diff');
      diffBody.replaceChildren(mount);
      if (graphite && diffLayout === 'split') renderSideBySidePatchDiff(mount, patch);
      else if (graphite) {
        mount.classList.add('graphite-git-patch');
        paintGraphiteFileDiff(mount, patch);
      } else renderUnifiedPromptDiff(mount, lines, { lineNumbers: true });
    }
  }

  function showChangeSummary(input: GitCommitMessagePromptInput): void {
    if (summaryAbort || destroyed) return;
    const controller = new AbortController();
    summaryAbort = controller;
    const body = el('p', 'scc-changes__summary', 'Summarizing changes…');
    void appChoice({ title: 'Change summary', message: '', body, buttons: [{ id: 'close', label: 'Close' }], cancelId: 'close' })
      .finally(() => {
        controller.abort();
        if (summaryAbort === controller) summaryAbort = null;
      });
    void fetchGitChangeSummary({
      ...input,
      signal: controller.signal,
      onPartial: (text) => { if (!controller.signal.aborted) body.textContent = text; },
    }).then(({ text, error }) => {
      if (!controller.signal.aborted) {
        body.setAttribute('role', 'status');
        body.textContent = text || error || 'The model returned an empty response.';
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        body.setAttribute('role', 'status');
        body.textContent = error instanceof Error ? error.message : 'The model request failed.';
      }
    });
  }

  return {
    show,
    /** Forget what is shown and drop any reply still on its way. */
    reset(): void {
      diffKey = null;
      diffSequence += 1;
    },
    destroy(): void {
      destroyed = true;
      summaryAbort?.abort();
      summaryAbort = null;
    },
  };
}
