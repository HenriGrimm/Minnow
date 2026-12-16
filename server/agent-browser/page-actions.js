/**
 * Element actions on one page: resolve a `uid` from the latest snapshot or a
 * `selector` (CSS, or the element's visible text, label, aria-label or
 * placeholder), then click, fill or press keys. Shared by the agent browser.
 */

export class PageActionError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'PageActionError';
  }
}

/**
 * Page function that finds the element a `selector` names: a CSS selector
 * first, else the visible control whose accessible text (label, aria-label,
 * placeholder, title, text) equals the query, else one that contains it.
 * Fields are searched for fill, clickable controls for click.
 */
const FIND_TARGET = `function (query, forFill) {
  const visible = (el) => {
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  };
  try {
    const hit = [...document.querySelectorAll(query)].find(visible);
    if (hit) return hit;
  } catch {}
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const want = norm(query);
  if (!want) return null;
  const fields = 'input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]), textarea, select, [contenteditable=""], [contenteditable="true"], [role=textbox], [role=combobox], [role=spinbutton], [role=searchbox]';
  const controls = 'button, a[href], summary, label, [role=button], [role=link], [role=tab], [role=menuitem], [role=option], [role=checkbox], [role=radio], [role=switch], input[type=button], input[type=submit], input[type=checkbox], input[type=radio], [onclick], [tabindex]:not([tabindex="-1"])';
  const byId = (ids) => String(ids || '').split(/\\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ');
  const names = (el) => [
    el.getAttribute('aria-label'), byId(el.getAttribute('aria-labelledby')),
    ...[...(el.labels || [])].map((label) => label.innerText),
    el.getAttribute('placeholder'), el.getAttribute('title'), el.getAttribute('name'),
    forFill ? '' : el.innerText, forFill ? '' : el.value,
  ].map(norm).filter(Boolean);
  let contains = null;
  for (const el of document.querySelectorAll(forFill ? fields : controls)) {
    if (!visible(el)) continue;
    const list = names(el);
    if (list.includes(want)) return el;
    if (!contains && list.some((name) => name.includes(want))) contains = el;
  }
  return contains;
}`;

/** @param {any} page @param {string} objectId @param {string} declaration @param {number | undefined} timeoutMs */
async function callOn(page, objectId, declaration, timeoutMs) {
  const result = await page.client.send(
    'Runtime.callFunctionOn',
    { objectId, functionDeclaration: declaration, returnByValue: true, awaitPromise: false },
    { timeoutMs },
  );
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'page operation failed';
    throw new PageActionError(String(detail).split('\n')[0]);
  }
  return result.result?.value;
}

/** @param {any} page @param {string} objectId */
async function releaseObject(page, objectId) {
  try {
    await page.client.send('Runtime.releaseObject', { objectId });
  } catch {
  }
}

/** @param {any} page @param {number} uid @param {number | undefined} timeoutMs */
async function resolveNode(page, uid, timeoutMs) {
  if (!Number.isInteger(uid) || uid <= 0) throw new PageActionError('uid must be a positive integer');
  const snapshot = page.lastSnapshot;
  if (!snapshot) throw new PageActionError('take a fresh browser_snapshot before using a uid, or pass selector instead');
  const node = snapshot.byUid.get(uid);
  if (!node?.backendNodeId) throw new PageActionError(`uid ${uid} is not actionable`);
  await page.client.send('DOM.enable', {}, { timeoutMs });
  const resolved = await page.client.send('DOM.resolveNode', { backendNodeId: node.backendNodeId }, { timeoutMs });
  const objectId = resolved.object?.objectId;
  if (!objectId) throw new PageActionError(`uid ${uid} could not be resolved`);
  try {
    const connected = await callOn(page, objectId, 'function () { return this.isConnected; }', timeoutMs);
    if (!connected) throw new PageActionError(`uid ${uid} is detached; take a fresh browser_snapshot`);
  } catch (error) {
    await releaseObject(page, objectId);
    throw error;
  }
  return { node, objectId };
}

/** @param {any} page @param {string} selector @param {boolean} forFill @param {number | undefined} timeoutMs */
async function resolveSelector(page, selector, forFill, timeoutMs) {
  const doc = await page.client.send('Runtime.evaluate', { expression: 'document', returnByValue: false }, { timeoutMs });
  const docId = doc.result?.objectId;
  if (!docId) throw new PageActionError('page document is not available');
  let found;
  try {
    found = await page.client.send('Runtime.callFunctionOn', {
      objectId: docId, functionDeclaration: FIND_TARGET,
      arguments: [{ value: selector }, { value: forFill }], returnByValue: false,
    }, { timeoutMs });
  } finally {
    await releaseObject(page, docId);
  }
  const objectId = found.result?.subtype === 'null' ? undefined : found.result?.objectId;
  if (!objectId) {
    throw new PageActionError(`no visible ${forFill ? 'field' : 'element'} matches ${JSON.stringify(selector)}; try a CSS selector or browser_snapshot`);
  }
  const [role, name] = await callOn(page, objectId, 'function () { const text = (this.getAttribute("aria-label") || this.labels?.[0]?.innerText || this.innerText || this.getAttribute("placeholder") || this.value || "").replace(/\\s+/g, " ").trim(); return [this.getAttribute("role") || this.tagName.toLowerCase(), text.slice(0, 80)]; }', timeoutMs);
  return { node: { role, name }, objectId };
}

/**
 * The element a click or fill names: `uid` from the latest snapshot, or `selector`.
 * @param {any} page @param {{ uid?: number, selector?: string, timeoutMs?: number }} input @param {boolean} forFill
 */
async function resolveTarget(page, input, forFill) {
  const selector = typeof input.selector === 'string' ? input.selector.trim() : '';
  if (input.uid == null || Number.isNaN(input.uid)) {
    if (!selector) throw new PageActionError('pass uid (from browser_snapshot) or selector');
    return resolveSelector(page, selector, forFill, input.timeoutMs);
  }
  return resolveNode(page, input.uid, input.timeoutMs);
}

/**
 * @param {any} page
 * @param {{ uid?: number, selector?: string, timeoutMs?: number }} input
 */
export async function clickElement(page, input) {
  const { node, objectId } = await resolveTarget(page, input, false);
  try {
    await callOn(page, objectId, 'function () { this.scrollIntoView?.({block:"center"}); if (typeof this.click !== "function") throw new Error("element is not clickable"); this.click(); return true; }', input.timeoutMs);
  } finally {
    await releaseObject(page, objectId);
  }
  return { uid: input.uid, selector: input.selector, role: node.role, name: node.name };
}

/**
 * @param {any} page
 * @param {{ uid?: number, selector?: string, text: string, clear?: boolean, submit?: boolean, timeoutMs?: number }} input
 */
export async function fillElement(page, input) {
  if (typeof input.text !== 'string') throw new PageActionError('value is required');
  const { node, objectId } = await resolveTarget(page, input, true);
  let chosen;
  try {
    // A <select> takes the option whose label or value matches; typing would do nothing.
    chosen = await callOn(page, objectId, `function () {
      if (this.tagName !== 'SELECT') return null;
      const want = ${JSON.stringify(input.text)}.trim().toLowerCase();
      const options = [...this.options];
      const option = options.find((o) => o.label.trim().toLowerCase() === want || o.value.toLowerCase() === want)
        || options.find((o) => o.label.trim().toLowerCase().includes(want));
      if (!option) throw new Error('no option matches ' + JSON.stringify(want) + '; options: ' + options.map((o) => o.label.trim()).join(', '));
      this.value = option.value;
      this.dispatchEvent(new Event('input', { bubbles: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
      return option.label.trim();
    }`, input.timeoutMs);
    if (chosen == null) {
      await callOn(page, objectId, `function () { this.scrollIntoView?.({block:"center"}); this.focus?.(); if (${input.clear !== false} && typeof this.select === "function") this.select(); return true; }`, input.timeoutMs);
      await page.client.send('Input.insertText', { text: input.text }, { timeoutMs: input.timeoutMs });
      if (input.submit === true) await pressKeys(page, 'Enter', input.timeoutMs);
    }
  } finally {
    await releaseObject(page, objectId);
  }
  return { uid: input.uid, selector: input.selector, role: node.role, name: node.name, length: input.text.length, ...(chosen != null ? { option: chosen } : {}) };
}

/** Named keys: DOM `key`, `code` and Windows virtual key code. */
const NAMED_KEYS = {
  Enter: ['Enter', 13, '\r'], Tab: ['Tab', 9, ''], Escape: ['Escape', 27, ''], Backspace: ['Backspace', 8, ''],
  Delete: ['Delete', 46, ''], Space: ['Space', 32, ' '], ArrowUp: ['ArrowUp', 38, ''], ArrowDown: ['ArrowDown', 40, ''],
  ArrowLeft: ['ArrowLeft', 37, ''], ArrowRight: ['ArrowRight', 39, ''], Home: ['Home', 36, ''], End: ['End', 35, ''],
  PageUp: ['PageUp', 33, ''], PageDown: ['PageDown', 34, ''], Insert: ['Insert', 45, ''],
  F1: ['F1', 112, ''], F2: ['F2', 113, ''], F3: ['F3', 114, ''], F4: ['F4', 115, ''], F5: ['F5', 116, ''],
  F6: ['F6', 117, ''], F7: ['F7', 118, ''], F8: ['F8', 119, ''], F9: ['F9', 120, ''], F10: ['F10', 121, ''],
  F11: ['F11', 122, ''], F12: ['F12', 123, ''],
};
const KEY_ALIASES = { esc: 'Escape', return: 'Enter', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', space: 'Space', ' ': 'Space' };
const MODIFIERS = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

/**
 * Parse `Enter`, `Control+A`, `Shift+Tab` or `a` into one key press.
 * @param {string} combo
 */
export function parseKeyCombo(combo) {
  const parts = String(combo ?? '').split('+').map((part) => part.trim()).filter(Boolean);
  if (!parts.length) throw new PageActionError('key is required, e.g. "Enter", "Control+A" or "Shift+Tab"');
  let modifiers = 0;
  for (const part of parts.slice(0, -1)) {
    const bit = MODIFIERS[part.toLowerCase()];
    if (!bit) throw new PageActionError(`unknown modifier ${JSON.stringify(part)}; use Alt, Control, Meta or Shift`);
    modifiers |= bit;
  }
  const raw = parts.at(-1) ?? '';
  const named = Object.keys(NAMED_KEYS).find((name) => name.toLowerCase() === raw.toLowerCase()) ?? KEY_ALIASES[raw.toLowerCase()];
  if (named) {
    const [code, vk, text] = NAMED_KEYS[named];
    return { key: named === 'Space' ? ' ' : named, code, windowsVirtualKeyCode: vk, text: modifiers & ~8 ? '' : text, modifiers };
  }
  if ([...raw].length !== 1) throw new PageActionError(`unknown key ${JSON.stringify(raw)}`);
  const upper = raw.toUpperCase();
  const isLetter = /^[A-Z]$/.test(upper);
  const isDigit = /^[0-9]$/.test(raw);
  const shifted = (modifiers & 8) !== 0;
  const key = isLetter ? (shifted ? upper : raw.toLowerCase()) : raw;
  return {
    key,
    code: isLetter ? `Key${upper}` : isDigit ? `Digit${raw}` : '',
    windowsVirtualKeyCode: isLetter || isDigit ? upper.charCodeAt(0) : 0,
    // Ctrl/Alt/Meta shortcuts type nothing; Shift only changes the character.
    text: modifiers & ~8 ? '' : key,
    modifiers,
  };
}

/**
 * Press one key or chord, e.g. `Enter` or `Control+A`.
 * @param {any} page @param {string} combo @param {number} [timeoutMs]
 */
export async function pressKeys(page, combo, timeoutMs) {
  const key = parseKeyCombo(combo);
  const base = { key: key.key, code: key.code, windowsVirtualKeyCode: key.windowsVirtualKeyCode, modifiers: key.modifiers };
  await page.client.send('Input.dispatchKeyEvent', { type: key.text ? 'keyDown' : 'rawKeyDown', ...base, ...(key.text ? { text: key.text } : {}) }, { timeoutMs });
  await page.client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, { timeoutMs });
  return key;
}
