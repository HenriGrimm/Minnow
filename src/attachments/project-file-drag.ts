/** The path stays in this view's preload, not on the system drag clipboard. */
export function bindProjectFileDrag(element: HTMLElement, file: () => { path: string; root?: string }) {
  if (!window.minnow?.window?.beginProjectDrag) return;
  element.draggable = true;
  element.addEventListener('dragstart', event => {
    if (!event.isTrusted || !event.dataTransfer) return;
    const { path, root } = file();
    // Do not export a preview image's authenticated URL in the browser defaults.
    if (element.tagName === 'IMG') event.dataTransfer.clearData();
    event.dataTransfer.effectAllowed = 'copy';
    window.minnow?.window?.beginProjectDrag?.([path], root);
  });
}
