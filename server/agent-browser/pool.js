/**
 * One private browser per agent.
 *
 * An agent is a chat's own agent or one sub-agent run. Its browser is a
 * context in the shared Chromium process, created on its first browser tool
 * call. Its tabs are `t1`, `t2`, … and need no reservation. When the agent's
 * run ends, `release` saves cookies, storage and tab URLs (if enabled) and
 * disposes the context; the next run of the same chat restores it on first
 * use. Nothing else keeps a browser alive:
 *
 * - the run's `finally` calls `release`;
 * - an idle reaper releases any browser unused for `idleMs`;
 * - the shared process stops `lingerMs` after the last browser closes, exits
 *   with the server's pipe, and has a watchdog for a server crash.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import { BrowserPage } from '../browser-driver/session.js';
import { isNavigationAllowed } from '../cdp/allowlist.js';
import { ChromiumEngine } from './engine.js';
import {
  agentBrowserHome,
  deleteBrowserState,
  deleteChatBrowserStates,
  loadBrowserState,
  pruneBrowserStates,
  saveBrowserState,
} from './session-store.js';

export const DEFAULT_IDLE_MS = 5 * 60 * 1_000;
export const DEFAULT_LINGER_MS = 15_000;
export const DEFAULT_REAP_INTERVAL_MS = 60 * 1_000;
/** Not a working limit: a guard against a loop that opens tabs forever. */
export const MAX_TABS_PER_AGENT = 50;

/** Chrome's own net-error page (refused connection, blocked request): browser-owned, no remote content. */
const CHROME_ERROR_PAGE_URL = 'chrome-error://chromewebdata/';

export class AgentBrowserToolError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'AgentBrowserToolError';
  }
}

/**
 * Who is calling: the chat, the run that owns the browser right now, and which
 * of the chat's agents this is (`main`, or `sub:<run>` for a sub-agent).
 * @typedef {{ chatId: string, runId: string, agentId: string, browserAgent?: string }} AgentBrowserOwner
 */

/** @param {unknown} value */
export function normalizeAgentBrowserOwner(value) {
  if (!value || typeof value !== 'object') {
    throw new AgentBrowserToolError('the agent browser needs a chat or agent run to belong to');
  }
  const row = /** @type {Record<string, unknown>} */ (value);
  const text = (field) => {
    const out = String(row[field] ?? '').trim();
    if (!out) throw new AgentBrowserToolError(`agent browser owner is missing ${field}`);
    return out;
  };
  const browserAgent = String(row.browserAgent ?? '').trim() || 'main';
  return Object.freeze({ chatId: text('chatId'), runId: text('runId'), agentId: text('agentId'), browserAgent });
}

/** @param {{ chatId: string, browserAgent: string }} owner */
function keyOf(owner) {
  return `${owner.chatId}\0${owner.browserAgent}`;
}

/** @param {string} url @param {string[]} patterns */
function isAllowedPageUrl(url, patterns) {
  return url === 'about:blank' || url === CHROME_ERROR_PAGE_URL || isNavigationAllowed(url, patterns);
}

/** @param {string} url */
function originOf(url) {
  try {
    const origin = new URL(url).origin;
    return origin && origin !== 'null' ? origin : '';
  } catch {
    return '';
  }
}

/** A tab's page: the shared page operations over this pool's CDP session. */
class PoolPage extends BrowserPage {
  /**
   * @param {ChromiumEngine} engine
   * @param {import('./engine.js').AttachedPage} attached
   * @param {any} options
   * @param {string[]} allowedOriginPatterns
   */
  constructor(engine, attached, options, allowedOriginPatterns) {
    super();
    this.engine = engine;
    this.targetId = attached.targetId;
    this.client = attached.client;
    this.options = options;
    this.allowedOriginPatterns = allowedOriginPatterns;
    this.alive = true;
    /** @type {string | null} */
    this.endedReason = null;
    /** @type {string | null} */
    this.endedDetail = null;
    /** @type {string | null} */
    this.currentUrl = null;
    /** @type {any} */
    this.lastSnapshot = null;
    this.client.once('closed', () => { this.alive = false; this.endedReason ??= 'closed'; });
  }

  async isResponsive() {
    if (!this.alive) return false;
    try {
      await this.client.send('Runtime.evaluate', { expression: '1', returnByValue: true }, { timeoutMs: 3_000 });
      return true;
    } catch {
      return false;
    }
  }

  /** @param {string} [reason] @param {string} [detail] */
  async kill(reason = 'user', detail = '') {
    if (!this.alive) return;
    this.alive = false;
    this.endedReason = reason;
    this.endedDetail = detail || null;
    await this.engine.closeTarget(this.targetId);
  }

  async close() {
    await this.kill('user', 'closed');
  }
}

/**
 * @typedef {object} Tab
 * @property {string} id
 * @property {string | null} targetId
 * @property {PoolPage | null} page
 * @property {string} url
 * @property {string} title
 * @property {string} [openerTab]
 */

/**
 * @typedef {object} Entry
 * @property {string} key
 * @property {string} chatId
 * @property {string} agent
 * @property {string} ownerAgentId
 * @property {string | null} contextId
 * @property {Map<string, Tab>} tabs in opening order
 * @property {string | null} current
 * @property {number} nextTab
 * @property {Promise<unknown>} tail
 * @property {number} busy
 * @property {number} lastUsedAt
 * @property {string[]} notices
 * @property {Map<string, Array<[string, string]>>} seed localStorage to restore, by origin
 * @property {string} downloadsDir
 * @property {string[]} patterns
 * @property {boolean} closing
 */

export class AgentBrowserPool {
  /**
   * @param {object} [opts]
   * @param {ChromiumEngine} [opts.engine]
   * @param {() => Promise<{ enabled: boolean, allowedOriginPatterns: string[], rememberAgentSessions?: boolean }>} [opts.loadConfig]
   * @param {{ load: typeof loadBrowserState, save: typeof saveBrowserState, remove: typeof deleteBrowserState, removeChat: typeof deleteChatBrowserStates, prune: typeof pruneBrowserStates }} [opts.store]
   * @param {number} [opts.idleMs]
   * @param {number} [opts.lingerMs]
   * @param {number} [opts.reapIntervalMs]
   * @param {number} [opts.maxTabs]
   * @param {() => number} [opts.now]
   */
  constructor(opts = {}) {
    this.engine = opts.engine ?? new ChromiumEngine();
    this.loadConfig = opts.loadConfig ?? (async () => ({ enabled: true, allowedOriginPatterns: ['http://*', 'https://*'], rememberAgentSessions: true }));
    this.store = opts.store ?? {
      load: loadBrowserState,
      save: saveBrowserState,
      remove: deleteBrowserState,
      removeChat: deleteChatBrowserStates,
      prune: pruneBrowserStates,
    };
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.lingerMs = opts.lingerMs ?? DEFAULT_LINGER_MS;
    this.reapIntervalMs = opts.reapIntervalMs ?? DEFAULT_REAP_INTERVAL_MS;
    this.maxTabs = opts.maxTabs ?? MAX_TABS_PER_AGENT;
    this.now = opts.now ?? Date.now;
    /** @type {Map<string, Entry>} */
    this.entries = new Map();
    /** @type {Map<string, Promise<Entry>>} */
    this.opening = new Map();
    /** @type {Map<string, Promise<void>>} */
    this.releasing = new Map();
    /** @type {NodeJS.Timeout | null} */
    this.lingerTimer = null;
    /** @type {NodeJS.Timeout | null} */
    this.reapTimer = null;
    this.closed = false;
    this.pruned = false;

    this.engine.on('page', (attached) => void this.#onPopup(attached));
    this.engine.on('page-closed', (attached) => this.#onPageClosed(attached));
    this.engine.on('download', (params) => {
      const found = this.#findTab(String(params.frameId ?? ''));
      if (!found) return;
      found.entry.notices.push(`Tab ${found.tab.id} started a download: ${params.suggestedFilename ?? params.url} → ${found.entry.downloadsDir}. Downloads are deleted when your run ends; copy anything you need.`);
    });
    this.engine.on('page-changed', (attached, info) => {
      const found = this.#findTab(attached.targetId);
      if (!found) return;
      found.tab.url = String(info.url ?? found.tab.url);
      if (typeof info.title === 'string') found.tab.title = info.title;
    });
    this.engine.on('exit', () => {
      // The process is gone, and every context with it. Keep tab URLs so the
      // next call reopens them; cookies from this run are lost.
      for (const entry of this.entries.values()) {
        if (!entry.contextId) continue;
        entry.contextId = null;
        for (const tab of entry.tabs.values()) {
          tab.page = null;
          tab.targetId = null;
        }
        entry.notices.push('The browser process restarted. Your tabs are still listed and reload when you use them; sign-ins from before the restart are gone.');
      }
    });
  }

  /** Browsers currently open, for diagnostics and tests. */
  list() {
    return [...this.entries.values()].map((entry) => ({
      chatId: entry.chatId,
      agent: entry.agent,
      tabs: [...entry.tabs.values()].map((tab) => ({ id: tab.id, url: tab.url, title: tab.title, loaded: Boolean(tab.page?.alive) })),
      current: entry.current,
      lastUsedAt: entry.lastUsedAt,
    }));
  }

  /**
   * Run `fn` with this agent's browser, one command at a time per agent. The
   * browser is created (or restored from the cache) on first use.
   * @template T
   * @param {unknown} rawOwner
   * @param {(browser: AgentBrowserHandle) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async withAgent(rawOwner, fn) {
    if (this.closed) throw new AgentBrowserToolError('the agent browser is shutting down');
    const owner = normalizeAgentBrowserOwner(rawOwner);
    const key = keyOf(owner);
    await this.releasing.get(key);
    let entry = this.entries.get(key);
    if (!entry) {
      let opening = this.opening.get(key);
      if (!opening) {
        opening = this.#open(owner).finally(() => {
          this.opening.delete(key);
          // A failed context creation can leave a running process with no
          // entry for the idle reaper to release.
          if (!this.entries.size && !this.opening.size && this.engine.running) this.#scheduleLinger();
        });
        this.opening.set(key, opening);
      }
      entry = await opening;
    }
    // A new run of the same chat (or a retry of the same sub-agent) takes the
    // browser over; the old run's late release no longer applies.
    entry.ownerAgentId = owner.agentId;
    this.#cancelLinger();
    this.#startReaper();
    entry.busy += 1;
    const run = entry.tail.catch(() => {}).then(async () => {
      if (entry.closing) throw new AgentBrowserToolError('this browser was closed; call the tool again to reopen it');
      entry.lastUsedAt = this.now();
      const config = await this.loadConfig();
      if (!config.enabled) throw new AgentBrowserToolError('browser automation is disabled in settings');
      entry.patterns = config.allowedOriginPatterns;
      if (!entry.contextId) await this.#createContext(entry);
      return fn(new AgentBrowserHandle(this, entry));
    });
    // Serialize commands without retaining the last result (e.g. a screenshot).
    entry.tail = run.then(() => {}, () => {});
    try {
      return await run;
    } finally {
      entry.busy -= 1;
      entry.lastUsedAt = this.now();
    }
  }

  /** @param {ReturnType<typeof normalizeAgentBrowserOwner>} owner @returns {Promise<Entry>} */
  async #open(owner) {
    const config = await this.loadConfig();
    if (!config.enabled) throw new AgentBrowserToolError('browser automation is disabled in settings');
    if (!this.pruned) {
      this.pruned = true;
      void this.store.prune().catch(() => 0);
    }
    /** @type {Entry} */
    const entry = {
      key: keyOf(owner),
      chatId: owner.chatId,
      agent: owner.browserAgent,
      ownerAgentId: owner.agentId,
      contextId: null,
      tabs: new Map(),
      current: null,
      nextTab: 1,
      tail: Promise.resolve(),
      busy: 0,
      lastUsedAt: this.now(),
      notices: [],
      seed: new Map(),
      downloadsDir: path.join(agentBrowserHome(), 'downloads', `${process.pid}-${Buffer.from(keyOf(owner)).toString('base64url').slice(0, 80)}`),
      patterns: config.allowedOriginPatterns,
      closing: false,
    };
    const saved = config.rememberAgentSessions === false ? null : await this.store.load(owner.chatId, owner.browserAgent);
    await this.#createContext(entry, saved);
    if (saved) {
      for (const row of saved.tabs) entry.tabs.set(row.id, { id: row.id, targetId: null, page: null, url: row.url, title: row.title ?? '' });
      entry.current = saved.current && entry.tabs.has(saved.current) ? saved.current : [...entry.tabs.keys()].at(-1) ?? null;
      entry.nextTab = Math.max(saved.nextTab, ...[...entry.tabs.keys()].map((id) => Number(id.slice(1)) + 1));
      if (entry.tabs.size) {
        const list = [...entry.tabs.values()].map((tab) => `${tab.id} ${tab.url}${tab.id === entry.current ? ' (current)' : ''}`).join(', ');
        entry.notices.push(`Restored your browser from earlier in this chat (cookies and ${entry.tabs.size} tab${entry.tabs.size === 1 ? '' : 's'}: ${list}). Pages reload when you use them.`);
      } else if (saved.cookies.length) {
        entry.notices.push('Restored your browser cookies from earlier in this chat.');
      }
    }
    this.entries.set(entry.key, entry);
    return entry;
  }

  /** @param {Entry} entry @param {import('./session-store.js').SavedBrowserState | null} [saved] */
  async #createContext(entry, saved = null) {
    const contextId = await this.engine.createContext();
    entry.contextId = contextId;
    await fs.mkdir(entry.downloadsDir, { recursive: true }).catch(() => {});
    await this.engine.sendBrowser('Browser.setDownloadBehavior', {
      behavior: 'allow', browserContextId: contextId, downloadPath: entry.downloadsDir, eventsEnabled: true,
    }).catch(() => {});
    if (!saved) return;
    for (const [origin, rows] of Object.entries(saved.localStorage)) {
      if (originOf(origin) && Array.isArray(rows) && rows.length) entry.seed.set(origin, rows);
    }
    const cookies = saved.cookies.map(toCookieParam).filter(Boolean);
    if (!cookies.length) return;
    const set = (list) => this.engine.sendBrowser('Storage.setCookies', { cookies: list, browserContextId: contextId });
    try {
      await set(cookies);
    } catch {
      // One malformed cookie must not lose the rest.
      for (const cookie of cookies) await set([cookie]).catch(() => {});
    }
  }

  /**
   * Set up a paused page for an entry (policy, dialogs, storage seed), then
   * let it run.
   * @param {Entry} entry @param {Tab} tab @param {import('./engine.js').AttachedPage} attached
   */
  async #adopt(entry, tab, attached) {
    const page = new PoolPage(this.engine, attached, this.engine.options, entry.patterns);
    tab.page = page;
    tab.targetId = attached.targetId;
    const client = attached.client;
    const policyTasks = new Set();
    page.policyTasks = policyTasks;
    client.on('Fetch.requestPaused', (params) => {
      const requestId = String(params.requestId ?? '');
      const url = String(params.request?.url ?? '');
      const allowed = params.resourceType !== 'Document' || isAllowedPageUrl(url, page.allowedOriginPatterns);
      if (!allowed) page.policyViolation = url;
      const task = client.send(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest',
        allowed ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
      policyTasks.add(task);
      void task.finally(() => policyTasks.delete(task));
    });
    client.on('Page.javascriptDialogOpening', (params) => {
      entry.notices.push(`Tab ${tab.id} showed a ${params.type ?? 'dialog'} ${JSON.stringify(String(params.message ?? '').slice(0, 200))}; it was accepted.`);
      void client.send('Page.handleJavaScriptDialog', { accept: true, promptText: String(params.defaultPrompt ?? '') }).catch(() => {});
    });
    client.on('Page.frameNavigated', (params) => {
      const frame = params.frame ?? {};
      if (frame.parentId) return;
      page.lastSnapshot = null;
      tab.url = String(frame.url ?? tab.url);
      const origin = originOf(tab.url);
      if (origin && entry.seed.delete(origin)) void this.#refreshSeed(entry);
    });
    const timeoutMs = this.engine.options.commandTimeoutMs;
    try {
      await client.send('Page.enable', {}, { timeoutMs });
      await client.send('Runtime.enable', {}, { timeoutMs });
      await client.send('Emulation.setDeviceMetricsOverride', {
        width: this.engine.options.viewport.width, height: this.engine.options.viewport.height,
        deviceScaleFactor: 1, mobile: false,
      }, { timeoutMs });
      await client.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] }, { timeoutMs });
      await this.#installSeed(entry, page);
    } finally {
      await this.engine.resume(attached);
    }
  }

  /** @param {Entry} entry @param {PoolPage} page */
  async #installSeed(entry, page) {
    if (page.seedScriptId) {
      await page.client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: page.seedScriptId }).catch(() => {});
      page.seedScriptId = null;
    }
    if (!entry.seed.size) return;
    // Put saved localStorage back before the page's own scripts run, only for
    // keys the page has not set itself, until the origin first loads here.
    const seed = Object.fromEntries(entry.seed);
    const source = `(() => { try { const rows = ${JSON.stringify(seed)}[location.origin]; if (!rows) return; for (const [k, v] of rows) if (localStorage.getItem(k) === null) localStorage.setItem(k, v); } catch {} })();`;
    const out = await page.client.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => null);
    page.seedScriptId = out?.identifier ?? null;
  }

  /** @param {Entry} entry */
  async #refreshSeed(entry) {
    for (const tab of entry.tabs.values()) {
      if (tab.page?.alive) await this.#installSeed(entry, tab.page).catch(() => {});
    }
  }

  /** @param {import('./engine.js').AttachedPage} attached */
  async #onPopup(attached) {
    const entry = [...this.entries.values()].find((row) => row.contextId && row.contextId === attached.browserContextId);
    if (!entry || entry.closing) {
      await this.engine.resume(attached);
      return;
    }
    if (entry.tabs.size >= this.maxTabs) {
      entry.notices.push(`A page tried to open a new tab, but you have ${entry.tabs.size} tabs open. It was closed; close tabs you no longer need.`);
      await this.engine.resume(attached);
      await this.engine.closeTarget(attached.targetId);
      return;
    }
    const opener = attached.openerId ? this.#findTab(attached.openerId)?.tab : undefined;
    const tab = { id: `t${entry.nextTab++}`, targetId: attached.targetId, page: null, url: attached.url, title: '', ...(opener ? { openerTab: opener.id } : {}) };
    entry.tabs.set(tab.id, tab);
    entry.notices.push(`Tab ${tab.id} opened${opener ? ` from ${opener.id}` : ''} (a popup or new window). Pass tab: "${tab.id}" to use it; it closes on its own if the page closes it.`);
    await this.#adopt(entry, tab, attached).catch(() => {});
  }

  /** @param {import('./engine.js').AttachedPage} attached */
  #onPageClosed(attached) {
    const found = this.#findTab(attached.targetId);
    if (!found) return;
    const { entry, tab } = found;
    if (entry.closing || !entry.tabs.has(tab.id)) return;
    if (tab.page) tab.page.alive = false;
    if (entry.contextId === null) return;
    entry.tabs.delete(tab.id);
    if (entry.current === tab.id) entry.current = [...entry.tabs.keys()].at(-1) ?? null;
    if (!tab.closingByAgent) entry.notices.push(`Tab ${tab.id} closed${tab.openerTab ? ` (it was opened by ${tab.openerTab})` : ''}.`);
  }

  /** @param {string} targetId */
  #findTab(targetId) {
    for (const entry of this.entries.values()) {
      for (const tab of entry.tabs.values()) {
        if (tab.targetId === targetId) return { entry, tab };
      }
    }
    return null;
  }

  /**
   * A tab with a live page; a dormant (restored) tab is loaded first.
   * @param {Entry} entry @param {Tab} tab
   */
  async loadTab(entry, tab, opts = {}) {
    if (tab.page?.alive) {
      tab.page.allowedOriginPatterns = entry.patterns;
      return tab.page;
    }
    // The new page starts on about:blank and reports it: keep the saved URL.
    const saved = tab.url;
    const savedTitle = tab.title;
    if (!entry.contextId) await this.#createContext(entry);
    const attached = await this.engine.newPage(/** @type {string} */ (entry.contextId));
    await this.#adopt(entry, tab, attached);
    const page = /** @type {PoolPage} */ (tab.page);
    if (opts.reload !== false && saved && saved !== 'about:blank' && isAllowedPageUrl(saved, entry.patterns)) {
      const out = await page.navigate(saved).catch(() => null);
      tab.url = String(await page.evaluate('location.href').catch(() => '') || saved);
      tab.title = out?.title || savedTitle;
    }
    return page;
  }

  /** @param {Entry} entry @returns {Promise<Tab>} */
  async openTab(entry) {
    if (entry.tabs.size >= this.maxTabs) {
      throw new AgentBrowserToolError(`you have ${entry.tabs.size} tabs open; close tabs you no longer need with browser_tabs (action "close") first`);
    }
    if (!entry.contextId) await this.#createContext(entry);
    const attached = await this.engine.newPage(/** @type {string} */ (entry.contextId));
    /** @type {Tab} */
    const tab = { id: `t${entry.nextTab++}`, targetId: attached.targetId, page: null, url: 'about:blank', title: '' };
    entry.tabs.set(tab.id, tab);
    await this.#adopt(entry, tab, attached);
    entry.current = tab.id;
    return tab;
  }

  /** @param {Entry} entry @param {Tab} tab */
  async closeTab(entry, tab) {
    tab.closingByAgent = true;
    entry.tabs.delete(tab.id);
    if (entry.current === tab.id) entry.current = [...entry.tabs.keys()].at(-1) ?? null;
    if (tab.page?.alive) await tab.page.kill('user', 'closed by the agent');
  }

  /**
   * Save and close one agent's browser. Only the run that currently owns it
   * can release it (pass `force` to close it regardless). Never throws.
   * @param {unknown} rawOwner
   * @param {{ force?: boolean, forget?: boolean }} [opts] `forget` deletes the saved state instead of saving
   */
  async release(rawOwner, opts = {}) {
    let owner;
    try {
      owner = normalizeAgentBrowserOwner(rawOwner);
    } catch {
      return false;
    }
    const key = keyOf(owner);
    await this.opening.get(key)?.catch(() => null);
    const entry = this.entries.get(key);
    if (!entry || (!opts.force && entry.ownerAgentId !== owner.agentId)) return false;
    return this.#close(entry, opts);
  }

  /**
   * @param {Entry} entry
   * @param {{ forget?: boolean }} [opts]
   */
  async #close(entry, opts = {}) {
    const existing = this.releasing.get(entry.key);
    if (existing) {
      await existing;
      return true;
    }
    const closing = (async () => {
      entry.closing = true;
      await entry.tail.catch(() => {});
      try {
        if (opts.forget) await this.store.remove(entry.chatId, entry.agent).catch(() => {});
        else await this.#save(entry).catch(() => {});
      } finally {
        if (entry.contextId) await this.engine.disposeContext(entry.contextId).catch(() => {});
        entry.contextId = null;
        if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
        await fs.rm(entry.downloadsDir, { recursive: true, force: true }).catch(() => {});
        if (!this.entries.size) this.#scheduleLinger();
      }
    })();
    this.releasing.set(entry.key, closing);
    try {
      await closing;
    } finally {
      this.releasing.delete(entry.key);
    }
    return true;
  }

  /** @param {Entry} entry */
  async #save(entry) {
    const config = await this.loadConfig().catch(() => ({ rememberAgentSessions: true }));
    if (config.rememberAgentSessions === false) {
      await this.store.remove(entry.chatId, entry.agent).catch(() => {});
      return;
    }
    let cookies = [];
    if (entry.contextId && this.engine.running) {
      const out = await this.engine.sendBrowser('Storage.getCookies', { browserContextId: entry.contextId }, { timeoutMs: 5_000 }).catch(() => null);
      cookies = Array.isArray(out?.cookies) ? out.cookies : [];
    }
    /** @type {Record<string, Array<[string, string]>>} */
    const localStorage = Object.fromEntries(entry.seed);
    for (const tab of entry.tabs.values()) {
      if (!tab.page?.alive) continue;
      const out = await tab.page.evaluate(
        '(() => { try { return [location.origin, Object.entries(localStorage)]; } catch { return null; } })()',
        { timeoutMs: 3_000 },
      ).catch(() => null);
      if (Array.isArray(out) && originOf(String(out[0])) && Array.isArray(out[1])) {
        localStorage[String(out[0])] = out[1].slice(0, 500).map(([k, v]) => [String(k), String(v).slice(0, 100_000)]);
      }
    }
    const tabs = [...entry.tabs.values()].map((tab) => ({ id: tab.id, url: tab.url, title: tab.title }));
    if (!cookies.length && !tabs.length && !Object.keys(localStorage).length) {
      await this.store.remove(entry.chatId, entry.agent).catch(() => {});
      return;
    }
    await this.store.save(entry.chatId, entry.agent, { cookies, localStorage, tabs, current: entry.current, nextTab: entry.nextTab });
  }

  /** Close every browser of a chat and forget what they saved (the chat was deleted). */
  async forgetChat(chatId) {
    const id = String(chatId ?? '');
    if (!id) return;
    await Promise.allSettled([...this.entries.values()].filter((entry) => entry.chatId === id).map((entry) => this.#close(entry, { forget: true })));
    await this.store.removeChat(id).catch(() => {});
  }

  /** Release browsers nobody has used for `idleMs`. */
  async reap() {
    const cutoff = this.now() - this.idleMs;
    const idle = [...this.entries.values()].filter((entry) => !entry.busy && !entry.closing && entry.lastUsedAt <= cutoff);
    await Promise.allSettled(idle.map((entry) => this.#close(entry)));
    return idle.length;
  }

  #startReaper() {
    if (this.reapTimer || this.closed) return;
    this.reapTimer = setInterval(() => {
      void this.reap();
      if (!this.entries.size && this.reapTimer) {
        clearInterval(this.reapTimer);
        this.reapTimer = null;
      }
    }, this.reapIntervalMs);
    this.reapTimer.unref?.();
  }

  #scheduleLinger() {
    this.#cancelLinger();
    if (this.closed) return;
    this.lingerTimer = setTimeout(() => {
      this.lingerTimer = null;
      if (!this.entries.size && !this.opening.size) void this.engine.close();
    }, this.lingerMs);
    this.lingerTimer.unref?.();
  }

  #cancelLinger() {
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
  }

  /** Save and close every browser, then stop the process (server shutdown). */
  async closeAll() {
    this.closed = true;
    this.#cancelLinger();
    if (this.reapTimer) clearInterval(this.reapTimer);
    this.reapTimer = null;
    await Promise.allSettled([...this.opening.values()]);
    await Promise.allSettled([...this.entries.values()].map((entry) => this.#close(entry)));
    this.#cancelLinger();
    await this.engine.close();
  }
}

/** @param {any} cookie */
function toCookieParam(cookie) {
  if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string' || typeof cookie.domain !== 'string') return null;
  /** @type {Record<string, unknown>} */
  const out = {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: typeof cookie.path === 'string' ? cookie.path : '/',
    secure: cookie.secure === true,
    httpOnly: cookie.httpOnly === true,
  };
  if (typeof cookie.sameSite === 'string') out.sameSite = cookie.sameSite;
  if (cookie.session !== true && Number.isFinite(cookie.expires) && cookie.expires > 0) out.expires = cookie.expires;
  if (typeof cookie.priority === 'string') out.priority = cookie.priority;
  if (typeof cookie.sourceScheme === 'string') out.sourceScheme = cookie.sourceScheme;
  if (Number.isInteger(cookie.sourcePort)) out.sourcePort = cookie.sourcePort;
  if (cookie.partitionKey !== undefined) out.partitionKey = cookie.partitionKey;
  return out;
}

/** What a tool call sees: this agent's tabs. Valid only inside `withAgent`. */
export class AgentBrowserHandle {
  /** @param {AgentBrowserPool} pool @param {Entry} entry */
  constructor(pool, entry) {
    this.pool = pool;
    this.entry = entry;
  }

  get patterns() {
    return this.entry.patterns;
  }

  /** @param {string} [id] @returns {Tab | null} */
  findTab(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted) return this.entry.current ? this.entry.tabs.get(this.entry.current) ?? null : null;
    return this.entry.tabs.get(wanted) ?? null;
  }

  /**
   * The tab a call names (or the current one) with its page loaded. With no
   * tab at all, opens one when `create` is set.
   * @param {string | undefined} id @param {{ create?: boolean, reload?: boolean }} [opts]
   */
  async page(id, opts = {}) {
    let tab = this.findTab(id);
    if (!tab) {
      if (id && String(id).trim()) {
        const known = [...this.entry.tabs.keys()].join(', ') || 'none';
        throw new AgentBrowserToolError(`there is no tab ${JSON.stringify(String(id).trim())} (your tabs: ${known})`);
      }
      if (!opts.create) throw new AgentBrowserToolError('no tab is open yet; call browser_navigate with a url first');
      tab = await this.pool.openTab(this.entry);
    }
    const page = await this.pool.loadTab(this.entry, tab, { reload: opts.reload });
    return { tab, page };
  }

  async newTab() {
    return this.pool.openTab(this.entry);
  }

  /** @param {string} id */
  select(id) {
    const tab = this.findTab(id);
    if (!tab || !String(id ?? '').trim()) throw new AgentBrowserToolError(`there is no tab ${JSON.stringify(String(id ?? ''))}`);
    this.entry.current = tab.id;
    return tab;
  }

  /** @param {string} [id] */
  async close(id) {
    const tab = this.findTab(id);
    if (!tab) throw new AgentBrowserToolError(id ? `there is no tab ${JSON.stringify(String(id))}` : 'no tab is open');
    await this.pool.closeTab(this.entry, tab);
    return tab;
  }

  tabs() {
    return [...this.entry.tabs.values()];
  }

  get current() {
    return this.entry.current;
  }

  /** Messages for the model about things that happened since the last call. */
  takeNotices() {
    return this.entry.notices.splice(0);
  }

  /** `[tab t2 of 3 · http://… · "Title"]`, or a hint when nothing is open. */
  statusLine() {
    const tab = this.findTab();
    if (!tab) return '[no tabs open]';
    const ids = [...this.entry.tabs.keys()];
    const title = tab.title ? ` · ${JSON.stringify(tab.title.slice(0, 80))}` : '';
    return `[tab ${tab.id} of ${ids.length} · ${tab.url || 'about:blank'}${title}]`;
  }
}
