import { createProductionChatRuntime, setProductionChatRuntimeFactory } from '../../server/chats/runtime.js';
import { createChatTurnRegistry } from '../../server/chat-turns/middleware.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from '../remote/helpers.mjs';

/** The chat runtime, as the app starts it on first use. */
export function useChatRuntime() {
  setProductionChatRuntimeFactory(async () => {
    const runtime = createProductionChatRuntime({ turns: createChatTurnRegistry({ generations: () => [] }) });
    await runtime.start();
    return runtime;
  });
}

export async function startOtherComputer() {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-other-')));
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./other-computer.mjs', import.meta.url))], {
    env: { ...process.env, MINNOW_HOME: home, MINNOW_LAN_PORT: String(port),
      MINNOW_TAILNET_BIN: fileURLToPath(new URL('../fixtures/remote/fake-tailnet-sidecar.mjs', import.meta.url)),
      FAKE_TAILNET_DNS: '127.0.0.1', FAKE_TAILNET_PORT_FILE: path.join(home, 'fake-port'), NODE_TEST_CONTEXT: '' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const waiting = new Map();
  let next = 0;
  const ready = new Promise((resolve, reject) => {
    child.once('exit', code => reject(new Error(`The other computer exited with ${code}`)));
    child.on('message', message => {
      if (message.ready) { resolve(); return; }
      const { settle, fail } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) fail(new Error(message.error)); else settle(message.result);
    });
  });
  await ready;
  const call = (command, input) => new Promise((settle, fail) => {
    const id = ++next;
    waiting.set(id, { settle, fail });
    child.send({ id, command, input });
  });
  return {
    home, port, call, origin: `http://127.0.0.1:${port}`,
    async connectLink() { return `http://127.0.0.1:${port}/connect#t=${(await call('session')).ticket}`; },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise(resolve => child.once('exit', resolve));
        await call('stop').catch(() => {});
        await exited;
      }
      // Windows keeps a folder locked until the Git and install processes started there have ended.
      await fs.rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

export async function until(check, what, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
