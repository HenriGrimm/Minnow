/**
 * Settings sections that own polling or listeners register a cleanup here.
 * Leaving the section (or closing Settings) runs it even though the section's
 * DOM stays connected; rendering the section again first disposes the old
 * instance, so there is exactly one poller per visible section.
 */

const cleanups = new Map<string, () => void>();

/** Register the cleanup for a section's live render, disposing any previous one. */
export function setSettingsSectionCleanup(section: string, cleanup: () => void): void {
  disposeSettingsSection(section);
  cleanups.set(section, cleanup);
}

/** Stop a section's polling, listeners and pending reads. */
export function disposeSettingsSection(section: string): void {
  const cleanup = cleanups.get(section);
  cleanups.delete(section);
  cleanup?.();
}

/** Dispose every section not in `visible` (all of them when Settings closes). */
export function disposeSettingsSectionsExcept(visible: ReadonlySet<string> = new Set()): void {
  for (const section of [...cleanups.keys()]) {
    if (!visible.has(section)) disposeSettingsSection(section);
  }
}

/** Sections with a live cleanup registered (unit tests). */
export function liveSettingsSectionsForTests(): string[] {
  return [...cleanups.keys()];
}
