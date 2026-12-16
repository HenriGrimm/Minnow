/**
 * Chrome DevTools Protocol over `--remote-debugging-pipe`.
 *
 * The browser reads commands on fd 3 and writes replies and events on fd 4,
 * each message a JSON object ended by a NUL byte. Using the pipe instead of a
 * debugging port means no local port exists for other software to find, and
 * the browser exits when this process's end of the pipe closes.
 *
 * Pages are reached through flattened sessions: one connection carries every
 * tab, each command and event tagged with its `sessionId`.
 */

import { EventEmitter } from 'node:events';

import { CdpError } from '../browser-driver/cdp-client.js';

/**
 * @typedef {{ timeoutMs?: number, sessionId?: string }} SendOptions
 */

export class CdpPipeConnection extends EventEmitter {
  /**
   * @param {NodeJS.WritableStream} writable fd 3: what the browser reads
   * @param {NodeJS.ReadableStream} readable fd 4: what the browser writes
   * @param {{ commandTimeoutMs?: number }} [opts]
   */
  constructor(writable, readable, opts = {}) {
    super();
    this.setMaxListeners(0);
    this.writable = writable;
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 15_000;
    this.nextId = 0;
    this.closed = false;
    /** @type {string | null} */
    this.closeReason = null;
    /** @type {Map<number, { method: string, sessionId?: string, resolve: (value: any) => void, reject: (error: Error) => void, timer: NodeJS.Timeout }>} */
    this.pending = new Map();
    /** @type {Map<string, CdpSessionClient>} */
    this.sessions = new Map();
    /** @type {Buffer[]} */
    this.buffered = [];

    readable.on('data', (chunk) => this.#onData(chunk));
    readable.on('close', () => this.close('browser pipe closed'));
    readable.on('error', () => this.close('browser pipe failed'));
    writable.on('error', () => this.close('browser pipe failed'));
  }

  /** @param {Buffer} chunk */
  #onData(chunk) {
    let start = 0;
    for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, start)) {
      this.buffered.push(chunk.subarray(start, end));
      const raw = Buffer.concat(this.buffered).toString('utf8');
      this.buffered = [];
      start = end + 1;
      this.#dispatch(raw);
    }
    if (start < chunk.length) this.buffered.push(chunk.subarray(start));
  }

  /** @param {string} raw */
  #dispatch(raw) {
    /** @type {any} */
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(new CdpError(`${entry.method}: ${message.error.message ?? 'protocol error'}`, 'protocol'));
      } else {
        entry.resolve(message.result ?? {});
      }
      return;
    }
    if (typeof message.method !== 'string') return;
    const params = message.params ?? {};
    if (message.sessionId) {
      this.sessions.get(message.sessionId)?.dispatch(message.method, params);
    } else {
      this.emit(message.method, params);
    }
    if (message.method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string') {
      const session = this.sessions.get(params.sessionId);
      if (session) session.close('target detached');
    }
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {SendOptions} [opts]
   * @returns {Promise<any>}
   */
  send(method, params = {}, opts = {}) {
    if (this.closed) {
      return Promise.reject(new CdpError(`${method}: ${this.closeReason ?? 'connection closed'}`, 'closed'));
    }
    const id = ++this.nextId;
    const timeoutMs = opts.timeoutMs ?? this.commandTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(`${method} timed out after ${timeoutMs} ms`, 'timeout'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { method, sessionId: opts.sessionId, resolve, reject, timer });
      const message = { id, method, params };
      if (opts.sessionId) message.sessionId = opts.sessionId;
      try {
        this.writable.write(JSON.stringify(message) + '\0');
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new CdpError(`${method}: ${error instanceof Error ? error.message : String(error)}`, 'closed'));
      }
    });
  }

  /**
   * A page-scoped client with the same shape as a per-target WebSocket client.
   * @param {string} sessionId
   * @returns {CdpSessionClient}
   */
  session(sessionId) {
    let client = this.sessions.get(sessionId);
    if (!client) {
      client = new CdpSessionClient(this, sessionId);
      this.sessions.set(sessionId, client);
    }
    return client;
  }

  /** @param {string} [reason] */
  close(reason = 'connection closed') {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new CdpError(`${entry.method}: ${reason}`, 'closed'));
      this.pending.delete(id);
    }
    for (const session of this.sessions.values()) session.close(reason);
    this.sessions.clear();
    this.emit('closed', reason);
  }
}

/** Commands and events for one attached target. */
export class CdpSessionClient extends EventEmitter {
  /** @param {CdpPipeConnection} connection @param {string} sessionId */
  constructor(connection, sessionId) {
    super();
    this.setMaxListeners(0);
    this.connection = connection;
    this.sessionId = sessionId;
    this.closed = false;
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {{ timeoutMs?: number }} [opts]
   */
  send(method, params = {}, opts = {}) {
    if (this.closed) return Promise.reject(new CdpError(`${method}: tab is closed`, 'closed'));
    return this.connection.send(method, params, { ...opts, sessionId: this.sessionId });
  }

  /** @param {string} method @param {Record<string, unknown>} params */
  dispatch(method, params) {
    this.emit(method, params);
  }

  /** @param {string} [reason] */
  close(reason = 'session closed') {
    if (this.closed) return;
    this.closed = true;
    this.connection.sessions.delete(this.sessionId);
    for (const [id, entry] of this.connection.pending) {
      if (entry.sessionId !== this.sessionId) continue;
      clearTimeout(entry.timer);
      entry.reject(new CdpError(`${entry.method}: ${reason}`, 'closed'));
      this.connection.pending.delete(id);
    }
    this.emit('closed', reason);
  }
}
