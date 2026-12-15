import '../styles/git-no-repo.css';
import { iconHtml } from './icon';
import {
  isGitSetupBackgroundBusy,
  startGitSetupBackgroundChat,
} from '../chat/git-setup-background';

const DEFAULT_HINT =
  'This workspace is not tracked with git. Initialize to see branches, changes, and commit history.';

/** True when git status failed because the workspace root is not a repository. */
export function isMissingGitRepositoryError(message?: string): boolean {
  return Boolean(message && /not a git repository/i.test(message));
}

export type GitUnavailableKind = 'git-missing' | 'dubious-ownership';

/**
 * Git cannot run, or refuses this folder. Set up git must not be offered:
 * the folder may already be a repository.
 */
export function gitUnavailableKind(message?: string): GitUnavailableKind | null {
  if (!message) return null;
  if (/dubious ownership/i.test(message)) return 'dubious-ownership';
  if (/^Git isn't installed/i.test(message)) return 'git-missing';
  return null;
}

function applySetupButtonBusy(action: HTMLButtonElement, busy: boolean): void {
  action.disabled = busy;
  action.textContent = busy ? 'Setting up…' : 'Set up git';
}

/** Informational block with optional Set up git CTA. */
export function renderGitNoRepositoryState(
  host: HTMLElement,
  options?: { hint?: string; onSetupGit?: () => void; error?: string },
): void {
  const unavailable = gitUnavailableKind(options?.error);
  if (unavailable && options?.error) {
    renderGitUnavailableState(host, unavailable, options.error);
    return;
  }
  host.replaceChildren();

  const block = document.createElement('div');
  block.className = 'git-no-repo';
  block.setAttribute('role', 'status');

  const icon = document.createElement('div');
  icon.className = 'git-no-repo__icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = iconHtml('gitGraph');

  const title = document.createElement('p');
  title.className = 'git-no-repo__title';
  title.textContent = 'No git repository';

  const hint = document.createElement('p');
  hint.className = 'git-no-repo__hint';
  hint.textContent = options?.hint ?? DEFAULT_HINT;

  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'git-no-repo__btn';
  applySetupButtonBusy(action, !options?.onSetupGit && isGitSetupBackgroundBusy());
  action.addEventListener('click', () => {
    if (options?.onSetupGit) {
      options.onSetupGit();
      return;
    }
    void handleDefaultSetupGitClick(action);
  });

  block.append(icon, title, hint, action);
  host.appendChild(block);
}

/** Git is missing or distrusts the folder: explain the fix instead of Set up git. */
function renderGitUnavailableState(host: HTMLElement, kind: GitUnavailableKind, error: string): void {
  host.replaceChildren();

  const block = document.createElement('div');
  block.className = 'git-no-repo';
  block.setAttribute('role', 'status');
  block.dataset.state = kind;

  const icon = document.createElement('div');
  icon.className = 'git-no-repo__icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = iconHtml('warning');

  const title = document.createElement('p');
  title.className = 'git-no-repo__title';

  const hint = document.createElement('p');
  hint.className = 'git-no-repo__hint';
  block.append(icon, title, hint);

  const command = kind === 'dubious-ownership'
    ? /git config --global --add safe\.directory .+/.exec(error)?.[0]?.trim()
    : undefined;
  title.textContent = kind === 'git-missing' ? "Git isn't installed" : "Git doesn't trust this folder";
  if (!command) {
    hint.textContent = error;
  } else {
    hint.textContent =
      'This repository belongs to a different user account, so Git will not open it. If you trust this folder, run this command, then refresh.';
    const code = document.createElement('code');
    code.className = 'git-no-repo__command';
    code.textContent = command;
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'git-no-repo__btn';
    copy.textContent = 'Copy command';
    copy.addEventListener('click', () => {
      void navigator.clipboard.writeText(command).then(
        () => { copy.textContent = 'Copied'; },
        () => { copy.textContent = 'Could not copy'; },
      );
    });
    block.append(code, copy);
  }
  host.appendChild(block);
}

/** Stay on the current surface; run /git-setup in a background chat. */
async function handleDefaultSetupGitClick(action: HTMLButtonElement): Promise<void> {
  if (action.disabled) return;
  applySetupButtonBusy(action, true);
  const result = await startGitSetupBackgroundChat();
  if (!result.ok) {
    applySetupButtonBusy(action, false);
    return;
  }
  if (!isGitSetupBackgroundBusy()) applySetupButtonBusy(action, false);
}
