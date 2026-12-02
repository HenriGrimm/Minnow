/** Keep keyboard rings off after a click, including on editable elements
 * that Chromium matches with :focus-visible even after pointer input. */
export function installFocusInputTracking(): () => void {
  const root = document.documentElement;
  const onPointerDown = (event: PointerEvent) => {
    if (event.isTrusted) root.toggleAttribute('data-pointer-focus', true);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!event.isTrusted || event.isComposing
      || ['Alt', 'Control', 'Meta', 'Shift', 'Dead', 'Process', 'Unidentified'].includes(event.key)) return;
    const target = event.target;
    // Typing or moving the caret after clicking into an editor is not focus navigation.
    if (event.key !== 'Tab' && event.key !== 'Escape' && target instanceof HTMLElement
      && (target.isContentEditable || target.matches('textarea, input'))) return;
    root.removeAttribute('data-pointer-focus');
  };
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('keydown', onKeyDown, true);
  return () => {
    window.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('keydown', onKeyDown, true);
    root.removeAttribute('data-pointer-focus');
  };
}
