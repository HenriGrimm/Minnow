/**
 * "Settings → …" hints in notification text → the Settings page they name.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findSettingsLink } from '../../src/ui/settings-link.ts';

describe('findSettingsLink', () => {
  it('opens the section a message names', () => {
    assert.deepEqual(
      findSettingsLink('Cannot reach providers (Cursor Agent, DeepSeek). Check Settings → Providers.'),
      { section: 'providers', label: 'Settings → Providers' },
    );
  });

  it('keeps provider recovery clickable under the current Models location', () => {
    assert.deepEqual(findSettingsLink('Cannot reach providers. Check Models → Providers.'), {
      section: 'providers', label: 'Models → Providers',
    });
  });

  it('prefers the deepest named section', () => {
    assert.equal(findSettingsLink('adjust timeouts in Settings → Agents → Watchdog.')?.section, 'watchdog');
    assert.equal(findSettingsLink('Turn on Two-way mirror in Settings → Issues → GitHub')?.section, 'github');
    assert.equal(findSettingsLink('Sign in under Settings → External Connections → Supabase.')?.section, 'external-connections');
    assert.equal(findSettingsLink('set its path in Settings → Tools → Browser.')?.section, 'browser');
    assert.equal(findSettingsLink('Settings → General → Filesystem access (dangerous)')?.section, 'access');
  });

  it('resolves the current group → section paths used in runtime errors', () => {
    assert.deepEqual(
      findSettingsLink('Change the global permission level in Settings → Data and privacy → Access before running unattended work.'),
      { section: 'access', label: 'Settings → Data and privacy → Access' },
    );
    assert.equal(findSettingsLink('Add one in Settings → Extensions → Web search.')?.section, 'search');
    assert.equal(findSettingsLink('Use Settings → Data and privacy → Backups.')?.section, 'backups');
  });

  it('ignores trailing prose and falls back to a known parent', () => {
    assert.deepEqual(
      findSettingsLink('Select Tavily in Settings → Tools for headless mode.'),
      { section: 'tools', label: 'Settings → Tools' },
    );
    assert.deepEqual(
      findSettingsLink('Pick one in Settings → Agents → Something new'),
      { section: 'agent-center', label: 'Settings → Agents' },
    );
  });

  it('returns null when no known section is named', () => {
    assert.equal(findSettingsLink('Restore it in Settings → Apps.'), null);
    assert.equal(findSettingsLink('Push rejected'), null);
    assert.equal(findSettingsLink(undefined), null);
  });
});
