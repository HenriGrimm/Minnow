/**
 * "Give this chat its own copy of": which of the workspace's folders a new
 * worktree chat copies. Shown only in a workspace with added folders. The server
 * remembers the choice and reads it when it creates the worktree.
 */

import { readOwnCopies, saveOwnCopies, type OwnCopyFolder } from '../state/worktree-service.ts';
import { createIcon } from './icon';
import { setStatus } from './status.ts';

export interface OwnCopiesInput {
  /** The workspace's main folder. */
  cwd: string;
  chatId: string;
  /** The main folder's name, shown as the copy that is always made. */
  mainName: string;
}

// Writes go out in the order they were clicked; creating a worktree waits for them.
let saving: Promise<unknown> = Promise.resolve();

/** Resolves once every choice made so far is stored. */
export function ownCopiesSaved(): Promise<unknown> {
  return saving;
}

function checkRow(name: string, detail: string, checked: boolean, disabled: boolean): HTMLButtonElement {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'composer-run-target-menu__item composer-run-target-menu__item--check';
  row.setAttribute('role', 'menuitemcheckbox');
  row.setAttribute('aria-checked', String(checked));
  row.disabled = disabled;
  const box = document.createElement('span');
  box.className = 'composer-run-target-menu__check';
  box.append(createIcon('check', { size: 10 }));
  const label = document.createElement('span');
  label.className = 'composer-run-target-menu__name';
  label.textContent = name;
  const note = document.createElement('span');
  note.className = 'composer-run-target-menu__detail';
  note.textContent = detail;
  row.append(box, label, note);
  row.title = `${name} · ${detail}`;
  return row;
}

const detailOf = (folder: OwnCopyFolder) => !folder.canCopy ? folder.reason ?? 'Shared'
  : folder.copy ? folder.branch ? `from ${folder.branch}` : 'Own copy' : 'Shared';

/** The checklist, or null when there is nothing to choose. */
export async function createOwnCopiesSection({ cwd, chatId, mainName }: OwnCopiesInput): Promise<HTMLElement | null> {
  // A click whose write is still on its way would otherwise read back as undone.
  await saving;
  const result = await readOwnCopies({ cwd, chatId });
  if (!result.ok || !result.folders?.length) return null;
  const folders = result.folders;
  const section = document.createElement('div');
  section.className = 'composer-run-target-menu__section';
  section.setAttribute('role', 'group');
  section.setAttribute('aria-label', 'Give this chat its own copy of');
  const heading = document.createElement('div');
  heading.className = 'composer-run-target-menu__heading';
  heading.textContent = 'Give this chat its own copy of';
  const hasGit = result.main?.git !== false;
  const main = checkRow(mainName, hasGit ? result.main?.branch ? `from ${result.main.branch}` : 'Always copied' : 'No Git', hasGit, true);
  section.append(heading, main);

  for (const folder of folders) {
    const row = checkRow(folder.name, detailOf(folder), folder.canCopy && folder.copy, !folder.canCopy);
    const sync = () => {
      row.setAttribute('aria-checked', String(folder.copy));
      row.querySelector('.composer-run-target-menu__detail')!.textContent = detailOf(folder);
      row.title = `${folder.name} · ${detailOf(folder)}`;
    };
    row.addEventListener('click', () => {
      folder.copy = !folder.copy;
      sync();
      const shared = folders.filter((other) => other.canCopy && !other.copy).map((other) => other.id);
      saving = saving.then(async () => {
        const saved = await saveOwnCopies({ cwd, chatId, shared });
        if (saved.ok) return;
        folder.copy = !folder.copy;
        sync();
        setStatus('error', saved.error || 'Could not save which folders this chat copies.');
      });
    });
    section.append(row);
  }
  return section;
}
