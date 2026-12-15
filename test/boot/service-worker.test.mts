import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerShellServiceWorker, type ServiceWorkerHost } from '../../src/boot/service-worker.ts';

function fakeContainer() {
  const calls = { registered: [] as string[], unregistered: 0 };
  const container: ServiceWorkerHost['container'] = {
    register: async (url: string | URL) => { calls.registered.push(String(url)); return {} as ServiceWorkerRegistration; },
    getRegistrations: async () => [
      { unregister: async () => { calls.unregistered += 1; return true; } } as unknown as ServiceWorkerRegistration,
    ],
  };
  return { calls, container };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('a browser tab or phone registers the shell worker', async () => {
  const { calls, container } = fakeContainer();
  registerShellServiceWorker({ secure: true, container, electron: false, dev: false });
  await settle();
  assert.deepEqual(calls.registered, ['sw.js']);
  assert.equal(calls.unregistered, 0);
});

test('the desktop shell never registers it and drops one an earlier build left', async () => {
  const { calls, container } = fakeContainer();
  registerShellServiceWorker({ secure: true, container, electron: true, dev: false });
  await settle();
  assert.deepEqual(calls.registered, []);
  assert.equal(calls.unregistered, 1);
});

test('the Vite dev server does not register it', async () => {
  const { calls, container } = fakeContainer();
  registerShellServiceWorker({ secure: true, container, electron: false, dev: true });
  await settle();
  assert.deepEqual(calls.registered, []);
});
