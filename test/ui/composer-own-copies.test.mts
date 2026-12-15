import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { setLocalServerAvailableForTests } from '../../src/tools/config.ts';
import { createEmptyChatObject, setSessionStateForTests } from '../../src/state/sessions.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { initComposerRunTarget } from '../../src/ui/composer-run-target.ts';

const folder = (id: string, name: string, isMain = false) => ({ id, name, path: `/${name}`, isMain, exists: true });

test('with several folders the worktree button asks which ones to copy', async () => {
  const dom = new Window();
  const requests: any[] = [];
  const chat = createEmptyChatObject('model', '/web');
  chat.gitBranch = 'main';
  let saveFails = false;
  installHappyDomGlobals(dom, { fetch: (async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    requests.push(body);
    if (body.op === 'own_copies') return Response.json({ ok: true, main: { branch: 'main', git: true }, folders: [
      { id: 'api', name: 'api', branch: 'feat/rates', canCopy: true, copy: true },
      { id: 'assets', name: 'design-assets', branch: '', canCopy: false, copy: false, reason: 'Shared, no Git' },
    ] });
    if (body.op === 'set_own_copies') return Response.json(saveFails ? { ok: false, error: 'Disk full' } : { ok: true });
    return Response.json({ ok: true, current: 'main', output: 'worktree /web\nHEAD abc\nbranch refs/heads/main\n' });
  }) as typeof fetch });
  globalThis.CustomEvent = dom.CustomEvent as typeof CustomEvent;
  setStorageModeForTests('localStorage');
  setLocalServerAvailableForTests(true);
  setWorkspaceFromServer({ path: '/web', label: 'Shop', isDefault: false, folders: [folder('.', 'web', true), folder('api', 'api'), folder('assets', 'design-assets')] } as never);
  setSessionStateForTests({ chats: [chat], activeId: chat.id });
  document.body.innerHTML = '<div id="composerControls"></div>';
  const wait = async (ready: () => unknown, what: string) => {
    for (let i = 0; i < 100 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(ready(), what);
  };
  const checks = () => [...document.querySelectorAll<HTMLButtonElement>('#composerRunTargetMenu [role="menuitemcheckbox"]')];
  const texts = () => checks().map(row => [...row.querySelectorAll('span')].slice(1).map(node => node.textContent).join(' | '));
  try {
    initComposerRunTarget();
    const button = document.getElementById('composerRunTargetBtn') as HTMLButtonElement;
    assert.equal(button.getAttribute('aria-label'), 'Worktree options');
    button.click();
    await wait(() => checks().length === 3, 'the checklist opens');
    assert.equal(chat.worktreeEnabled, undefined, 'opening the menu enables nothing');
    assert.deepEqual(texts(), ['web | from main', 'api | from feat/rates', 'design-assets | Shared, no Git']);
    assert.deepEqual(checks().map(row => [row.disabled, row.getAttribute('aria-checked')]), [[true, 'true'], [false, 'true'], [true, 'false']]);
    const [asked] = requests.filter(row => row.op === 'own_copies');
    assert.deepEqual([asked.cwd, asked.chatId], ['/web', chat.id]);

    checks()[1].click();
    assert.equal(checks()[1].getAttribute('aria-checked'), 'false');
    assert.equal(texts()[1], 'api | Shared');
    await wait(() => requests.some(row => row.op === 'set_own_copies'), 'the choice is saved');
    assert.deepEqual(requests.find(row => row.op === 'set_own_copies').shared, ['api']);

    saveFails = true;
    checks()[1].click();
    await wait(() => checks()[1].getAttribute('aria-checked') === 'false', 'a failed save puts the box back');

    const enable = [...document.querySelectorAll<HTMLButtonElement>('#composerRunTargetMenu button')].find(row => row.textContent === 'Enable worktree')!;
    enable.click();
    await wait(() => chat.worktreeEnabled, 'Enable worktree still enables');
    assert.equal(requests.some(row => row.op === 'enable_chat'), false);

    // The choice stays open until the worktree is made on send.
    button.click();
    await wait(() => checks().length === 3, 'the checklist is still there');
  } finally {
    resetWorkspaceStateForTests();
    setLocalServerAvailableForTests(false);
    await teardownHappyDomAsync(dom);
  }
});
