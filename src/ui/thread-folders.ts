/**
 * The thread card's Folders view: what a worktree chat works in, folder by
 * folder. Its own copies show their branch and state and merge back one
 * repository at a time; the rest are shared with every other chat.
 */

import { isChatTurnInProgress } from '../chat/chat-turn-guard';
import { applyChatRunTargetChoice, isChatWorktreeSetupPending, resolveChatWorktreeRoot } from '../state/chat-worktree';
import { scheduleSaveSessions, touchChat } from '../state/sessions';
import {
  copyChatFolder, mergeChatCheckouts, readChatFolders, removeChatCheckouts,
  type ChatCheckoutRepo, type ChatFolder, type ChatFoldersStatus,
} from '../state/worktree-service';
import { invalidateWorkspaceReposCache } from '../state/workspace-repos';
import type { Chat } from '../types';
import { createButton } from './components/button';
import { isComposerRecoveryBlocked } from './composer-send';
import { createIcon } from './icon';
import { panelPathsEqual } from './panel-worktree-cwd';
import { refreshSidebarGitFacts } from './sidebar-git-state';
import { followChatCheckout } from './thread-checkout';
import { showToast } from './toast';

export interface ThreadFoldersOptions {
  host: HTMLElement;
  chat: Chat;
  /** The workspace's main folder. */
  workspace: string;
  signal: AbortSignal;
  isCurrent(): boolean;
  /** A folder was copied, shared again or merged, or the worktree was removed. */
  onChanged(): void;
  reposition(): void;
}

type Confirm = { kind: 'share'; folder: ChatFolder } | { kind: 'remove' };

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One repository's state in a few words. */
export function describeCheckout(repo: ChatCheckoutRepo): string {
  if (repo.state === 'missing') return 'Missing';
  if (repo.state === 'damaged') return 'Needs repair';
  const ahead = repo.ahead ? count(repo.ahead, 'new commit') : '';
  if (repo.changes) return [`${repo.changes} uncommitted`, ahead].filter(Boolean).join(', ');
  return ahead || 'No changes';
}

/** The card's one-line summary: what changed, else how the folders are split. */
export function summarizeChatFolders(status: ChatFoldersStatus): string {
  if (!status.ok) return status.damaged ? 'Needs attention' : 'Could not check';
  const broken = status.repos?.filter((repo) => repo.state !== 'ready') ?? [];
  if (broken.length) return `${broken.map((repo) => repo.name).join(', ')} ${broken.length === 1 ? 'needs' : 'need'} attention`;
  const changed = status.repos?.filter((repo) => repo.changes || repo.ahead) ?? [];
  if (changed.length) return changed.map((repo) => `${repo.name}: ${describeCheckout(repo)}`).join(' · ');
  const shared = status.folders?.filter((folder) => folder.shared).length ?? 0;
  return [count((status.folders?.length ?? 0) - shared + 1, 'own copy', 'own copies'), shared ? `${shared} shared` : ''].filter(Boolean).join(', ');
}

export function mountThreadFolders(options: ThreadFoldersOptions): void {
  const { host, chat, workspace, signal, reposition } = options;
  const checkout = resolveChatWorktreeRoot(chat);
  const isCurrent = () => !signal.aborted && options.isCurrent() &&
    Boolean(checkout && panelPathsEqual(resolveChatWorktreeRoot(chat) ?? '', checkout));
  const notice = document.createElement('p');
  notice.className = 'graphite-thread-card__notice';
  notice.setAttribute('role', 'status');
  const list = document.createElement('div');
  const footer = document.createElement('div');
  footer.className = 'graphite-thread-card__git-actions';
  host.append(list, notice, footer);

  let status: ChatFoldersStatus | null = null;
  let busy = '';
  let message = '';
  let confirm: Confirm | undefined;
  let discard = false;
  /** What the last merge said about each repository. */
  const results = new Map<string, string>();

  if (!checkout) {
    notice.textContent = 'This chat works in the shared folders.';
    return;
  }
  const target = { cwd: workspace, checkout };

  async function load(): Promise<void> {
    const next = await readChatFolders(target);
    if (!isCurrent()) return;
    status = next;
    render();
  }

  /** Run one change; nothing else can be clicked until it is done. */
  async function run(label: string, work: () => Promise<void>): Promise<void> {
    if (busy || !isCurrent()) return;
    if (isChatTurnInProgress(chat.id) || isChatWorktreeSetupPending(chat.id) || isComposerRecoveryBlocked()) {
      message = 'Wait for this chat to finish first.';
      render();
      return;
    }
    busy = label;
    message = '';
    render();
    try { await work(); }
    catch (error) { message = error instanceof Error ? error.message : 'Something went wrong. Try again.'; }
    busy = '';
    // Even after the card closed, the rest of the app should see the change.
    invalidateWorkspaceReposCache();
    refreshSidebarGitFacts(workspace, true);
    if (options.isCurrent()) {
      followChatCheckout(options.isCurrent);
      options.onChanged();
    }
    if (isCurrent()) await load();
  }

  const copy = (folder: ChatFolder) => run(`Copying ${folder.name}…`, async () => {
    const result = await copyChatFolder({ ...target, folderId: folder.id });
    message = result.ok ? result.warning ?? '' : result.error || `Could not copy ${folder.name}.`;
  });

  const share = (folder: ChatFolder, discardWork: boolean) => run(`Removing this chat's copy of ${folder.name}…`, async () => {
    const result = await removeChatCheckouts({ ...target, folders: [folder.id], discard: discardWork });
    if (!result.ok && result.code) {
      confirm = { kind: 'share', folder };
      discard = true;
      return;
    }
    confirm = undefined;
    message = result.ok ? keptNote(result.kept) : result.error || `Could not remove the copy of ${folder.name}.`;
  });

  const remove = (discardWork: boolean) => run('Removing this worktree…', async () => {
    const result = await removeChatCheckouts({ ...target, discard: discardWork });
    if (!result.ok) {
      if (result.code) discard = true;
      else {
        confirm = undefined;
        message = result.error || 'Could not remove this worktree.';
      }
      return;
    }
    confirm = undefined;
    const local = await applyChatRunTargetChoice(chat, { kind: 'local' });
    touchChat(chat);
    scheduleSaveSessions();
    const kept = keptNote(result.kept);
    const left = result.leftover?.length ? ` Files Minnow did not make are still in ${result.leftover[0]}.` : '';
    showToast(local.ok ? `Worktree removed. ${kept}${left}`.trim() : local.error || 'The worktree was removed. Set this chat back to Local.', local.ok ? 'success' : 'error');
  });

  const merge = (repos: ChatCheckoutRepo[]) => run('Merging…', async () => {
    const result = await mergeChatCheckouts({ ...target, repos: repos.map((repo) => repo.id) });
    for (const row of result.repos ?? []) {
      if (row.ok) results.set(row.repo, row.unchanged ? 'Nothing to merge' : `Merged into ${row.target}`);
      else results.set(row.repo, row.conflict ? `Conflicts with ${row.target}. Ask the agent to rebase on it, then merge again.` : row.error || 'Not merged');
    }
    if (!result.repos?.length) message = result.ok ? '' : result.error || 'Nothing was merged.';
    else if (!result.ok && result.repos.some((row) => row.ok)) message = 'Some folders were not merged. The others are done.';
  });

  void load();
  notice.textContent = 'Loading folders…';

  function render(): void {
    if (!isCurrent() || !status) return;
    const focused = host.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.folderAction : undefined;
    list.replaceChildren();
    footer.replaceChildren();
    footer.hidden = true;
    notice.hidden = !busy && !message && status.ok;
    notice.textContent = busy || message || (status.ok ? '' : status.error || 'Could not read this chat’s folders.');
    if (!status.ok) {
      if (status.canReset) {
        footer.hidden = false;
        footer.append(action('Use the shared folders', 'reset', () => void run('Using the shared folders…', async () => {
          const result = await removeChatCheckouts({ ...target, folders: [] });
          if (!result.ok) message = result.error || 'Could not go back to the shared folders.';
        })));
      }
      settle(focused);
      return;
    }
    const repos = status.repos ?? [];
    const folders = status.folders ?? [];
    for (const repo of repos.filter((row) => !row.folderId)) list.append(repoRow(repo));
    for (const folder of folders) {
      if (confirm?.kind === 'share' && confirm.folder.id === folder.id) {
        list.append(confirmRow(folder.name, discard ? `${folder.name} has uncommitted work in this chat's copy. Discard it?`
          : 'Remove this chat\'s copy? Its branch is kept.', discard ? 'Discard and share' : 'Use the shared folder',
        () => void share(folder, discard)));
        continue;
      }
      if (folder.shared) {
        list.append(folderRow(folder, folder.canCopy ? 'Shared' : folder.reason ?? 'Shared', folder.canCopy
          ? action('Give this chat its own copy', `copy:${folder.id}`, () => void copy(folder), `Give this chat its own copy of ${folder.name}`) : undefined));
        continue;
      }
      const own = repos.filter((repo) => repo.folderId === folder.id);
      const back = () => action('Use the shared folder', `share:${folder.id}`, () => ask({ kind: 'share', folder }), `Use the shared folder for ${folder.name}`);
      // A directory of another copied repository has no checkout of its own.
      if (!own.length) list.append(folderRow(folder, 'Own copy', back()));
      own.forEach((repo, index) => list.append(repoRow(repo, index ? undefined : back())));
    }

    if (confirm?.kind === 'remove') {
      list.append(confirmRow('Remove this worktree?', discard ? 'Some folders have uncommitted work. Removing the worktree discards it.'
        : 'The chat goes back to the shared folders. Branches are kept.', discard ? 'Discard and remove' : 'Remove', () => void remove(discard)));
    } else if (!confirm) {
      const ready = repos.filter((repo) => repo.state === 'ready' && repo.ahead && !repo.changes && repo.target && repo.branch);
      const waiting = repos.filter((repo) => repo.changes);
      footer.hidden = false;
      if (ready.length) {
        const button = action([...results.values()].some((text) => text.startsWith('Merged')) ? 'Merge the rest' : 'Merge back', 'merge', () => void merge(ready));
        button.title = [`Merge ${ready.map((repo) => `${repo.name} into ${repo.target}`).join(', ')}.`,
          waiting.length ? `Commit the changes in ${waiting.map((repo) => repo.name).join(', ')} to merge them too.` : ''].filter(Boolean).join(' ');
        footer.append(button);
      }
      footer.append(action('Remove worktree…', 'remove', () => ask({ kind: 'remove' })));
    }
    settle(focused);
  }

  function settle(focused?: string): void {
    if (focused) [...host.querySelectorAll<HTMLElement>('[data-folder-action]')].find((node) => node.dataset.folderAction === focused)?.focus();
    reposition();
  }

  function ask(next: Confirm): void {
    confirm = next;
    discard = false;
    message = '';
    render();
    host.querySelector<HTMLElement>('[data-folder-action="cancel"]')?.focus();
  }

  function action(label: string, key: string, onClick: () => void, ariaLabel?: string, danger = false): HTMLButtonElement {
    const button = createButton({ label, ariaLabel, size: 'sm', variant: danger ? 'danger' : 'ghost', disabled: Boolean(busy), onClick });
    button.dataset.folderAction = key;
    return button;
  }

  function baseRow(name: string, detail: string, title: string): HTMLDivElement {
    const row = document.createElement('div');
    row.className = 'graphite-thread-card__row';
    const body = document.createElement('span');
    body.className = 'graphite-thread-card__row-body';
    const label = document.createElement('span');
    label.className = 'graphite-thread-card__name';
    label.textContent = name;
    const note = document.createElement('span');
    note.className = 'graphite-thread-card__detail';
    note.textContent = detail;
    note.title = title;
    body.append(label, note);
    row.append(createIcon('folder', { size: 14 }), body);
    return row;
  }

  function folderRow(folder: ChatFolder, detail: string, button?: HTMLButtonElement): HTMLDivElement {
    const row = baseRow(folder.name, detail, folder.path);
    if (button) row.append(button);
    return row;
  }

  function repoRow(repo: ChatCheckoutRepo, button?: HTMLButtonElement): HTMLDivElement {
    const row = baseRow(repo.name, [repo.branch || (repo.state === 'ready' ? 'No branch' : ''), describeCheckout(repo)].filter(Boolean).join(' · '), repo.path);
    const result = results.get(repo.id);
    if (result) {
      const line = document.createElement('span');
      line.className = 'graphite-thread-card__detail graphite-thread-card__detail--wrap';
      line.textContent = result;
      row.querySelector('.graphite-thread-card__row-body')!.append(line);
    }
    if (button) row.append(button);
    return row;
  }

  function confirmRow(name: string, detail: string, label: string, onConfirm: () => void): HTMLDivElement {
    const row = baseRow(name, detail, '');
    row.classList.add('graphite-thread-card__row--confirmation');
    row.firstElementChild!.remove();
    row.append(action('Cancel', 'cancel', () => { confirm = undefined; discard = false; render(); }), action(label, 'confirm', onConfirm, undefined, true));
    return row;
  }
}

/** Branches outlive their worktree; say where unmerged commits went. */
function keptNote(kept?: Array<{ name: string; branch: string; commits: number }>): string {
  return kept?.length ? `${kept.map((row) => `${row.name} keeps ${count(row.commits, 'unmerged commit')} on ${row.branch}`).join('. ')}.` : '';
}
