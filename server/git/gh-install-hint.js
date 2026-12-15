/**
 * How to install gh on the machine running Minnow: a command to copy, or the
 * download page where there is no single package manager to name.
 * @param {string} [platform]
 * @returns {{ command: string } | { url: string }}
 */
export function ghInstallHint(platform = process.platform) {
  if (platform === 'win32') return { command: 'winget install --id GitHub.cli' };
  if (platform === 'darwin') return { command: 'brew install gh' };
  return { url: 'https://cli.github.com' };
}
