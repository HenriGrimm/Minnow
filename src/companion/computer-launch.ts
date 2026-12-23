/**
 * What the person asked for on the other side: a chat, or a new one in a
 * project with the text they had typed. Their computer holds it and hands it to
 * this page once, under the key in `#/computer-launch?k=…`.
 */

import { isComputerView } from '../api/host-launch.ts';

interface ComputerLaunch { workspace: string; chatId: string; draft: string }

const LAUNCH_HASH = /^#\/computer-launch\?k=([A-Za-z0-9_-]+)$/;
let pending: ComputerLaunch | null = null;

async function takeLaunch(): Promise<ComputerLaunch | null> {
  const key = LAUNCH_HASH.exec(window.location.hash)?.[1];
  if (!key) return null;
  window.history.replaceState(null, '', '/');
  try {
    const response = await fetch(`/__minnow/launch/${key}`, { cache: 'no-store' });
    return response.ok ? await response.json() as ComputerLaunch : null;
  } catch { return null; }
}

/** Whether boot should go straight to work instead of the workspace picker. */
export function hasComputerLaunch(): boolean {
  return pending !== null;
}

/** Collect the launch and select its project before anything reads the workspace. */
export async function takeBootLaunch(): Promise<void> {
  pending = await takeLaunch();
  if (!pending?.workspace) return;
  const { setWorkspacePath } = await import('../config/workspace-api');
  try { await setWorkspacePath(pending.workspace); }
  catch (error) {
    // The folder may be gone; the picker is the honest place to land.
    console.warn('[computers] could not open the project:', error);
    pending = null;
  }
}

async function show(launch: ComputerLaunch): Promise<void> {
  if (launch.chatId) {
    const { launchCodeWithChat } = await import('../os/chat-launch');
    await launchCodeWithChat(launch.chatId);
    return;
  }
  const { launchApp } = await import('../os/router');
  launchApp('code');
  const { createChatWithMode } = await import('../ui/sidebar');
  // Naming the project always makes a new chat, whatever the page restored meanwhile.
  const created = await createChatWithMode({ modeId: 'build', workspacePath: launch.workspace || undefined, forceNewChat: true });
  if (!launch.draft) return;
  const { getActiveChat } = await import('../state/sessions');
  if (!created.ok || getActiveChat().id !== created.chatId) {
    // Never drop someone's text into another conversation; give it back instead.
    const { appAlert } = await import('../ui/app-dialog');
    await appAlert(launch.draft, 'Could not start a new chat. Copy your message:');
    return;
  }
  const { applyCodeLaunchOptions } = await import('../os/code-launch');
  await applyCodeLaunchOptions({ seed: launch.draft });
}

/** Once the app is ready, show what was asked for, and keep listening for more. */
export async function finishComputerLaunch(): Promise<void> {
  if (!isComputerView()) return;
  window.addEventListener('hashchange', () => {
    void takeLaunch().then(async (launch) => {
      if (!launch) return;
      if (launch.workspace) {
        const { executeWorkspaceSwitch } = await import('../ui/workspace-switch-guard');
        if (!await executeWorkspaceSwitch(launch.workspace)) return;
      }
      await show(launch);
    }).catch((error) => console.warn('[computers] could not open what was asked for:', error));
  });
  const launch = pending;
  pending = null;
  if (launch) await show(launch);
}
