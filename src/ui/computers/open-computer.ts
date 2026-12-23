import { requestComputerLink, type ComputerLaunch } from '../../api/computers.ts';
import { showToast } from '../toast.ts';

/** Show another computer in its own window, at a chat or a new one when asked. Returns whether it opened. */
export async function openComputer(id: string, launch?: ComputerLaunch): Promise<boolean> {
  const shell = window.minnow?.computers;
  // A browser only allows a new tab during the click itself, so open it before asking.
  const tab = shell ? null : window.open('', `minnow-computer-${id}`);
  try {
    const link = await requestComputerLink(id, launch);
    if (shell) {
      const result = await shell.open({ id, name: link.name, url: link.url, hash: link.hash });
      if (!result.ok) throw new Error(result.error);
    } else if (tab) {
      tab.location.href = link.url;
      tab.focus();
    } else throw new Error('The browser blocked the new tab. Allow pop-ups for Minnow, then try again.');
    return true;
  } catch (error) {
    if (tab?.location.href === 'about:blank') tab.close();
    showToast(error instanceof Error ? error.message : 'Could not open that computer.', 'error');
    return false;
  }
}
