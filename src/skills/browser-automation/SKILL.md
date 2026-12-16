---
name: browser-automation
description: >-
  Browse in your own private browser (logins, SPAs, flows, screenshots) and show pages in the user's visible browser.
  Use when fetch tools are insufficient or the user mentions browser automation.
disable-model-invocation: false
---

# Browser automation

There are two browsers. Keep them apart.

- **Your own browser** (`browser_*` tools): private and headless. Nobody watches it. Every agent, sub-agents included, has its own; no other agent sees its tabs or cookies. Use it for your own work: checking a page you built, walking a flow, reading a site that needs JavaScript or a sign-in.
- **The user's browser** (`user_browser_*` tools): the preview pane the user sees in Minnow. Use it only to show the user something, such as the app you just built or a page you found. Never use it as a fallback for your own browsing.

## Your own browser

It starts on your first `browser_*` call and needs no setup. There is no tab limit and nothing to reserve.

1. **`browser_navigate`** with `url` opens the page in your current tab (or the first one). Add `new_tab: true` for another tab, `width: 390` for a phone layout, and `wait_for` (text or a CSS selector) to return only once the page renders.
2. **`browser_click` / `browser_fill` / `browser_press`**: name the element with `selector` (a CSS selector, or its visible text, label or placeholder, such as `"Save"` or `"Email"`). Filling a `<select>` picks the matching option. Prefer these to clicking or setting values through `browser_eval`.
3. **`browser_snapshot`** reads the page as a tree with `[uid]` markers for when a selector is ambiguous. Snapshot again after the page changes.
4. **`browser_batch`** runs a whole flow in one call: up to 20 steps (`navigate`, `click`, `fill`, `press`, `wait_for`, `screenshot`, `eval`, `snapshot`). It stops at the first failure or missed `wait_for`. Prefer it to one call per action.
5. **`browser_screenshot`** returns an image for you to look at, and the user sees it in the chat. It waits for animations and layout to settle, so never sleep first. `full_page: true` captures the whole page.
6. **`browser_tabs`** lists, opens, selects and closes tabs. Popups and new windows a page opens appear as new tabs.

Every result ends with a status line such as `[tab t2 of 3 · http://localhost:5173/ · "My app"]`. Calls use the current tab unless you pass `tab`.

Your browser closes by itself when your run ends. If the setting is on, its sign-ins and tabs come back on your next browser call in this chat, reloaded. You never need to close it. Call `browser_close` only to start over signed out.

## The user's browser

- **`user_browser_open`** with `url` opens a page in a new preview tab and brings the pane forward, so the user can see it. Tabs you open are marked as yours.
- **`user_browser_read`** reads a tab (`snapshot`, `screenshot`, `text`, or `tabs` to list them). Omit `tab` for the tab the user is looking at.
- **`user_browser_act`** navigates, clicks, fills, presses, runs script in, or closes a tab while the user watches. Prefer the tabs you opened. Reading or acting on the user's own tabs needs their approval outside Full access. Only tabs an agent opened can be closed.

## Recovering from failures

- Read the actual error. If the page is unreachable, check the dev server logs, URL and port. If the page loads but behaves wrongly, look at the browser evidence, fix the implementation, and run the check again.
- If your browser cannot start, Minnow needs Google Chrome, Microsoft Edge, Brave or Chromium installed (or `MINNOW_BROWSER_PATH` set). Tell the user. Do not switch to the user's browser instead.
- If a page needs a sign-in that only the user can do, open it in their browser with `user_browser_open`, ask them to sign in there, and carry on with the work that does not depend on it.
- If required browser verification still lacks a prerequisite, leave that check unverified and continue with the checks that can run.

## Your browser or a fetch tool

| Need | Tool |
|------|------|
| Public HTML, no login | `fetch_web_content` |
| Login, single-page app, a flow, visual check | `browser_navigate`, `browser_batch`, `browser_screenshot` |
| Show the user a page | `user_browser_open` |
