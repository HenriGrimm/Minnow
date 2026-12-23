/**
 * Starts, feeds and supervises the voice engine child process.
 *
 * The engine starts on first use and stays warm while voice is in use. Two
 * idle minutes after the last session it exits, which frees all its memory.
 * A crash is reported to every open session (which may replay its open
 * utterance on a fresh engine), and the next use starts a new engine.
 */

import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { logChildProcessDiagnostic } from '../diagnostics/process-handlers.js';
import { getBundledVadPath, getVoiceEngineEntryPath, getVoiceEngineLogPath } from './paths.js';

const require = createRequire(import.meta.url);
const READY_TIMEOUT_MS = 20_000;
export const ENGINE_IDLE_MS = 2 * 60_000;
const LOG_MAX_BYTES = 1024 * 1024;

/** Threads for recognition and speech: enough to be quick, few enough to leave a spilling chat model its cores. */
export function engineThreadCount(cores = os.availableParallelism?.() ?? os.cpus().length) {
  return Math.min(4, Math.max(2, Math.floor(cores / 4)));
}

/** Folder of the platform's sherpa-onnx binaries, outside app.asar. */
function sherpaLibraryDir() {
  const platform = process.platform === 'win32' ? 'win' : process.platform;
  try {
    const pkg = require.resolve(`sherpa-onnx-${platform}-${process.arch}/package.json`);
    return path.dirname(pkg).replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  } catch {
    return '';
  }
}

/** @param {NodeJS.ProcessEnv} base */
function engineEnv(base) {
  const env = { ...base, ELECTRON_RUN_AS_NODE: '1' };
  const libDir = sherpaLibraryDir();
  if (libDir && process.platform === 'darwin') {
    env.DYLD_LIBRARY_PATH = [libDir, base.DYLD_LIBRARY_PATH].filter(Boolean).join(':');
  } else if (libDir && process.platform === 'linux') {
    env.LD_LIBRARY_PATH = [libDir, base.LD_LIBRARY_PATH].filter(Boolean).join(':');
  }
  return env;
}

function openLog() {
  const file = getVoiceEngineLogPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    return fs.createWriteStream(file, { flags: size > LOG_MAX_BYTES ? 'w' : 'a' });
  } catch {
    return null;
  }
}

/**
 * @typedef {{ ev: string, sid?: string, rid?: string, [key: string]: unknown }} EngineMessage
 */

export class EngineHost extends EventEmitter {
  /**
   * @param {{ entry?: string, vadPath?: string, idleMs?: number, threads?: number,
   *   spawn?: (entry: string, options: import('node:child_process').ForkOptions) => import('node:child_process').ChildProcess }} [options]
   */
  constructor(options = {}) {
    super();
    this.setMaxListeners(100);
    this.entry = options.entry ?? getVoiceEngineEntryPath();
    this.vadPath = options.vadPath ?? getBundledVadPath();
    this.idleMs = options.idleMs ?? ENGINE_IDLE_MS;
    this.threads = options.threads ?? engineThreadCount();
    this.spawnChild = options.spawn ?? ((entry, forkOptions) => fork(entry, [], forkOptions));
    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null;
    /** @type {Promise<void> | null} */
    this.starting = null;
    /** @type {Map<string, (message: EngineMessage) => void>} */
    this.routes = new Map();
    this.users = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.idleTimer = null;
    this.generation = 0;
    this.warmSeq = 0;
    /** @type {Map<string, { resolve: () => void, reject: (error: Error) => void }>} */
    this.warms = new Map();
  }

  get running() {
    return this.child !== null && this.child.exitCode === null;
  }

  /** Start the engine if it is not running; resolves once it answered `ready`. */
  start() {
    if (this.running && !this.starting) return Promise.resolve();
    if (this.starting) return this.starting;
    const generation = ++this.generation;
    this.starting = new Promise((resolve, reject) => {
      let child;
      try {
        child = this.spawnChild(this.entry, {
          execPath: process.execPath,
          execArgv: [],
          env: engineEnv(process.env),
          serialization: 'advanced',
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          windowsHide: true,
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      this.child = child;
      const log = openLog();
      child.stdout?.on('data', (chunk) => log?.write(chunk));
      child.stderr?.on('data', (chunk) => log?.write(chunk));
      const timer = setTimeout(() => {
        reject(new Error('The voice engine did not start in time.'));
        child.kill();
      }, READY_TIMEOUT_MS);
      child.on('message', (/** @type {EngineMessage} */ message) => {
        if (message?.ev === 'ready') {
          clearTimeout(timer);
          // A request cancelled during startup never attaches a session.
          if (this.child === child) this.armIdle();
          resolve();
          return;
        }
        this.route(message);
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        log?.end();
        if (this.child === child) this.child = null;
        reject(new Error(`The voice engine stopped (${signal ?? code}).`));
        for (const [, warm] of this.warms) warm.reject(new Error('The voice engine stopped.'));
        this.warms.clear();
        if (generation !== this.generation) return;
        const crashed = code !== 0;
        if (crashed) {
          void logChildProcessDiagnostic({
            kind: 'voice-engine-exit',
            message: `The voice engine stopped (${signal ?? `exit code ${code}`}).`,
            extra: { exitCode: code, signal, log: getVoiceEngineLogPath() },
          });
        }
        this.emit('exit', { code, signal, crashed });
      });
      child.send({ op: 'init', threads: this.threads, vadPath: this.vadPath });
    });
    const starting = this.starting;
    starting.then(
      () => { if (this.starting === starting) this.starting = null; this.emit('state'); },
      () => { if (this.starting === starting) this.starting = null; this.emit('state'); },
    );
    this.emit('state');
    return starting;
  }

  /** @param {EngineMessage} message */
  route(message) {
    if (!message || typeof message !== 'object') return;
    if (message.ev === 'warmed') {
      const warm = this.warms.get(String(message.id));
      this.warms.delete(String(message.id));
      if (message.error) warm?.reject(new Error(String(message.error)));
      else warm?.resolve();
      return;
    }
    const key = message.sid ? `listen:${message.sid}` : message.rid ? `speak:${message.rid}` : '';
    const handler = key ? this.routes.get(key) : undefined;
    if (handler) handler(message);
    else if (message.ev === 'fatal') this.emit('fatal', message);
  }

  /** @param {Record<string, unknown>} message */
  send(message) {
    if (!this.running) return false;
    try {
      this.child?.send(message);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Route engine messages for one session to `handler` and keep the engine warm
   * until the returned release function runs.
   * @param {string} key `listen:<sid>` or `speak:<rid>`
   * @param {(message: EngineMessage) => void} handler
   */
  attach(key, handler) {
    this.routes.set(key, handler);
    this.users += 1;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.routes.get(key) === handler) this.routes.delete(key);
      this.users = Math.max(0, this.users - 1);
      this.armIdle();
    };
  }

  armIdle() {
    if (this.users > 0 || !this.running) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.users === 0) this.stop();
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  /**
   * Load models ahead of use, so the first press does not wait for them.
   * @param {{ recognizer?: { id: string, files: Record<string, string> }, speech?: { files: Record<string, string> } }} models
   */
  async warm(models) {
    await this.start();
    const id = String(++this.warmSeq);
    const done = new Promise((resolve, reject) => this.warms.set(id, { resolve, reject }));
    this.send({ op: 'warm', id, ...models });
    this.armIdle();
    return done;
  }

  /** Stop the engine now. Open sessions get an `exit` they should treat as the end. */
  stop() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.child;
    if (!child) return Promise.resolve();
    this.generation += 1;
    this.child = null;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(undefined);
      }, 2_000);
      child.once('exit', () => {
        clearTimeout(timer);
        this.emit('exit', { code: 0, signal: null, crashed: false });
        resolve(undefined);
      });
      try {
        child.send({ op: 'unload' });
      } catch {
        child.kill();
      }
      this.emit('state');
    });
  }
}

/** The one engine the server uses. */
export const voiceEngine = new EngineHost();
