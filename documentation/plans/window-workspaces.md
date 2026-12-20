# One window, two layouts

Use one ordered set of bound Electron views per desktop window. Never change the workspace
of a live renderer. Keep each view's previews, session, unsaved buffers and terminal alive.
Share only navigation metadata. Ordinary browser, phone, app-only and picker windows keep
their existing behavior. Keep Search and Archive in place.

1. Route commands by view, deduplicate normalized paths, restore order and active project.
2. Integrated: stack started Leads, replace time buckets with collapsible projects.
   Switch project in the current app; selecting a conversation explicitly opens Code.
   Tabs: preserve the foreground app independently. Both layouts share open/close/reorder.
3. Use project favicon discovery and a local icon override with initials fallback.
4. Check duplicate opens, close/reopen, picker, app switching, archive and draft safety.
   Run focused tests, typecheck, desktop and renderer builds and inspect the UI.
