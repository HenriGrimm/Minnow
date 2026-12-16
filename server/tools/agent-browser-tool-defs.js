/**
 * Schemas for the agent browser: each agent's own private, headless browser.
 * The user's visible browser has its own `user_browser_*` tools.
 */

const tab = { type: 'string', description: 'Tab id such as "t2". Defaults to the current tab.' };
const url = { type: 'string', description: 'Absolute http(s) URL.' };
const selector = { type: 'string', description: 'CSS selector, or the visible text, label, aria-label or placeholder of the element. Use instead of uid: no snapshot needed.' };
const uid = { type: 'integer', minimum: 1, description: 'Element uid from browser_snapshot.' };
const waitFor = { type: 'string', description: 'Optional text (case-insensitive) or CSS selector to wait for (up to 10 s) before returning, e.g. a heading the route renders. On a miss the result lists the page headings.' };

export const BATCH_DESCRIPTION = 'Run up to 20 steps in one call: navigate, click, fill, press, wait_for, screenshot (at most 6), eval or snapshot. Use it to walk a whole flow (open a page, fill a form, submit, wait for the result, screenshot) instead of one call per action. Steps run in order and stop at the first failure or missed wait_for; the result lists each step and attaches the screenshots in order.';

/** One step of browser_batch: an action plus the same fields its single tool takes. */
export const BATCH_STEPS = {
  type: 'array',
  minItems: 1,
  maxItems: 20,
  items: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['navigate', 'click', 'fill', 'press', 'wait_for', 'screenshot', 'eval', 'snapshot'] },
      url: { type: 'string', description: 'navigate: absolute http(s) URL.' },
      new_tab: { type: 'boolean', description: 'navigate: open the URL in a new tab.' },
      width: { type: 'integer', minimum: 320, maximum: 3840, description: 'navigate: viewport width in CSS px, e.g. 390 for a phone.' },
      selector: { type: 'string', description: 'click/fill: CSS selector, or the visible text, label, aria-label or placeholder of the element.' },
      uid: { type: 'integer', minimum: 1, description: 'click/fill: element uid from browser_snapshot, instead of selector.' },
      value: { type: 'string', description: 'fill: text to enter, or the option to choose in a select.' },
      clear: { type: 'boolean', description: 'fill: replace existing text; defaults to true.' },
      submit: { type: 'boolean', description: 'fill: press Enter after filling.' },
      key: { type: 'string', description: 'press: a key or chord, e.g. "Enter", "Escape", "Control+A".' },
      expression: { type: 'string', description: 'eval: JavaScript to evaluate.' },
      full_page: { type: 'boolean', description: 'screenshot: capture the whole page.' },
      wait_for: { type: 'string', description: 'Text (case-insensitive) or CSS selector to wait for (up to 10 s) after this step; required for a wait_for step. A miss stops the batch.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

function definition(name, description, properties, required = []) {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: { type: 'object', properties, required, additionalProperties: false },
    },
  };
}

export const AGENT_BROWSER_TOOL_DEFINITIONS = Object.freeze([
  definition('browser_navigate', 'Open a URL in your own private browser. The first call starts the browser; nobody else sees it. Uses the current tab (opening one if none), or a new tab with new_tab. Pass wait_for to also wait until the page renders. Your browser closes when your run ends and comes back, signed in, with its tabs, on your next browser call in this chat.', {
    url, tab, new_tab: { type: 'boolean', description: 'Open the URL in a new tab and make it current.' },
    width: { type: 'integer', minimum: 320, maximum: 3840, description: 'Viewport width in CSS px for this tab, e.g. 390 for a phone. Defaults to 1440 (height 900).' },
    wait_for: waitFor,
  }, ['url']),
  definition('browser_snapshot', 'Read the page as an accessibility tree with [uid] markers for click and fill. Uids stay valid while their elements stay attached; snapshot again after navigation or a big page change.', { tab }),
  definition('browser_click', 'Click an element, named by selector (CSS or visible text) or by uid from the latest browser_snapshot.', { tab, selector, uid, wait_for: waitFor }),
  definition('browser_fill', 'Fill a field, named by selector (CSS, label or placeholder) or by uid from the latest snapshot. A <select> takes the option whose label or value matches.', {
    tab, selector, uid, value: { type: 'string' },
    clear: { type: 'boolean', description: 'Replace existing text; defaults to true.' },
    submit: { type: 'boolean', description: 'Press Enter after filling; defaults to false.' },
    wait_for: waitFor,
  }, ['value']),
  definition('browser_press', 'Press a key or chord in the page: "Enter", "Escape", "Tab", "ArrowDown", "Control+A", "Shift+Tab", or a single character.', {
    tab, key: { type: 'string' }, wait_for: waitFor,
  }, ['key']),
  definition('browser_eval', 'Evaluate JavaScript in the page and return the result.', { tab, expression: { type: 'string' } }, ['expression']),
  definition('browser_screenshot', 'Capture the viewport, or the whole scrollable page with full_page. Waits for entry animations and layout to settle first, so never sleep before it. Returns an image for you to look at.', {
    tab,
    full_page: { type: 'boolean', description: 'Capture the whole page, not just the viewport (up to 6000 CSS px tall).' },
    wait_for: waitFor,
  }),
  definition('browser_batch', BATCH_DESCRIPTION, { tab, steps: BATCH_STEPS }, ['steps']),
  definition('browser_tabs', 'List, open, select or close tabs in your browser. There is no tab limit; close tabs you are done with. Popups and new windows a page opens show up here as new tabs.', {
    action: { type: 'string', enum: ['list', 'new', 'select', 'close'], description: 'Defaults to list.' },
    tab: { type: 'string', description: 'select/close: the tab id. close defaults to the current tab.' },
    url: { type: 'string', description: 'new: optional URL to open in the new tab.' },
  }),
  definition('browser_close', 'Close your browser now and forget its saved session (cookies, tabs). You never need to call this: your browser closes by itself when your run ends. Use it only to start over signed out.', {}),
]);

export const AGENT_BROWSER_TOOL_IDS = Object.freeze(AGENT_BROWSER_TOOL_DEFINITIONS.map((tool) => tool.function.name));
const definitions = new Map(AGENT_BROWSER_TOOL_DEFINITIONS.map((tool) => [tool.function.name, tool]));

/** Return a fresh schema so a caller cannot mutate other agents' definitions. */
export function agentBrowserToolDefinition(name) {
  const value = definitions.get(name);
  return value ? structuredClone(value) : null;
}

/** Catalog label for each agent browser tool. */
export const AGENT_BROWSER_TOOL_LABELS = Object.freeze({
  browser_navigate: ['Browser navigate', 'Open a URL in the agent\'s private browser.'],
  browser_snapshot: ['Browser snapshot', 'Page snapshot with [uid] markers for click/fill.'],
  browser_click: ['Browser click', 'Click an element by selector or snapshot uid.'],
  browser_fill: ['Browser fill', 'Fill an input by selector or snapshot uid.'],
  browser_press: ['Browser press key', 'Press a key or chord in the page.'],
  browser_eval: ['Browser eval', 'Evaluate JavaScript in the page context.'],
  browser_screenshot: ['Browser screenshot', 'Capture a PNG screenshot of a tab.'],
  browser_batch: ['Browser batch', 'Run several browser steps in a single call.'],
  browser_tabs: ['Browser tabs', 'List, open, select or close the agent\'s tabs.'],
  browser_close: ['Browser close', 'Close the agent\'s browser and forget its session.'],
});
