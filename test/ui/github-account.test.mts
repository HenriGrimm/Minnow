import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { mountGitHubAccount } from '../../src/ui/github-account';

// Settings → Code & workspace → GitHub. Ported from the retired onboarding
// GitHub step, which mounted the same panel.

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function setup(t: any, response: (op: string) => unknown) {
  const win = new Window();
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => new Response(JSON.stringify(await response(JSON.parse(String(options.body)).op))));
  Object.assign(globalThis, { window: win, document: win.document });
  const container = document.createElement('div');
  document.body.append(container);
  t.after(() => win.close());
  return container;
}

test('an existing login shows as connected, and a missing CLI links to its download', async t => {
  let installed = true;
  const container = setup(t, () => ({ ok: true, installed, authenticated: installed, login: 'octocat', flow: null }));
  const values: boolean[] = [];
  let cleanup = mountGitHubAccount(container, value => values.push(value));
  await flush();
  assert.equal(values.at(-1), true);
  assert.match(container.textContent || '', /Connected as @octocat/);
  cleanup();
  container.replaceChildren();
  installed = false;
  cleanup = mountGitHubAccount(container, value => values.push(value));
  await flush();
  assert.equal(values.at(-1), false);
  assert.equal(container.querySelector('a')?.href, 'https://cli.github.com/');
  cleanup();
});

test('device flow renders a code, verifies completion and clears polling on cleanup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let completed = false;
  const calls: string[] = [];
  const container = setup(t, op => {
    calls.push(op);
    if (op === 'githubAuthStatus') return { ok: true, installed: true, authenticated: completed, login: completed ? 'octocat' : '', flow: null };
    if (op === 'githubAuthStart') return { ok: true, flow: { state: 'pending', code: 'ABCD-1234' } };
    completed = true;
    return { ok: true, flow: { state: 'complete', code: '' } };
  });
  const cleanup = mountGitHubAccount(container);
  await flush();
  container.querySelector<HTMLButtonElement>('.github-account__primary')!.click();
  await flush();
  assert.equal(container.querySelector('code')?.textContent, 'ABCD-1234');
  assert.equal(container.querySelector('a')?.href, 'https://github.com/login/device');
  t.mock.timers.tick(1500);
  await flush();
  assert.match(container.textContent || '', /Connected as @octocat/);
  assert.equal(container.querySelector('code') === null, true);
  cleanup();
  const count = calls.length;
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(calls.length, count);
});

test('late status results cannot report a connection after cleanup', async t => {
  let resolve!: (value: unknown) => void;
  const container = setup(t, () => new Promise(r => { resolve = r; }));
  const values: boolean[] = [];
  const cleanup = mountGitHubAccount(container, value => values.push(value));
  cleanup();
  resolve({ ok: true, installed: true, authenticated: true, login: 'octocat', flow: null });
  await flush();
  assert.equal(values.includes(true), false);
});

test('macOS GitHub setup installs inline and continues to browser sign-in', async t => {
  let installed = false;
  const calls: string[] = [];
  const container = setup(t, op => {
    calls.push(op);
    return op === 'githubAuthStart' ? { ok: true, flow: { state: 'pending', code: 'ABCD-1234' } }
      : { ok: true, installed, installable: true, authenticated: false, flow: null };
  });
  const authFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: unknown, options: RequestInit) => {
    if (String(url).startsWith('/api/system/dev-tools')) {
      assert.equal(options.method, 'POST');
      installed = true;
      return new Response(JSON.stringify({ state: 'ready', message: 'Tools are ready.' }));
    }
    return authFetch(url as string, options);
  });
  const cleanup = mountGitHubAccount(container);
  t.after(cleanup);
  await flush();
  const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Set up GitHub')!;
  assert.equal(button.hidden, false);
  button.click();
  await flush();
  assert.ok(calls.includes('githubAuthStart'));
  assert.equal(container.querySelector('code')?.textContent, 'ABCD-1234');
});
