import type { ShellProfile } from '../api/terminal-pty';

/** Open a new terminal tab, in `cwd` when given, and bring it into view. */
export async function openNewTerminal(
  { shellProfileId, privateHistory, cwd }: { shellProfileId?: string; privateHistory?: boolean; cwd?: string } = {},
): Promise<string> {
  const [{ launchApp }, terminalPanel, terminalTabs] = await Promise.all([
    import('../os/router'),
    import('./terminal-panel'),
    import('./terminal-tabs'),
  ]);

  launchApp('code', { codeSection: 'chat' });
  await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
  terminalPanel.openTerminalPanel();

  for (let attempt = 0; attempt < 50 && !terminalTabs.isTerminalTabsInitialized(); attempt += 1) {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 100));
  }
  if (!terminalTabs.isTerminalTabsInitialized()) {
    throw new Error('Minnow terminal is not available.');
  }

  return terminalTabs.addTab(shellProfileId, { privateHistory, cwd });
}

/** Open a fresh interactive terminal for a command the user selected in the UI. */
export async function runCommandInNewTerminal(
  buildCommand: (profile?: ShellProfile) => string,
  options: { shellProfileId?: string; privateHistory?: boolean; cwd?: string } = {},
): Promise<void> {
  const { shellProfileId } = options;
  const [terminalTabs, terminalXterm] = await Promise.all([import('./terminal-tabs'), import('./terminal-xterm')]);
  const tabId = await openNewTerminal(options);
  await terminalXterm.waitForTerminalInputReady(tabId);
  const profile = terminalTabs.getTerminalTabShellProfile(tabId);
  if (shellProfileId && profile?.id !== shellProfileId) {
    throw new Error('The workspace shell changed. Check the connection again.');
  }
  terminalXterm.insertTextAtTerminalInput(`${buildCommand(profile)}\r`);
}
