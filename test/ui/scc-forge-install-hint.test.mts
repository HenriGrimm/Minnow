/**
 * "GitHub CLI not found" offers the install step for the machine running
 * Minnow, not always winget.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forgeUnavailableCopy } from '../../src/ui/scc-shared.ts';
import type { ForgeStatus } from '../../src/state/forge-api.ts';

const missing = (installHint: ForgeStatus['installHint']): ForgeStatus => ({
  ok: true, host: 'github', hostname: 'github.com', remoteUrl: 'https://github.com/a/b.git', repo: 'a/b',
  supported: false, cliInstalled: false, cliVersion: '', authenticated: false,
  reason: 'The GitHub CLI (gh) is not installed. Install it to manage pull requests and CI.', installHint,
});

test('macOS is told to use Homebrew and Linux gets the download page', () => {
  assert.equal(forgeUnavailableCopy(missing({ command: 'brew install gh' }), 'CI').hint, 'brew install gh');
  assert.equal(forgeUnavailableCopy(missing({ command: 'winget install --id GitHub.cli' }), 'CI').hint, 'winget install --id GitHub.cli');
  const linux = forgeUnavailableCopy(missing({ url: 'https://cli.github.com' }), 'Pull requests');
  assert.equal(linux.hint, undefined);
  assert.deepEqual(linux.link, { label: 'Install GitHub CLI', href: 'https://cli.github.com' });
});
