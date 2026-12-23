import { iconHtml } from './icon';
import { mountRoutingForm } from './routing-form';
import { openShellOverlay, shellOverlayClosed } from './shell-overlay-state';
import { markPreviewOccluder } from './preview-occlusion';
import type { ModelsSectionId } from './models-section-ids';
import { mountModelPoolOverview } from './model-pool-overview';
import { encodeModelSelectKey } from '../lib/model-select-key';
import { formatModelLabel } from '../lib/format-model-label';
import { isContextMenuOpen } from './context-menu';

export function openModelsPopover(anchor: HTMLButtonElement): () => void {
  const panel = document.createElement('section');
  panel.className = 'mn-models-popover mn-models-popover--system';
  panel.id = 'modelsSystemPopover';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Models');
  panel.innerHTML = `
    <header class="models-system__header">
      <div class="models-system__identity">
        <span class="models-system__mark">${iconHtml('appModels', { size: 21 })}</span>
        <div><h2>Models</h2><p class="models-system__summary" role="status">Checking local models…</p></div>
      </div>
      <button type="button" class="mn-models-popover__close" aria-label="Close Models">${iconHtml('close', { size: 14 })}</button>
    </header>
    <div class="models-system__content">
      <section class="models-system__local" aria-label="Local models">
        <div class="models-system__server">
          ${iconHtml('appServers', { size: 16 })}
          <strong>Local server</strong>
          <button type="button" class="models-system__manage models-system__server-link">Server details ${iconHtml('chevronRight', { size: 12 })}</button>
        </div>
        <div class="models-system__library"></div>
      </section>
      <details class="models-system__advanced">
        <summary>Model pools &amp; task routing</summary>
      <section class="models-system__pools" aria-label="Pool task assignments">
        <div class="models-system__section-heading"><h3>Model pools</h3><button type="button" class="models-system__manage models-system__edit-pools">Manage pools ${iconHtml('chevronRight', { size: 12 })}</button></div>
        <div class="models-system__pool-list"></div>
      </section>
      <section class="models-system__routing" aria-label="Task routing">
        <div class="models-system__section-heading"><h3>Task routing</h3><span>Optional overrides</span></div>
        <div class="models-system__form"></div>
      </section>
      </details>
    </div>
    <footer class="models-system__footer">
      <button type="button" class="models-system__manage">Manage models ${iconHtml('chevronRight', { size: 12 })}</button>
      <button type="button" class="models-system__manage models-system__providers">${iconHtml('globe', { size: 14 })} Providers &amp; connections</button>
    </footer>`;
  const body = panel.querySelector<HTMLElement>('.models-system__form')!;
  const dismiss = panel.querySelector<HTMLButtonElement>('.mn-models-popover__close')!;
  const overview = mountModelPoolOverview(panel.querySelector<HTMLElement>('.models-system__pool-list')!, entry => {
    const value = encodeModelSelectKey(entry.providerId, entry.modelId);
    return [...body.querySelectorAll('option')].find(option => option.value === value)?.textContent || formatModelLabel({ id: entry.modelId }).optionText;
  });
  const form = mountRoutingForm(body, { autosave: true, onReady: overview.refresh });
  let disposeLocal: (() => void) | undefined;
  let alive = true;

  const close = (): void => {
    if (!alive) return;
    alive = false;
    disposeLocal?.();
    form.dispose();
    overview.dispose();
    panel.remove();
    shellOverlayClosed('models');
    document.removeEventListener('pointerdown', outside, true);
    window.removeEventListener('keydown', key, true);
    window.removeEventListener('resize', position);
    window.removeEventListener('minnow:graphite-workspace-changed', position);
    anchor.focus({ preventScroll: true });
  };

  const position = (): void => {
    const box = anchor.getBoundingClientRect();
    const below = window.innerHeight - box.bottom;
    const showAbove = below < 260 && box.top > below;
    panel.style.top = showAbove ? 'auto' : `${Math.max(12, box.bottom + 8)}px`;
    panel.style.bottom = showAbove ? `${window.innerHeight - box.top + 8}px` : 'auto';
    panel.style.maxHeight = `${Math.max(80, (showAbove ? box.top : below) - 20)}px`;
    const left = showAbove ? box.left : box.right - panel.offsetWidth;
    panel.style.left = `${Math.max(12, Math.min(left, window.innerWidth - panel.offsetWidth - 12))}px`;
  };
  const outside = (event: PointerEvent): void => {
    const target = event.target as Element;
    if (panel.contains(target) || anchor.contains(target) || target.closest('.model-select-menu, .composer-model-panel, .models-dialog__backdrop')) return;
    close();
  };
  const key = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.key !== 'Escape' || isContextMenuOpen()
      || document.querySelector('.models-dialog__backdrop') || panel.querySelector('.auxiliary-model-popover:not(.hidden)')) return;
    event.preventDefault();
    // Handle Escape before page-level shortcuts, like the shared popover does.
    event.stopImmediatePropagation();
    close();
  };
  const navigate = (section: ModelsSectionId): void => {
    close();
    void import('./models-page').then((module) => module.openModels(section));
  };
  panel.querySelector<HTMLButtonElement>('.models-system__providers')!.onclick = () => navigate('providers');
  panel.querySelector<HTMLButtonElement>('.models-system__server-link')!.onclick = () => navigate('server');
  panel.querySelector<HTMLButtonElement>('.models-system__edit-pools')!.onclick = () => navigate('routers');
  panel.querySelector<HTMLButtonElement>('.models-system__footer .models-system__manage')!.onclick = () => navigate('installed');
  dismiss.onclick = close;
  openShellOverlay('models', close);
  document.body.append(panel);
  void import('./models/popover-library').then(({ mountPopoverLibrary }) => {
    if (alive) disposeLocal = mountPopoverLibrary(panel, close);
  }).catch(() => {
    if (alive) panel.querySelector('.models-system__summary')!.textContent = 'Local models unavailable. Reopen to retry.';
  });
  markPreviewOccluder(panel, 'panel');
  position();
  document.addEventListener('pointerdown', outside, true);
  window.addEventListener('keydown', key, true);
  window.addEventListener('resize', position);
  window.addEventListener('minnow:graphite-workspace-changed', position);
  dismiss.focus();
  return close;
}
