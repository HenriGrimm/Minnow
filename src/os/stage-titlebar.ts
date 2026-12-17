import { setAttributeIfChanged } from '../ui/dom-write';

/**
 * Whether the stage shows an app's own titlebar, kept as attributes on the shell root.
 *
 * Shell CSS used to ask this with `.mn-os:has(#osStage … [data-app-titlebar])`. Chromium
 * re-checks such a rule for every element inserted below it, so a streaming chat searched
 * and restyled the whole shell on each frame. The shell answers it here instead, only when
 * an app layer, the wiki or a titlebar changes:
 * - `data-stage-titlebar`: the active app or the open wiki shows a titlebar.
 * - `data-stage-has-titlebar`: any titlebar exists on the stage, shown or not.
 *
 * Each `#osAppsLayer` child also gets `data-layer-titlebar` while it holds a titlebar that keeps
 * the enter fade in place (was `:has([data-app-titlebar]:not(…))` on the layer).
 */
const AFFECTS_TITLEBAR = '.product-wiki, .mn-os-app-layer, .brain-page, [data-app-titlebar]';

/** The old selector: `:is(.product-wiki:not(.hidden), #osAppsLayer > .mn-os-app-layer.is-active) [data-app-titlebar]:not([hidden], .brain-page .code-map-bar)`. */
function isShownTitlebar(bar: Element): boolean {
  if (bar.hasAttribute('hidden')) return false;
  if (bar.classList.contains('code-map-bar') && bar.parentElement?.closest('.brain-page')) return false;
  const host = bar.parentElement;
  return Boolean(host?.closest('.product-wiki:not(.hidden)') || host?.closest('#osAppsLayer > .mn-os-app-layer.is-active'));
}

/** Titlebars that do not count for a layer's enter fade. */
const NO_LAYER_TITLEBAR = '[hidden], .is-graph-canvas-bg .brain-page-header, .brain-page .code-map-bar';

export function syncStageTitlebar(root: Element, stage: Element): void {
  const bars = [...stage.querySelectorAll('[data-app-titlebar]')];
  setAttributeIfChanged(root, 'data-stage-titlebar', bars.some(isShownTitlebar) ? '' : null);
  setAttributeIfChanged(root, 'data-stage-has-titlebar', bars.length ? '' : null);
  const layerBars = bars.filter(bar => !bar.matches(NO_LAYER_TITLEBAR));
  for (const layer of stage.querySelector('#osAppsLayer')?.children ?? []) {
    setAttributeIfChanged(layer, 'data-layer-titlebar', layerBars.some(bar => layer.contains(bar)) ? '' : null);
  }
}

const holdsTitlebar = (node: Node): boolean => node.nodeType === 1 &&
  ((node as Element).matches('[data-app-titlebar]') || (node as Element).querySelector('[data-app-titlebar]') !== null);

/** Keep the attributes current. Mutation callbacks run before the next style pass, so nothing paints stale. */
export function observeStageTitlebar(root: Element, stage: Element): () => void {
  syncStageTitlebar(root, stage);
  const Observer = stage.ownerDocument.defaultView?.MutationObserver;
  if (!Observer) return () => {};
  const observer = new Observer(records => {
    const relevant = records.some(record => record.type === 'attributes'
      ? record.attributeName === 'data-app-titlebar' || (record.target as Element).matches(AFFECTS_TITLEBAR)
      : [...record.addedNodes, ...record.removedNodes].some(holdsTitlebar));
    if (relevant) syncStageTitlebar(root, stage);
  });
  observer.observe(stage, {
    subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden', 'data-app-titlebar'],
  });
  return () => observer.disconnect();
}
