---
name: browser-automation
description: >-
  Drive Minnow's visible preview or isolated Agent Browser for login flows, SPAs, and screenshots.
  Use when fetch tools are insufficient or the user mentions browser automation.
disable-model-invocation: false
---

# Browser automation (preview and Agent Browser)

Use **`browser_*` tools** for authenticated pages, dynamic JS, visual verification, or UI testing. There are two surfaces:

- `surface: "agent"` is the default isolated Agent Browser. The local server owns the reservation. Desktop native tabs use isolated Electron guests. Headless tabs use an installed Chrome, Edge, Brave, or Chromium.
- `surface: "user"` targets a visible Chromium preview tab in the Minnow desktop shell.

Keep these surfaces separate. Agent Browser ownership is enforced by the run identity; never guess or reuse another owner's tab id. Use `surface: "user"` only when the user asks you to work in their visible preview.

## Recovering from failures

- Read the actual error. If reserving a tab fails, diagnose the launch, configuration, or reservation issue and retry on `surface: "agent"` after addressing the cause. Keep the user's visible preview out of browser recovery unless they asked you to use it.
- If the page is unreachable, check the dev server logs and the target URL and port. If the page loads but behavior is wrong, inspect the relevant browser evidence, fix the implementation, and rerun the affected check.
- Use an existing authorized browser test when it can verify the same criterion. If required browser verification still needs an unavailable prerequisite, leave that check unverified and continue the implementation and checks that can run. Ask for user input only for a prerequisite or approval you cannot obtain yourself, after finishing independent work.

## When to use preview browser vs fetch tools

| Need | Tool |
|------|------|
| Public HTML, no login | `fetch_web_content` (browser executor) |
| Login, SPA, CORS-blocked, isolated run | Agent `browser_reserve_tab` → `browser_navigate` + `browser_snapshot` |
| Deliberate visible preview work | User `browser_list` / `browser_new_tab`, then explicit `tab_id` |
| Visual proof | `browser_screenshot` (Agent Browser screenshots work with the viewer closed) |

## Workflow

1. For an isolated run, call **`browser_reserve_tab`** first. Keep the returned `tab_id`; pass it explicitly to every later Agent Browser call. Use `browser_new_tab` for another private tab.
2. Use **`browser_list`** with `surface: "agent"` to see only your owned tabs. `browser_switch_tab` validates an Agent tab but does not change the viewer.
3. For visible work, call `browser_list` with `surface: "user"` or deliberately call `browser_new_tab` with `surface: "user"`; use the returned/listed `tab_id` on every later action. Do not manipulate tabs owned by another agent or an unselected user tab.
4. Navigate with **`browser_navigate`**; pass `wait_for` (text or a CSS selector the page renders) to return only once it has rendered. Minnow handles any approval required by the current permission level. Respect denied navigation and tab ownership; do not ask again through a separate tool.
5. `browser_click` / `browser_fill` — name the element with `selector`: a CSS selector, or its visible text, label or placeholder (`"Save verdict"`, `"Recipe name"`). Filling a `<select>` chooses the option whose label matches. Prefer this to clicking or setting values through `browser_eval`.
6. `browser_snapshot` — read the page and get `[uid]` markers when a selector is ambiguous. Refresh after navigation or interaction before using a uid.
7. `browser_batch` — run a whole flow in one call: up to 20 steps (`navigate`, `click`, `fill`, `wait_for`, `screenshot`, `eval`, `snapshot`), each taking the same fields as its single tool. Steps run in order and stop at the first failure or missed `wait_for`; the result lists every step and attaches its screenshots (at most 6). Prefer it to one call per action when checking a page or flow.
8. `browser_screenshot` — PNG appears inline in chat; it does not require the Agent Browser viewer to be open. It waits for entry animations and layout to settle, so never sleep first. `full_page: true` captures the whole scrollable page in one image; `wait_for` waits for content first (case-insensitive; a miss lists the page's headings).
9. Finish with `browser_release_tab` to leave a private tab for user inspection or reassignment, or `browser_close_tab` to close it and release resources. If a required sign-in or redirect needs user control, retain the reserved tab, complete independent work, and ask the user to choose Take control and Retry navigation. Native sign-in popups belong to the user during takeover. Resume the dependent work after handback.

The Agent Browser viewer is opened with the browser sidebar button. It offers **Watch**, **Guide**, and **Take control** for a selected tab, plus assign/unassign, close-tab, and clear-tabs controls. Closing the viewer leaves the browser service running; quitting Minnow shuts it down. Agent sessions are disposable, are not restored on the next session, and allow up to 8 tabs per service. Minnow does not download a browser; install one or set `MINNOW_BROWSER_PATH`.
