/**
 * Pure event shaping for Fluid's context track: what a console message, a
 * response or a click becomes, and the batcher that throttles the pointer and
 * caps a runaway page. Times are epoch milliseconds (`Date.now()` in main).
 */

import { capText, consoleSource, stripQuery } from './fluid-geometry.js';

export interface FluidClickTarget {
  role?: string;
  name?: string;
  text?: string;
  selector?: string;
  tag?: string;
}

/** Mirrors `MinnowFluidContextEvent` in `src/electron.d.ts`. */
export type FluidContextEvent =
  | { at: number; kind: 'click'; x: number; y: number; button: 'left' | 'right' | 'middle'; target?: FluidClickTarget }
  | { at: number; kind: 'console'; level: 'error' | 'warning'; text: string; source?: string }
  | { at: number; kind: 'exception'; text: string; source?: string }
  | { at: number; kind: 'network'; method: string; url: string; status: number; error?: string }
  | { at: number; kind: 'navigate'; url: string; title?: string }
  | { at: number; kind: 'pointer'; x: number; y: number };

const TEXT_MAX = 300;
const FIELD_MAX = 80;

/** Console errors and warnings; "Uncaught …" errors become exceptions. */
export function consoleEvent(
  message: { level: string; message: string; sourceId?: string; lineNumber?: number },
  at: number,
): FluidContextEvent | null {
  if (message.level !== 'error' && message.level !== 'warning') return null;
  const text = capText(message.message, TEXT_MAX);
  if (!text) return null;
  const source = consoleSource(message.sourceId ?? '', message.lineNumber ?? 0);
  if (message.level === 'error' && /^Uncaught\b/.test(text)) {
    return { at, kind: 'exception', text: text.replace(/^Uncaught\s+/, ''), ...(source ? { source } : {}) };
  }
  return { at, kind: 'console', level: message.level, text, ...(source ? { source } : {}) };
}

function recordableUrl(url: string): boolean {
  return /^(https?|wss?):/i.test(url);
}

/** A finished response with status ≥ 400. */
export function completedEvent(
  details: { method?: string; url: string; statusCode: number },
  at: number,
): FluidContextEvent | null {
  if (!(details.statusCode >= 400) || !recordableUrl(details.url)) return null;
  return {
    at,
    kind: 'network',
    method: capText(details.method || 'GET', 12).toUpperCase(),
    url: stripQuery(details.url),
    status: details.statusCode,
  };
}

/** A request that failed outright. Cancelled navigations are noise, not failures. */
export function failedEvent(
  details: { method?: string; url: string; error: string },
  at: number,
): FluidContextEvent | null {
  if (!recordableUrl(details.url)) return null;
  const error = capText(details.error, FIELD_MAX);
  if (!error || error === 'net::ERR_ABORTED') return null;
  return {
    at,
    kind: 'network',
    method: capText(details.method || 'GET', 12).toUpperCase(),
    url: stripQuery(details.url),
    status: 0,
    error,
  };
}

export function navigateEvent(url: string, title: string, at: number): FluidContextEvent | null {
  const clean = stripQuery(url);
  if (!clean || clean === 'about:blank') return null;
  const name = capText(title, FIELD_MAX);
  return { at, kind: 'navigate', url: clean, ...(name ? { title: name } : {}) };
}

/** Keep only short string fields of a click target the page reported. */
export function normalizeClickTarget(raw: unknown): FluidClickTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const source = raw as Record<string, unknown>;
  const out: FluidClickTarget = {};
  for (const key of ['role', 'name', 'text', 'selector', 'tag'] as const) {
    const value = capText(source[key], key === 'selector' ? 120 : FIELD_MAX);
    if (value) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Runs in an isolated world of the guest: the element under a point, described
 * without touching the page's DOM or globals. Input values are never read,
 * except the label of a button-like input.
 */
export function elementAtPointScript(x: number, y: number): string {
  const px = Number.isFinite(x) ? Math.round(x) : -1;
  const py = Number.isFinite(y) ? Math.round(y) : -1;
  return `(function(){
  var hit = document.elementFromPoint(${px}, ${py});
  if (!hit) return null;
  var el = hit.closest('a,button,input,select,textarea,label,summary,[role],[tabindex],[contenteditable="true"]') || hit;
  var tag = el.tagName.toLowerCase();
  var type = (el.getAttribute('type') || '').toLowerCase();
  var implicit = { a: el.hasAttribute('href') ? 'link' : '', button: 'button', select: 'combobox', textarea: 'textbox',
    summary: 'button', img: 'img', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', nav: 'navigation' };
  var role = el.getAttribute('role') || implicit[tag] || '';
  if (tag === 'input') role = ({ checkbox: 'checkbox', radio: 'radio', range: 'slider', submit: 'button', button: 'button', reset: 'button' })[type] || 'textbox';
  function text(node){ return node ? String(node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim() : ''; }
  var name = el.getAttribute('aria-label') || '';
  if (!name && el.getAttribute('aria-labelledby')) {
    name = el.getAttribute('aria-labelledby').split(/\\s+/).map(function(id){ return text(document.getElementById(id)); }).join(' ').trim();
  }
  if (!name && el.labels && el.labels.length) name = text(el.labels[0]);
  if (!name && tag === 'input' && /^(submit|button|reset)$/.test(type)) name = el.value || '';
  if (!name) name = el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('placeholder') || '';
  if (!name && tag !== 'input' && tag !== 'textarea') name = text(el);
  function part(node){
    var t = node.tagName.toLowerCase();
    if (node.id) return t + '#' + node.id;
    var cls = Array.prototype.slice.call(node.classList || [], 0, 2).join('.');
    return cls ? t + '.' + cls : t;
  }
  var path = [], node = el;
  while (node && node.nodeType === 1 && path.length < 3) {
    path.unshift(part(node));
    if (node.id) break;
    node = node.parentElement;
  }
  return { role: role, name: name.slice(0, 160), text: (tag === 'input' || tag === 'textarea') ? '' : text(el).slice(0, 160),
    selector: path.join(' > '), tag: tag };
})()`;
}

export interface FluidEventBatcherOptions {
  /** Most non-pointer events a session keeps; the rest are dropped. */
  maxEvents?: number;
  /** Most pointer samples a session keeps. */
  maxPointer?: number;
  /** Pointer samples closer together than this are dropped. */
  pointerIntervalMs?: number;
}

/**
 * Collects events between flushes. The pointer is throttled and deduplicated;
 * a page that logs in a loop cannot grow the batch without bound.
 */
export class FluidEventBatcher {
  private pending: FluidContextEvent[] = [];
  private events = 0;
  private pointers = 0;
  private lastPointer: { at: number; x: number; y: number } | null = null;
  private readonly maxEvents: number;
  private readonly maxPointer: number;
  private readonly pointerIntervalMs: number;

  constructor(options: FluidEventBatcherOptions = {}) {
    this.maxEvents = options.maxEvents ?? 2_000;
    this.maxPointer = options.maxPointer ?? 12_000;
    this.pointerIntervalMs = options.pointerIntervalMs ?? 33;
  }

  push(event: FluidContextEvent | null): void {
    if (!event) return;
    if (event.kind === 'pointer') {
      const last = this.lastPointer;
      if (last && event.at - last.at < this.pointerIntervalMs) return;
      if (last && Math.abs(event.x - last.x) < 0.0005 && Math.abs(event.y - last.y) < 0.0005) return;
      if (this.pointers >= this.maxPointer) return;
      this.pointers += 1;
      this.lastPointer = { at: event.at, x: event.x, y: event.y };
      this.pending.push(event);
      return;
    }
    if (this.events >= this.maxEvents) return;
    this.events += 1;
    this.pending.push(event);
  }

  /** Everything since the last flush, oldest first. */
  flush(): FluidContextEvent[] {
    if (!this.pending.length) return [];
    const out = this.pending;
    this.pending = [];
    return out.sort((a, b) => a.at - b.at);
  }

  get size(): number {
    return this.pending.length;
  }
}
