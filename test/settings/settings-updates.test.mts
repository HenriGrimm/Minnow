import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Window } from 'happy-dom';
import type { MinnowUpdaterStatus } from '../../src/electron.d.ts';
import { createUpdateCenter } from '../../src/os/update-center.ts';
import { disposeAppUpdatesSettings, renderAppUpdatesSettings } from '../../src/ui/settings-updates.ts';

let win: Window;
const originalFetch = globalThis.fetch;
afterEach(() => { disposeAppUpdatesSettings(); win?.close(); globalThis.fetch = originalFetch; });

test('Settings shares progress, restart, release notes and manual check for installed CLIs', async () => {
  win = new Window({ url: 'http://localhost' });
  Object.assign(globalThis, { document: win.document, window: win, HTMLElement: win.HTMLElement });
  let status: MinnowUpdaterStatus = {
    state: 'idle', supported: true, unsupportedReason: null, installedVersion: '1.2.3', channel: 'stable',
    pendingVersion: null, releaseNotes: null, progressPercent: null, lastCheckedAt: Date.now(),
    nextCheckAt: null, errorMessage: null,
  };
  let listener: (status: MinnowUpdaterStatus) => void = () => {};
  const calls: string[] = [];
  window.minnow = { updater: {
    getStatus: async () => status,
    onStatusChanged: cb => { listener = cb; return () => {}; },
    checkNow: async () => { calls.push('check'); return status; },
    setChannel: async channel => { calls.push(channel); listener(status = { ...status, channel }); return status; },
    restart: async () => { calls.push('restart'); return false; },
  } } as typeof window.minnow;
  globalThis.fetch = async url => {
    calls.push(String(url));
    return Response.json({ checkedAt: Date.now(), items: [] });
  };
  const mount = document.createElement('div');
  document.body.append(mount);
  const center = createUpdateCenter();
  renderAppUpdatesSettings(mount, center);
  await center.checkComponents();
  assert.match(mount.textContent!, /v1\.2\.3/);
  assert.match(mount.textContent!, /No CLI providers are installed/);
  await center.check();
  assert.ok(calls.includes('check'));
  assert.ok(calls.includes('/api/models/agent-clis/updates?refresh=1'));

  listener(status = { ...status, state: 'downloading', pendingVersion: '1.3.0', progressPercent: 41,
    releaseNotes: '### Changes\n- Reliability fixes' });
  const progress = mount.querySelector('progress')!;
  const notes = mount.querySelector('details')!;
  assert.equal(progress.value, 41);
  assert.equal(progress.getAttribute('aria-label'), 'Minnow download progress');
  notes.open = true;
  listener(status = { ...status, progressPercent: 72 });
  assert.equal(progress.value, 72);
  assert.equal(mount.querySelector('.updates-download__percent')!.textContent, '72%');
  listener(status = { ...status, state: 'ready' });
  assert.ok(progress.closest('[hidden]'));
  assert.equal(notes.open, true);
  assert.match(notes.textContent!, /Reliability fixes/);
  await center.restart();
  assert.match(mount.textContent!, /Could not restart Minnow/);
  const beta = mount.querySelector<HTMLInputElement>('[name="settings-update-channel"][value="beta"]')!;
  beta.checked = true;
  beta.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
  assert.ok(calls.includes('beta'));
});

test('Settings lists installed CLIs not used in Minnow in a quieter group', async () => {
  win = new Window({ url: 'http://localhost' });
  Object.assign(globalThis, { document: win.document, window: win, HTMLElement: win.HTMLElement });
  globalThis.fetch = async () => Response.json({ checkedAt: Date.now(), items: [
    { kind: 'claude', label: 'Claude Code', installedVersion: '1.2.0', latestVersion: '1.2.0', state: 'current', enabled: true },
    { kind: 'codex', label: 'Codex CLI', installedVersion: '0.9.0', latestVersion: null, state: 'unavailable', enabled: false },
  ] });
  const mount = document.createElement('div');
  document.body.append(mount);
  const center = createUpdateCenter();
  renderAppUpdatesSettings(mount, center);
  await center.checkComponents();
  const quiet = mount.querySelector<HTMLElement>('.updates-group--quiet');
  assert.ok(quiet, 'a separate group for CLIs not in use');
  assert.equal(quiet.hidden, false);
  assert.match(quiet.textContent!, /Installed, not used in Minnow/);
  assert.match(quiet.textContent!, /Codex CLI/);
  assert.doesNotMatch(quiet.textContent!, /Claude Code/);
  // A CLI not in use never makes the summary say something went wrong.
  assert.doesNotMatch(mount.textContent!, /could not be checked/i);
  assert.equal(quiet.querySelector<HTMLButtonElement>('[aria-label="Update Codex CLI"]')!.hidden, true);
});

test('Settings lists engines, prevents restart during updates and refreshes installed versions', async () => {
  win = new Window({ url: 'http://localhost' });
  Object.assign(globalThis, { document: win.document, window: win, HTMLElement: win.HTMLElement });
  let version = '0.31.3';
  let finish!: () => void;
  const calls: string[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    if (init?.method === 'POST') {
      await new Promise<void>(resolve => { finish = resolve; });
      version = '0.32.2';
      return Response.json({ installedVersion: version });
    }
    if (String(url).includes('agent-clis')) return Response.json({ items: [] });
    return Response.json({ checkedAt: Date.now(), engines: [
      { kind: 'mlx-lm', label: 'MLX', installedVersion: version, latestVersion: '0.32.2', state: version === '0.32.2' ? 'current' : 'available' },
      { kind: 'llama-cpp', label: 'llama.cpp', installedVersion: 'b9000', latestVersion: 'b10000', state: 'available' },

    ] });
  };
  const mount = document.createElement('div');
  document.body.append(mount);
  const center = createUpdateCenter();
  renderAppUpdatesSettings(mount, center);
  await center.checkComponents();
  assert.match(mount.textContent!, /Model engines/);
  assert.match(mount.textContent!, /b9000 → b10000/);
  assert.match(mount.textContent!, /v0\.31\.3 → v0\.32\.2/);

  const button = mount.querySelector<HTMLButtonElement>('[aria-label="Update MLX"]')!;
  const updating = center.updateComponent('mlx-lm');
  assert.equal(button.disabled, true);
  assert.equal(center.isInstalling(), true);
  assert.ok(Array.from(mount.querySelectorAll('button')).find(el => el.textContent === 'Restart to update')?.disabled);
  finish();
  await updating;
  assert.ok(calls.includes('/api/models/engines/mlx-lm/update'));
  assert.ok(calls.includes('/api/models/engines/updates?refresh=1'));
  assert.equal(button.hidden, true);
  assert.equal(center.isInstalling(), false);
  assert.deepEqual(center.pendingUpdates(), ['llama-cpp:b10000']);
});
