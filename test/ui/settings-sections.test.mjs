import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

describe('settings-sections', () => {
  test('exports refreshSettingsSection for settings page wiring', async () => {
    const mod = await import('../../src/ui/settings-sections.ts');
    assert.equal(typeof mod.refreshSettingsSection, 'function');
  });

  test("refreshSettingsSection('servers') renders managed server list", async () => {
    const { Window } = await import('happy-dom');
    const window = new Window();
    globalThis.window = window;
    globalThis.document = window.document;

    document.body.innerHTML = `
      <div id="settingsServersBody" class="settings-section-body"></div>
    `;

    const mockServers = [
      {
        id: 'searxng',
        label: 'SearXNG',
        description: 'Local metasearch',
        kind: 'python-venv',
        healthPath: '/healthz',
        enabled: false,
        autoStart: true,
        port: 8899,
        defaultPort: 8899,
        installed: true,
        version: 'e964708c0',
        running: false,
        phase: 'stopped',
        job: null,
      },
    ];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url === '/api/servers') {
        return {
          ok: true,
          json: async () => ({ servers: mockServers }),
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const { setLocalServerAvailable } = await import('../../src/tools/config.ts');
    setLocalServerAvailable(true);

    const { refreshSettingsSection } = await import('../../src/ui/settings-sections.ts');
    await refreshSettingsSection('servers');

    const list = document.getElementById('settingsManagedServerList');
    assert.ok(list);
    const row = list.querySelector('[data-server-id="searxng"]');
    assert.ok(row);
    assert.match(row.textContent ?? '', /SearXNG/);

    globalThis.fetch = originalFetch;
    document.body.innerHTML = '';
  });

  test('Backups and Access mount independently with their own controls', async () => {
    const { Window } = await import('happy-dom');
    const window = new Window();
    globalThis.window = window;
    globalThis.document = window.document;
    document.body.innerHTML = '<div id="settingsBackupsBody"></div><div id="settingsAccessBody"></div>';
    const { setStorageModeForTests } = await import('../../src/config/storage-mode.ts');
    const { refreshSettingsSection } = await import('../../src/ui/settings-sections.ts');
    setStorageModeForTests('localStorage');
    try {
      await refreshSettingsSection('backups');
      const backups = document.getElementById('settingsBackupsBody');
      const access = document.getElementById('settingsAccessBody');
      assert.ok(backups.querySelector('#settingsBackup'));
      assert.equal(backups.querySelector('#settingsPermissions'), null);
      assert.equal(access.childElementCount, 0);
      await refreshSettingsSection('access');
      assert.ok(access.querySelector('#settingsPermissions'));
      assert.ok(access.querySelector('#settingsShellSandbox'));
      assert.equal(access.querySelector('#settingsBackup'), null);
      assert.ok(backups.querySelector('#settingsBackup'));
    } finally {
      setStorageModeForTests(null);
      document.body.innerHTML = '';
    }
  });

  test("concurrent refreshSettingsSection('general') does not duplicate groups", async () => {
    const { Window } = await import('happy-dom');
    const window = new Window();
    globalThis.window = window;
    globalThis.document = window.document;

    document.body.innerHTML = `
      <div id="settingsGeneralBody" class="settings-section-body"></div>
    `;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/config/ping') || url.includes('/api/providers')) {
        return {
          ok: true,
          json: async () => (url.includes('providers') ? { providers: [] } : { ok: true }),
        };
      }
      if (url.includes('/api/config')) {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: false, json: async () => ({}) };
    };

    const { refreshSettingsSection } = await import('../../src/ui/settings-sections.ts');
    await Promise.all([
      refreshSettingsSection('general'),
      refreshSettingsSection('general'),
    ]);

    const mount = document.getElementById('settingsGeneralBody');
    assert.ok(mount);
    assert.ok(mount.querySelector('.settings-general'), 'General section uses constrained shell');
    const updateGroups = mount.querySelectorAll('#settingsDesktopShell');
    assert.equal(updateGroups.length, 1, 'Desktop settings should appear once');

    globalThis.fetch = originalFetch;
    document.body.innerHTML = '';
  });

  test("refreshSettingsSection('notifications') uses constrained shell and emphasis groups", async () => {
    const { Window } = await import('happy-dom');
    const window = new Window();
    globalThis.window = window;
    globalThis.document = window.document;
    globalThis.localStorage = window.localStorage;

    document.body.innerHTML = `
      <div id="settingsNotificationsBody" class="settings-section-body"></div>
    `;

    const { refreshSettingsSection } = await import('../../src/ui/settings-sections.ts');
    await refreshSettingsSection('notifications');

    const mount = document.getElementById('settingsNotificationsBody');
    assert.ok(mount);
    assert.ok(mount.querySelector('.settings-general'), 'Notifications section uses constrained shell');
    assert.ok(
      mount.querySelector('.settings-group--emphasis'),
      'Notifications section uses emphasis panels',
    );
    assert.equal(
      mount.querySelectorAll('.settings-group--emphasis').length,
      2,
      'Alerts and sound groups should be bordered panels',
    );

    document.body.innerHTML = '';
  });

  test("refreshSettingsSection('voice') shows readiness, the voices and the devices, and saves one field", async () => {
    const { Window } = await import('happy-dom');
    const window = new Window();
    globalThis.window = window;
    globalThis.document = window.document;
    globalThis.localStorage = window.localStorage;

    document.body.innerHTML = '<div id="settingsVoiceBody" class="settings-section-body"></div>';

    const { setStorageModeForTests } = await import('../../src/config/storage-mode.ts');
    const { resetVoiceSettingsCache } = await import('../../src/voice/config.ts');
    setStorageModeForTests('server');
    resetVoiceSettingsCache();

    const installed = (id, kind, label) => ({ id, kind, label, detail: '', licence: '', attribution: '', downloadBytes: 1e8, diskBytes: 1e8, phase: 'installed', received: 0, total: 0, error: null });
    const status = {
      engine: { running: false, starting: false },
      models: [installed('dictation-en', 'dictation', 'English dictation'), installed('speech-kokoro', 'speech', 'Voice')],
      dictation: { language: 'en', model: 'dictation-en', ready: true, supported: true },
      readAloud: { ready: true },
      wanted: ['dictation-en', 'speech-kokoro'],
      voices: [
        { id: 'af_heart', name: 'Heart', accent: 'American', gender: 'female' },
        { id: 'bm_george', name: 'George', accent: 'British', gender: 'male' },
      ],
      languages: [{ code: 'en', name: 'English' }, { code: 'de', name: 'German' }],
    };
    const puts = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/api/config/ping')) return Response.json({ ok: true });
      if (url.includes('/api/config/meta')) {
        if (init?.method === 'PUT') {
          puts.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true });
        }
        return Response.json({ voice: { version: 2 } });
      }
      if (url.includes('/api/voice/status')) return Response.json(status);
      if (url.includes('/api/voice/legacy')) return Response.json({ bytes: 0 });
      if (url.includes('/api/providers')) return Response.json({ providers: [], activeProviderId: '' });
      return new Response('', { status: 404 });
    };

    const { refreshSettingsSection } = await import('../../src/ui/settings-sections.ts');
    await refreshSettingsSection('voice');

    const mount = document.getElementById('settingsVoiceBody');
    assert.ok(mount);
    const card = mount.querySelector('.voice-status-card');
    assert.equal(card?.getAttribute('data-state'), 'ready');
    assert.match(card?.textContent ?? '', /Try it/);
    assert.equal(mount.querySelectorAll('.voice-chip').length, 2);
    assert.equal(mount.querySelector('.voice-chip[aria-checked="true"]')?.textContent, 'HeartUS');
    assert.ok(document.getElementById('settingsVoiceMicrophone'));
    assert.ok(document.getElementById('settingsVoiceSpeaker'));
    assert.ok(document.getElementById('settingsVoiceLanguage'));

    const accuracy = document.getElementById('settingsVoiceHighAccuracy');
    accuracy.checked = true;
    accuracy.dispatchEvent(new window.Event('change', { bubbles: true }));
    for (let i = 0; i < 10 && !puts.length; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(puts, [{ voice: { version: 2, dictation: { highAccuracy: true } } }]);

    const { disposeVoiceSettings } = await import('../../src/ui/settings-voice.ts');
    disposeVoiceSettings();
    globalThis.fetch = originalFetch;
    setStorageModeForTests('localStorage');
    resetVoiceSettingsCache();
    document.body.innerHTML = '';
  });
});
