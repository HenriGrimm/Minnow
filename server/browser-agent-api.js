/**
 * The agent browser tools: each agent's own private, headless browser.
 *
 * Every chat agent and sub-agent gets its own browser the first time it calls
 * a `browser_*` tool. Tabs are `t1`, `t2`, … and every call defaults to the
 * current tab. The browser closes when the agent's run ends
 * (`releaseAgentBrowser`), saving its cookies, storage and tab URLs so the
 * next run of the chat continues where it stopped. See
 * documentation/plans/agent-browser-v2.md.
 */

import fs from 'node:fs/promises';

import { getRequestIngress } from './network/ingress.js';
import {
  consumeEphemeralNavigation,
  isNavigationAllowed,
  originFromUrl,
  suggestAllowlistPattern,
} from './cdp/allowlist.js';
import { loadBrowserConfig } from './cdp/browser-config.js';
import { AgentBrowserUnavailableError } from './agent-browser/engine.js';
import { clickElement, fillElement, pressKeys } from './agent-browser/page-actions.js';
import { AgentBrowserPool, AgentBrowserToolError, normalizeAgentBrowserOwner } from './agent-browser/pool.js';
import { AGENT_BROWSER_TOOL_IDS } from './tools/agent-browser-tool-defs.js';

export const AGENT_BROWSER_TOOL_NAMES = AGENT_BROWSER_TOOL_IDS;
const AGENT_BROWSER_TOOL_SET = new Set(AGENT_BROWSER_TOOL_NAMES);

export const AGENT_BROWSER_UNAVAILABLE_HINT =
  'Your private browser could not start. Do NOT use the user_browser_* tools instead: that is the ' +
  "user's own browser. Stop browsing and tell the user Minnow needs Google Chrome, Microsoft Edge, " +
  'Brave, or Chromium installed (or MINNOW_BROWSER_PATH set to one).';

/** @type {AgentBrowserPool | null} */
let pool = null;

function getPool() {
  if (!pool) pool = new AgentBrowserPool({ loadConfig: loadBrowserConfig });
  return pool;
}

export function getAgentBrowserPool() {
  return getPool();
}

/** Test seam: swap the pool. Pass null to drop it. */
export function setAgentBrowserPoolForTests(next) {
  pool = next;
}

export function isAgentBrowserTool(name) {
  return AGENT_BROWSER_TOOL_SET.has(name);
}

/**
 * Close the agent's browser at the end of its run, saving what the next run
 * needs. Only the run that owns the browser closes it. Never throws.
 * @param {unknown} owner
 */
export async function releaseAgentBrowser(owner) {
  if (!pool) return false;
  try {
    return await pool.release(owner);
  } catch {
    return false;
  }
}

/** Close a deleted chat's browsers and forget their saved state. Never throws. */
export async function forgetChatAgentBrowsers(chatId) {
  try {
    if (pool) await pool.forgetChat(chatId);
    else {
      const { deleteChatBrowserStates } = await import('./agent-browser/session-store.js');
      await deleteChatBrowserStates(String(chatId ?? ''));
    }
  } catch {
  }
}

export async function shutdownAgentBrowserService() {
  const current = pool;
  pool = null;
  if (current) await current.closeAll();
}

async function navigationConfig(url) {
  const config = await loadBrowserConfig();
  if (!config.enabled) throw new AgentBrowserToolError('browser automation is disabled in settings');
  if (!config.allowNavigate) throw new AgentBrowserToolError('browser navigation is disabled in settings');
  if (!isNavigationAllowed(url, config.allowedOriginPatterns)) {
    let origin = url;
    try { origin = originFromUrl(url); } catch {}
    throw new AgentBrowserToolError(
      `navigation blocked by allowlist: ${origin} (suggested pattern: ${suggestAllowlistPattern(url)})`,
    );
  }
  return config;
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function required(value, field) {
  const out = text(value);
  if (!out) throw new AgentBrowserToolError(`${field} is required`);
  return out;
}

function tabArg(args) {
  return text(args?.tab ?? args?.tab_id ?? args?.tabId) || undefined;
}

function timeoutFrom(args) {
  const value = Number(args?.timeout_ms ?? args?.timeoutMs);
  return Number.isFinite(value) && value > 0 ? Math.min(120_000, Math.floor(value)) : undefined;
}

function formatValue(value) {
  if (value === undefined) return '(undefined)';
  if (typeof value === 'object' && value !== null) {
    try { return JSON.stringify(value, null, 2); } catch {}
  }
  return String(value);
}

/** uid and/or selector for click and fill; NaN uid means "not given". */
function targetFrom(args) {
  const uid = args?.uid == null || args.uid === '' ? NaN : Number(args.uid);
  const selector = text(args?.selector) || undefined;
  return { uid, selector };
}

/** `[uid] role "name"` or `role "name" (matched "selector")`. */
function targetLabel(out) {
  const name = out.name ? ` "${out.name}"` : '';
  return Number.isInteger(out.uid) ? `[${out.uid}] ${out.role}${name}` : `${out.role}${name} (matched ${JSON.stringify(out.selector)})`;
}

/** @param {unknown} error */
function isUncertainFailure(error) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  return code === 'timeout' || /\btimed out\b/i.test(message);
}

/**
 * Wait for `wait_for` text or selector. `text` is one result line; `missed` is
 * true when it never appeared.
 */
async function waitForOutcome(page, query, timeoutMs) {
  if (!query) return { text: '', missed: false };
  const out = await page.waitFor(query, { timeoutMs: Math.min(Number(timeoutMs) || 10_000, 30_000) });
  return out.found
    ? { text: `\nWaited for: ${JSON.stringify(query)} (found after ${out.waitedMs} ms)`, missed: false }
    : { text: `\nWaited for: ${JSON.stringify(query)} (NOT found after ${out.waitedMs} ms)${out.outline ? `\nPage shows: ${out.outline}` : ''}`, missed: true };
}

/** Refuse to act on a page that left the allowed origins. */
async function assertPageAllowed(page, browser, timeoutMs) {
  if (page.policyViolation) {
    const blocked = page.policyViolation;
    page.policyViolation = null;
    throw new AgentBrowserToolError(`navigation blocked by allowlist: ${blocked}`);
  }
  const url = String(await page.evaluate('location.href', { timeoutMs }).catch(() => '') || 'about:blank');
  if (url !== 'about:blank' && !url.startsWith('chrome-error://') && !isNavigationAllowed(url, browser.patterns)) {
    throw new AgentBrowserToolError(`the page left the browser allowlist: ${url}`);
  }
}

/**
 * @param {import('./agent-browser/pool.js').AgentBrowserHandle} browser
 * @param {string | undefined} tabId
 * @param {string} url
 * @param {{ newTab?: boolean, width?: number, timeoutMs?: number }} opts
 */
async function navigate(browser, tabId, url, opts = {}) {
  await navigationConfig(url);
  const tab = opts.newTab ? await browser.newTab() : (await browser.page(tabId, { create: true })).tab;
  // A restored tab is about to be navigated anyway: skip reloading its old URL.
  const { page } = await browser.page(tab.id, { reload: false });
  browser.select(tab.id);
  if (opts.width) {
    const width = Math.max(320, Math.min(3840, Math.floor(opts.width)));
    await page.client.send('Emulation.setDeviceMetricsOverride', {
      width, height: width < 600 ? 844 : 900, deviceScaleFactor: 1, mobile: width < 600,
    }, { timeoutMs: opts.timeoutMs });
  }
  page.policyViolation = null;
  const out = await page.navigate(url, { timeoutMs: opts.timeoutMs });
  await Promise.allSettled([...(page.policyTasks ?? [])]);
  if (page.policyViolation) {
    const blocked = page.policyViolation;
    page.policyViolation = null;
    throw new AgentBrowserToolError(`navigation blocked by allowlist: ${blocked}`);
  }
  tab.url = String(await page.evaluate('location.href').catch(() => out.url) || out.url);
  tab.title = out.title || tab.title;
  try { consumeEphemeralNavigation(originFromUrl(url)); } catch {}
  const opened = opts.newTab ? `Opened tab ${tab.id}\n` : '';
  return { tab, page, text: `${opened}Navigated to: ${tab.url}\nTitle: ${tab.title || '(no title)'}\nOutcome: ${out.outcome}` };
}

/** One action on a tab; a batch runs these as steps. `missed` marks a wait_for that never appeared. */
async function runAction(browser, action, args, timeoutMs) {
  const tabId = tabArg(args);
  const wait = (page) => waitForOutcome(page, text(args.wait_for), timeoutMs);
  if (action === 'navigate') {
    const width = Number(args.width);
    const out = await navigate(browser, tabId, required(args.url, 'url'), { newTab: args.new_tab === true, width: Number.isFinite(width) && width > 0 ? width : undefined, timeoutMs });
    const waited = await wait(out.page);
    return { result: out.text + waited.text, missed: waited.missed };
  }
  const { tab, page } = await browser.page(tabId);
  try {
    await assertPageAllowed(page, browser, timeoutMs);
    if (action === 'snapshot') {
      const snapshot = await page.snapshot({ timeoutMs });
      return { result: snapshot.text || '(empty page)' };
    }
    if (action === 'click') {
      const out = await clickElement(page, { ...targetFrom(args), timeoutMs });
      const waited = await wait(page);
      return { result: `Clicked ${targetLabel(out)}${waited.text}`, missed: waited.missed };
    }
    if (action === 'fill') {
      const value = args.value != null ? String(args.value) : '';
      const out = await fillElement(page, { ...targetFrom(args), text: value, clear: args.clear !== false, submit: args.submit === true, timeoutMs });
      const what = out.option != null ? `chose option ${JSON.stringify(out.option)}` : `with ${out.length} characters`;
      const waited = await wait(page);
      return { result: `Filled ${targetLabel(out)} ${what}${waited.text}`, missed: waited.missed };
    }
    if (action === 'press') {
      const combo = required(args.key, 'key');
      await pressKeys(page, combo, timeoutMs);
      const waited = await wait(page);
      return { result: `Pressed ${combo}${waited.text}`, missed: waited.missed };
    }
    if (action === 'eval') {
      const value = await page.evaluate(required(args.expression, 'expression'), { awaitPromise: true, timeoutMs });
      return { result: formatValue(value) };
    }
    if (action === 'wait_for') {
      const waited = await wait(page);
      return { result: waited.text.trim(), missed: waited.missed };
    }
    // screenshot. Chromium only paints the tab in front, and other agents'
    // tabs share the process, so bring this one forward first.
    await page.client.send('Page.bringToFront', {}, { timeoutMs: 5_000 }).catch(() => {});
    const waited = await wait(page);
    const shot = await page.screenshot({ timeoutMs, fullPage: args.full_page === true });
    if (!shot.ok) throw new AgentBrowserToolError(`screenshot not captured (${shot.error})`);
    const data = await fs.readFile(shot.filePath);
    const url = `/api/browser/screenshot/${shot.id}`;
    const full = shot.fullPage
      ? `\nFull page: ${shot.fullPage.width}×${shot.fullPage.height}${shot.fullPage.contentHeight > shot.fullPage.height ? ` (page is ${shot.fullPage.contentHeight}px tall; captured the top ${shot.fullPage.height}px; scroll with browser_eval for the rest)` : ''}`
      : '';
    return {
      result: `Screenshot of tab ${tab.id} (${Math.round(shot.sizeBytes / 1024)} KB)${full}${waited.text}`,
      missed: waited.missed,
      attachments: [{ type: 'image', url, mime: 'image/png', alt: 'Agent browser screenshot', dataUrl: `data:image/png;base64,${data.toString('base64')}` }],
    };
  } catch (error) {
    // A command whose outcome is unknown may still be running in the page:
    // close that one tab rather than act on it again.
    if (isUncertainFailure(error)) {
      await browser.close(tab.id).catch(() => {});
      throw new AgentBrowserToolError(`tab ${tab.id} stopped responding and was closed (${error instanceof Error ? error.message : String(error)}). Open the page again in a new tab.`);
    }
    throw error;
  }
}

export const MAX_BATCH_STEPS = 20;
export const MAX_BATCH_SCREENSHOTS = 6;
const BATCH_STEP_ACTIONS = new Set(['navigate', 'click', 'fill', 'press', 'eval', 'screenshot', 'snapshot', 'wait_for']);

/** `; step 3 did not run` or `; steps 3-5 did not run` after `ran` of `total` steps. */
function skipped(ran, total) {
  if (ran >= total) return '';
  return ran + 1 === total ? `; step ${total} did not run` : `; steps ${ran + 1}-${total} did not run`;
}

/** Short label for a step in batch results, e.g. `click "Save"`. */
function stepLabel(step) {
  const what = step.url ?? step.selector ?? (step.uid != null ? `uid ${step.uid}` : undefined) ?? step.key ?? step.wait_for;
  return what ? `${step.action} ${JSON.stringify(String(what)).slice(0, 80)}` : String(step.action);
}

/** Validate every step before the first one runs, so a typo never leaves a half-done flow. */
function batchSteps(args) {
  const steps = args?.steps;
  if (!Array.isArray(steps) || steps.length === 0) throw new AgentBrowserToolError('steps must be a non-empty array');
  if (steps.length > MAX_BATCH_STEPS) throw new AgentBrowserToolError(`a batch takes at most ${MAX_BATCH_STEPS} steps; split the flow`);
  let shots = 0;
  steps.forEach((step, index) => {
    const at = `step ${index + 1}`;
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw new AgentBrowserToolError(`${at} must be an object`);
    if (!BATCH_STEP_ACTIONS.has(step.action)) throw new AgentBrowserToolError(`${at}: action must be one of ${[...BATCH_STEP_ACTIONS].join(', ')}`);
    if (step.action === 'navigate' && !text(step.url)) throw new AgentBrowserToolError(`${at}: navigate needs url`);
    if ((step.action === 'click' || step.action === 'fill') && step.uid == null && !text(step.selector)) {
      throw new AgentBrowserToolError(`${at}: ${step.action} needs selector or uid`);
    }
    if (step.action === 'fill' && step.value == null) throw new AgentBrowserToolError(`${at}: fill needs value`);
    if (step.action === 'press' && !text(step.key)) throw new AgentBrowserToolError(`${at}: press needs key`);
    if (step.action === 'eval' && !text(step.expression)) throw new AgentBrowserToolError(`${at}: eval needs expression`);
    if (step.action === 'wait_for' && !text(step.wait_for)) throw new AgentBrowserToolError(`${at}: wait_for needs wait_for text or selector`);
    if (step.action === 'screenshot' && ++shots > MAX_BATCH_SCREENSHOTS) throw new AgentBrowserToolError(`a batch takes at most ${MAX_BATCH_SCREENSHOTS} screenshots`);
  });
  return steps;
}

/**
 * Run steps in order in one call, on the batch's tab. Stops at the first
 * failed step or missed `wait_for`, so later steps never act on a page the
 * flow did not reach. Screenshots come back as attachments, in order.
 */
async function runBatch(browser, args, timeoutMs) {
  const steps = batchSteps(args);
  const tab = tabArg(args);
  const lines = [];
  const attachments = [];
  let stopped = '';
  for (const [index, step] of steps.entries()) {
    const label = `${index + 1}. ${stepLabel(step)}`;
    try {
      // After a navigate opens the first tab, later steps follow the current tab.
      const out = await runAction(browser, step.action, { ...step, tab: step.tab ?? tab }, timeoutMs);
      if (out.attachments) attachments.push(...out.attachments);
      lines.push(`${label}\n${out.result}`);
      if (out.missed) { stopped = `step ${index + 1} did not find ${JSON.stringify(text(step.wait_for))}`; break; }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lines.push(`${label}\nError: ${message.replace(/^Error:\s*/, '')}`);
      stopped = `step ${index + 1} failed`;
      break;
    }
  }
  const ran = lines.length;
  const head = stopped
    ? `Stopped: ${stopped}. Ran ${ran} of ${steps.length} steps${skipped(ran, steps.length)}.`
    : `Ran all ${steps.length} steps.`;
  const result = `${stopped ? 'Error: ' : ''}${head}\n\n${lines.join('\n\n')}`;
  return attachments.length ? { result, attachments } : { result };
}

/** browser_tabs: list, new, select, close. */
async function runTabs(browser, args, timeoutMs) {
  const action = text(args.action) || 'list';
  if (action === 'list') {
    const tabs = browser.tabs();
    if (!tabs.length) return { result: '(no tabs open)' };
    return {
      result: tabs.map((tab) => `${tab.id}${tab.id === browser.current ? ' (current)' : ''}${tab.page?.alive ? '' : ' (not loaded yet)'}\n  ${tab.url || 'about:blank'}\n  ${tab.title || '(no title)'}`).join('\n\n'),
    };
  }
  if (action === 'new') {
    const url = text(args.url);
    if (url) return { result: (await navigate(browser, undefined, url, { newTab: true, timeoutMs })).text };
    const tab = await browser.newTab();
    return { result: `Opened tab ${tab.id}` };
  }
  if (action === 'select') {
    const tab = browser.select(required(args.tab, 'tab'));
    return { result: `Selected tab ${tab.id}` };
  }
  if (action === 'close') {
    const tab = await browser.close(tabArg(args));
    return { result: `Closed tab ${tab.id}` };
  }
  throw new AgentBrowserToolError('action must be list, new, select or close');
}

const TOOL_ACTIONS = {
  browser_navigate: 'navigate',
  browser_snapshot: 'snapshot',
  browser_click: 'click',
  browser_fill: 'fill',
  browser_press: 'press',
  browser_eval: 'eval',
  browser_screenshot: 'screenshot',
};

/**
 * Run one agent browser tool for the agent named by `options.runtimeOwner`.
 * Returns null for a tool this module does not own. Never throws.
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @param {{ runtimeOwner?: unknown }} [options]
 */
export async function executeAgentBrowserTool(name, args = {}, options = {}) {
  if (!isAgentBrowserTool(name)) return null;
  try {
    const owner = normalizeAgentBrowserOwner(options.runtimeOwner);
    if (name === 'browser_close') {
      const closed = await getPool().release(owner, { force: true, forget: true });
      return { result: closed ? 'Closed your browser and cleared its saved session. The next browser call starts a fresh one.' : 'Your browser was not open.' };
    }
    const timeoutMs = timeoutFrom(args);
    return await getPool().withAgent(owner, async (browser) => {
      /** @type {{ result: string, attachments?: unknown[] }} */
      let out;
      try {
        if (name === 'browser_batch') out = await runBatch(browser, args, timeoutMs);
        else if (name === 'browser_tabs') out = await runTabs(browser, args, timeoutMs);
        else out = await runAction(browser, TOOL_ACTIONS[name], args, timeoutMs);
      } catch (error) {
        if (error instanceof AgentBrowserUnavailableError) throw error;
        out = { result: `Error: ${(error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/, '')}` };
      }
      const notices = browser.takeNotices();
      const isError = out.result.startsWith('Error:');
      const body = notices.length ? `${isError ? 'Error: ' : ''}${notices.join('\n')}\n\n${isError ? out.result.slice(7) : out.result}` : out.result;
      const result = `${body}\n\n${browser.statusLine()}`;
      return out.attachments ? { result, attachments: out.attachments } : { result };
    });
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/, '');
    if (error instanceof AgentBrowserUnavailableError) return { result: `Error: ${message}\n${AGENT_BROWSER_UNAVAILABLE_HINT}` };
    return { result: `Error: ${message}` };
  }
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

/**
 * Diagnostics: `GET /api/browser-agent/status` lists the open agent browsers;
 * `POST /api/browser-agent/close-all` saves and closes them. Desktop only.
 */
export function createAgentBrowserMiddleware() {
  return async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!url.pathname.startsWith('/api/browser-agent')) return next();
    if (getRequestIngress(req) !== 'loopback') {
      return sendJson(res, 403, { error: 'Agent browser diagnostics require the local desktop' });
    }
    try {
      if (url.pathname === '/api/browser-agent/status' && req.method === 'GET') {
        return sendJson(res, 200, {
          running: Boolean(pool?.engine.running),
          pid: pool?.engine.pid || null,
          browsers: pool?.list() ?? [],
        });
      }
      if (url.pathname === '/api/browser-agent/close-all' && req.method === 'POST') {
        const current = pool;
        if (current) {
          const browsers = current.list();
          await Promise.allSettled(browsers.map((row) => current.release({ chatId: row.chatId, runId: 'operator', agentId: 'operator', browserAgent: row.agent }, { force: true })));
          return sendJson(res, 200, { closed: browsers.length });
        }
        return sendJson(res, 200, { closed: 0 });
      }
      return sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  };
}
