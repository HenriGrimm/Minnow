/**
 * The one Chromium process behind every agent browser.
 *
 * Each agent gets a browser context (its own cookie jar, storage and cache)
 * inside this shared process; a tab is a page target in that context. The
 * process speaks CDP over a pipe, so it exits when the server does, and a
 * detached watchdog kills it if the server dies without closing the pipe.
 *
 * Every new page, including popups, is auto-attached paused
 * (`waitForDebuggerOnStart`), so the pool can install its policy before the
 * page runs any script or loads anything.
 */

import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverBrowser } from '../browser-driver/discover.js';
import { buildLaunchArgs, normalizeLaunchOptions } from '../browser-driver/launch-options.js';
import { browserProfileRoot, createProfileDir, removeProfileDir } from '../browser-driver/profile.js';
import { isPidAlive, killBrowserProcess } from '../browser-driver/process.js';
import { CdpPipeConnection } from './cdp-pipe.js';

export const AGENT_POOL_PROFILE_PREFIX = 'agent-pool';
const OWNER_FILE = 'minnow-agent-pool.json';

export class AgentBrowserUnavailableError extends Error {
  /** @param {string} message @param {string} reason */
  constructor(message, reason) {
    super(message);
    this.name = 'AgentBrowserUnavailableError';
    this.reason = reason;
  }
}

/** Processes started by any engine in this server, killed synchronously on exit. */
const liveProcesses = new Set();
let exitHookInstalled = false;

function killTreeSync(pid) {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 4_000 });
    } else {
      try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); }
    }
  } catch {
  }
}

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const pid of liveProcesses) killTreeSync(pid);
    liveProcesses.clear();
  });
}

/** @param {number} browserPid */
function startWatchdog(browserPid) {
  if (!Number.isInteger(browserPid) || browserPid <= 0) return null;
  try {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('./watchdog.js', import.meta.url)), String(process.pid), String(browserPid)],
      {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      },
    );
    child.on('error', () => {});
    child.unref();
    child.channel?.unref?.();
    return child;
  } catch {
    return null;
  }
}

/**
 * Delete pool profiles left by a server that no longer runs. The browser a
 * dead server started already exited with its pipe (or was killed by its
 * watchdog), so only the directory is left; no process is killed here, since a
 * recycled pid could belong to anything.
 * @returns {Promise<string[]>} removed directories
 */
export async function sweepOrphanedPoolProfiles() {
  const root = browserProfileRoot();
  /** @type {string[]} */
  const removed = [];
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(`${AGENT_POOL_PROFILE_PREFIX}-`)) continue;
    const dir = path.join(root, entry.name);
    let owner = 0;
    try {
      owner = Number(JSON.parse(await fs.readFile(path.join(dir, OWNER_FILE), 'utf8')).serverPid);
    } catch {
    }
    if (owner === process.pid || (owner && isPidAlive(owner))) continue;
    if ((await removeProfileDir(dir)).removed) removed.push(dir);
  }
  return removed;
}

/**
 * @typedef {object} AttachedPage
 * @property {string} targetId
 * @property {string} sessionId
 * @property {string} browserContextId
 * @property {string} [openerId]
 * @property {string} url
 * @property {import('./cdp-pipe.js').CdpSessionClient} client
 */

export class ChromiumEngine extends EventEmitter {
  /**
   * @param {object} [opts]
   * @param {typeof discoverBrowser} [opts.discover]
   * @param {typeof spawn} [opts.spawn]
   * @param {boolean} [opts.headless]
   * @param {number} [opts.commandTimeoutMs]
   * @param {number} [opts.launchTimeoutMs]
   * @param {{ width: number, height: number }} [opts.viewport]
   * @param {Record<string, string | undefined>} [opts.env]
   */
  constructor(opts = {}) {
    super();
    this.setMaxListeners(0);
    this.discover = opts.discover ?? discoverBrowser;
    this.spawnImpl = opts.spawn ?? spawn;
    this.env = opts.env ?? process.env;
    this.options = normalizeLaunchOptions({
      headless: opts.headless ?? this.env.MINNOW_AGENT_BROWSER_HEADFUL !== '1',
      commandTimeoutMs: opts.commandTimeoutMs,
      launchTimeoutMs: opts.launchTimeoutMs,
      viewport: opts.viewport ?? { width: 1440, height: 900 },
    });
    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null;
    /** @type {CdpPipeConnection | null} */
    this.connection = null;
    this.profileDir = '';
    this.browserVersion = '';
    /** @type {Promise<void> | null} */
    this.starting = null;
    /** @type {Promise<void> | null} */
    this.stopping = null;
    /** @type {Map<string, AttachedPage>} */
    this.pages = new Map();
    /** @type {Map<string, (page: AttachedPage) => void>} */
    this.pageWaiters = new Map();
    // A page newPage asked for can attach before Target.createTarget answers.
    // While a create is in flight, a page with no opener waits here so it is
    // not mistaken for a popup; whatever no create claims is emitted after.
    this.pendingCreates = 0;
    /** @type {Map<string, AttachedPage>} */
    this.unclaimed = new Map();
  }

  get running() {
    return Boolean(this.connection && !this.connection.closed && this.child && this.child.exitCode === null);
  }

  get pid() {
    return this.child?.pid ?? 0;
  }

  /** Launch the process once; concurrent callers share the launch. */
  async start() {
    if (this.stopping) await this.stopping;
    if (this.running) return;
    if (!this.starting) {
      this.starting = this.#launch().finally(() => { this.starting = null; });
    }
    await this.starting;
  }

  async #launch() {
    const capability = await this.discover({ env: this.env });
    if (!capability.available) {
      throw new AgentBrowserUnavailableError(capability.detail, capability.reason);
    }
    await sweepOrphanedPoolProfiles().catch(() => []);
    const profileDir = await createProfileDir(AGENT_POOL_PROFILE_PREFIX);
    await fs.writeFile(path.join(profileDir, OWNER_FILE), JSON.stringify({ serverPid: process.pid }));
    const args = buildLaunchArgs({ profileDir, options: this.options })
      .filter((arg) => !arg.startsWith('--remote-debugging-port') && arg !== 'about:blank');
    args.unshift('--remote-debugging-pipe');
    // The pool creates every page in an isolated context. Chrome's default
    // New Tab page would otherwise keep several unrelated renderers alive.
    if (this.options.headless) args.push('--no-startup-window');

    installExitHook();
    const child = this.spawnImpl(capability.executablePath, args, {
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    });
    /** @type {string[]} */
    const stderrTail = [];
    child.stderr?.on('data', (chunk) => {
      stderrTail.push(String(chunk));
      if (stderrTail.length > 40) stderrTail.shift();
    });
    child.stdout?.resume();
    const spawnFailed = new Promise((_, reject) => {
      child.once('error', (error) => reject(error));
    });
    spawnFailed.catch(() => {});
    if (child.pid) liveProcesses.add(child.pid);

    const writable = /** @type {any} */ (child.stdio?.[3]);
    const readable = /** @type {any} */ (child.stdio?.[4]);
    if (!writable || !readable) {
      const error = await Promise.race([spawnFailed.catch((e) => e), new Promise((r) => setTimeout(r, 1_000))]);
      if (child.pid) liveProcesses.delete(child.pid);
      await removeProfileDir(profileDir);
      throw new AgentBrowserUnavailableError(`could not start ${capability.executablePath}: ${error instanceof Error ? error.message : 'no debugging pipe'}`, 'launch-failed');
    }
    const connection = new CdpPipeConnection(writable, readable, { commandTimeoutMs: this.options.commandTimeoutMs });
    const fail = async (message) => {
      connection.close('launch failed');
      await killBrowserProcess(child, { graceMs: 500 }).catch(() => {});
      if (child.pid) liveProcesses.delete(child.pid);
      await removeProfileDir(profileDir);
      const tail = stderrTail.join('').trim().slice(-1200);
      throw new AgentBrowserUnavailableError(tail ? `${message}\n--- browser stderr ---\n${tail}` : message, 'launch-failed');
    };

    let version;
    try {
      version = await Promise.race([
        connection.send('Browser.getVersion', {}, { timeoutMs: this.options.launchTimeoutMs }),
        spawnFailed,
      ]);
      await connection.send('Target.setDiscoverTargets', { discover: true });
      await connection.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    } catch (error) {
      return fail(`could not start ${capability.executablePath}: ${error instanceof Error ? error.message : String(error)}`);
    }

    this.child = child;
    this.connection = connection;
    this.profileDir = profileDir;
    this.browserVersion = String(version?.product ?? 'unknown');
    startWatchdog(child.pid ?? 0);

    connection.on('Target.attachedToTarget', (params) => this.#onAttached(params));
    connection.on('Browser.downloadWillBegin', (params) => this.emit('download', params));
    connection.on('Target.targetInfoChanged', (params) => {
      const info = params.targetInfo ?? {};
      const page = this.pages.get(String(info.targetId ?? ''));
      if (page) {
        page.url = String(info.url ?? page.url);
        this.emit('page-changed', page, info);
      }
    });
    connection.on('Target.targetDestroyed', (params) => {
      const targetId = String(params.targetId ?? '');
      const page = this.pages.get(targetId);
      if (!page) return;
      this.pages.delete(targetId);
      page.client.close('tab closed');
      this.emit('page-closed', page);
    });
    const ended = (reason) => {
      if (this.child !== child) return;
      if (child.pid) liveProcesses.delete(child.pid);
      connection.close(reason);
      const pages = [...this.pages.values()];
      this.pages.clear();
      this.unclaimed.clear();
      this.child = null;
      this.connection = null;
      // 'exit' first: listeners treat the pages as lost with the process,
      // not as tabs a page closed on its own.
      this.emit('exit', reason);
      for (const page of pages) this.emit('page-closed', page);
      void removeProfileDir(profileDir);
    };
    child.once('exit', (code, signal) => ended(`browser exited (code=${code ?? 'null'} signal=${signal ?? 'null'})`));
    connection.once('closed', (reason) => {
      if (this.child === child) void killBrowserProcess(child, { graceMs: 500 }).catch(() => {});
      ended(reason);
    });
  }

  /** @param {any} params */
  #onAttached(params) {
    const info = params.targetInfo ?? {};
    const sessionId = String(params.sessionId ?? '');
    const connection = this.connection;
    if (!connection || !sessionId) return;
    if (info.type !== 'page') {
      // Workers and other non-page targets run untouched.
      if (params.waitingForDebugger) {
        void connection.send('Runtime.runIfWaitingForDebugger', {}, { sessionId }).catch(() => {});
      }
      void connection.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      return;
    }
    /** @type {AttachedPage} */
    const page = {
      targetId: String(info.targetId),
      sessionId,
      browserContextId: String(info.browserContextId ?? ''),
      ...(info.openerId ? { openerId: String(info.openerId) } : {}),
      url: String(info.url ?? 'about:blank'),
      client: connection.session(sessionId),
    };
    this.pages.set(page.targetId, page);
    const waiter = this.pageWaiters.get(page.targetId);
    if (waiter) {
      this.pageWaiters.delete(page.targetId);
      waiter(page);
      return;
    }
    if (!page.openerId && this.pendingCreates > 0) {
      this.unclaimed.set(page.targetId, page);
      return;
    }
    // Not created through newPage: a popup or a page the browser opened itself.
    this.emit('page', page);
  }

  #flushUnclaimed() {
    if (this.pendingCreates > 0) return;
    const pages = [...this.unclaimed.values()];
    this.unclaimed.clear();
    for (const page of pages) if (this.pages.get(page.targetId) === page) this.emit('page', page);
  }

  /** @returns {Promise<string>} browserContextId */
  async createContext() {
    await this.start();
    const out = await this.#send('Target.createBrowserContext', { disposeOnDetach: true });
    return String(out.browserContextId);
  }

  /** @param {string} browserContextId */
  async disposeContext(browserContextId) {
    if (!this.running || !browserContextId) return;
    for (const page of [...this.pages.values()]) {
      if (page.browserContextId === browserContextId) this.pages.delete(page.targetId);
    }
    await this.#send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  }

  /**
   * Open a paused page in a context. The caller sets it up, then calls
   * `resume(page)`.
   * @param {string} browserContextId
   * @returns {Promise<AttachedPage>}
   */
  async newPage(browserContextId) {
    await this.start();
    let targetId = '';
    this.pendingCreates += 1;
    try {
      const out = await this.#send('Target.createTarget', { url: 'about:blank', browserContextId });
      targetId = String(out.targetId);
    } finally {
      this.pendingCreates -= 1;
      const early = this.unclaimed.get(targetId);
      if (early) this.unclaimed.delete(targetId);
      queueMicrotask(() => this.#flushUnclaimed());
    }
    const attached = this.pages.get(targetId);
    if (attached) return attached;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pageWaiters.delete(targetId);
        reject(new Error('the new tab never attached'));
      }, this.options.commandTimeoutMs);
      timer.unref?.();
      this.pageWaiters.set(targetId, (page) => {
        clearTimeout(timer);
        resolve(page);
      });
    });
  }

  /** @param {AttachedPage} page */
  async resume(page) {
    await page.client.send('Runtime.runIfWaitingForDebugger', {}).catch(() => {});
  }

  /** @param {string} targetId */
  async closeTarget(targetId) {
    if (!this.running) return;
    await this.#send('Target.closeTarget', { targetId }).catch(() => {});
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {{ timeoutMs?: number }} [opts]
   */
  #send(method, params = {}, opts = {}) {
    if (!this.connection) return Promise.reject(new Error('the agent browser is not running'));
    return this.connection.send(method, params, opts);
  }

  /** Raw browser-level command, for the pool (cookies, downloads). */
  sendBrowser(method, params = {}, opts = {}) {
    return this.#send(method, params, opts);
  }

  /** Close the process. Safe to call at any time and more than once. */
  async close() {
    if (this.starting) await this.starting.catch(() => {});
    if (!this.child) return;
    if (!this.stopping) {
      const child = this.child;
      this.stopping = (async () => {
        await this.connection?.send('Browser.close', {}, { timeoutMs: 2_000 }).catch(() => {});
        const exited = child.exitCode !== null || await new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), 3_000);
          timer.unref?.();
          child.once('exit', () => { clearTimeout(timer); resolve(true); });
        });
        if (!exited) await killBrowserProcess(child, { graceMs: 500 }).catch(() => {});
      })().finally(() => { this.stopping = null; });
    }
    await this.stopping;
  }
}
