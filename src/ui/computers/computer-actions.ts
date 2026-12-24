import { changeComputer, refreshComputers, removeComputer, retryComputer, type Computer } from '../../api/computers.ts';
import { appAlert, appConfirm, appPrompt } from '../app-dialog.ts';
import type { MenuItem } from '../context-menu.ts';
import { showToast } from '../toast.ts';
import { openComputer } from './open-computer.ts';
import { isLeadShared, setLeadShared } from './shared-lead.ts';

const report = (error: unknown): void => { showToast(error instanceof Error ? error.message : 'Something went wrong. Try again.', 'error'); };

function ago(at: number): string {
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}

/** One line on whether the computer answers, and how. */
export function describeConnection(computer: Computer): string {
  if (computer.state === 'online') {
    const route = computer.route === 'lan' ? 'Connected over home Wi-Fi' : 'Connected through Anywhere';
    return computer.outdated ? `${route} · Minnow ${computer.version} there is older than here` : route;
  }
  if (computer.state === 'connecting') return 'Connecting…';
  if (computer.state === 'revoked') return 'It no longer accepts this computer. Remove it, then add it again.';
  if (computer.state === 'incompatible') return 'Update Minnow on that computer';
  return computer.updatedAt ? `Offline · updated ${ago(computer.updatedAt)}` : 'Offline';
}

export async function renameComputer(computer: Computer): Promise<void> {
  const name = (await appPrompt('Name this computer', computer.name, { title: 'Rename computer', confirmLabel: 'Save' }))?.trim();
  if (!name || name === computer.name) return;
  try { await changeComputer(computer.id, { name }); await refreshComputers(); } catch (error) { report(error); }
}

export async function confirmRemoveComputer(computer: Computer): Promise<void> {
  const confirmed = await appConfirm(`This computer forgets ${computer.name} and signs out of it. Nothing on ${computer.name} is deleted.`, {
    title: `Remove ${computer.name}?`, confirmLabel: 'Remove', danger: true,
  });
  if (!confirmed) return;
  try {
    const result = await removeComputer(computer.id);
    void window.minnow?.computers?.close(computer.id);
    await refreshComputers();
    if (result.signedOut) showToast(`${result.name} removed`);
    else await appAlert(`${result.name} could not be reached, so it still lists this computer. To end that access, open Settings → Devices on ${result.name} and disconnect this computer there.`, 'Removed here, still active there');
  } catch (error) { report(error); }
}

export function computerMenu(computer: Computer): MenuItem[] {
  const items: MenuItem[] = [
    { id: 'open', label: `Open ${computer.name}`, onSelect: () => void openComputer(computer.id) },
  ];
  if (computer.state === 'offline') items.push({ id: 'retry', label: 'Try again now', onSelect: () => void retryComputer(computer.id).then(refreshComputers, report) });
  items.push(
    isLeadShared(computer.id)
      ? { id: 'lead', label: 'Stop sharing the Lead', onSelect: () => setLeadShared(computer, false) }
      : { id: 'lead', label: 'Share the Lead', onSelect: () => setLeadShared(computer, true) },
    { id: 'rename', label: 'Rename…', onSelect: () => renameComputer(computer) },
    { kind: 'separator' },
    { id: 'remove', label: 'Remove…', danger: true, onSelect: () => confirmRemoveComputer(computer) },
  );
  return items;
}
