// Exercise the repository's Electron renderer in a disposable, hidden window.
// The parent supplies a fresh user-data directory before Electron starts.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function runElectronBenchmark() {
  const { default: binary } = await import('electron');
  const profile = await mkdtemp(join(tmpdir(), 'minnow-chat-electron-'));
  try {
    const env = { ...process.env, MINNOW_HOME: join(profile, 'home') };
    delete env.ELECTRON_RUN_AS_NODE;
    return await new Promise((resolve, reject) => {
      const child = spawn(binary, ['--user-data-dir=' + profile, ...process.argv.slice(1)], {
        env,
        stdio: 'inherit',
      });
      child.once('error', reject);
      child.once('exit', (code) => resolve(code ?? 1));
    });
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 4 });
  }
}

export async function launchBenchmarkWindow() {
  const { app, BrowserWindow } = await import('electron');
  app.dock?.hide();
  await app.whenReady();
  // Let the driver close Vite and remove its scratch build before exiting.
  app.on('window-all-closed', () => {});
  const window = new BrowserWindow({
    width: 1440,
    height: 1000,
    useContentSize: true,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false },
  });
  const contents = window.webContents;
  const messages = [];
  contents.on('console-message', (details) => {
    messages.push(details.message);
    if (messages.length > 10) messages.shift();
  });
  return {
    async navigate(url) {
      await contents.loadURL(url);
      if (!contents.debugger.isAttached()) contents.debugger.attach();
    },
    async evaluate(expression, { timeoutMs = 30000 } = {}) {
      let timer;
      try {
        return await Promise.race([
          contents.executeJavaScript(expression),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('Electron benchmark timed out')), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    client: { send: (method, params) => contents.debugger.sendCommand(method, params) },
    consoleMessages: () => messages,
    close() {
      window.destroy();
    },
  };
}
