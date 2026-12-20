import { launchModelLabel } from '../models/launch-selection';
import { readDefaultModelBinding } from '../models/selection';
import { loadModelChoices } from '../models/model-choices';
import { fillModelChoices } from './routing-form';
import { mountAuxiliaryModelSelectCombobox, syncAuxiliaryModelSelectCombobox, unmountAuxiliaryModelSelectCombobox } from './model-select-picker';
import { decodeModelSelectKey } from '../lib/model-select-key';
import { formatReasoningEffortLabel, getComposerReasoningLevelOptions, modelShowsComposerBrainToggle } from '../lib/reasoning-effort';
import { resolveSendCapabilities } from '../providers/model-capabilities';
import { favoriteReasoningLevel, saveReasoningFavorite } from '../models/reasoning-favorite';
import { wrapReasoningChoiceWithFavorite } from './reasoning-favorite-button';
import { iconHtml } from './icon';
import type { ReasoningEffortOption } from '../types';
import '../styles/model-routing-form.css';

interface LaunchPickerOptions {
  reasoning: () => ReasoningEffortOption | undefined;
  onReasoning: (value?: ReasoningEffortOption) => void;
  onClose: () => void;
}

let closePicker: (() => void) | undefined;
/** A dispatch override is local; changing it never remembers a chat preference. */
export function openLaunchModelPicker(anchor: HTMLElement, value: string, onPick: (value: string) => void, options?: LaunchPickerOptions): void {
  if (!anchor.isConnected) return;
  closePicker?.();
  const abort = new AbortController();
  const host = document.createElement('div');
  const select = document.createElement('select');
  select.setAttribute('aria-label', 'Model for new chats');
  select.hidden = true;
  host.append(select);
  document.body.append(host);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    abort.abort();
    unmountAuxiliaryModelSelectCombobox(select);
    host.remove();
    closePicker = undefined;
    options?.onClose();
    if (anchor.isConnected) anchor.focus();
  };
  closePicker = close;
  const fail = async (error: unknown) => {
    if (abort.signal.aborted) return;
    close();
    const { showToast } = await import('./toast');
    showToast(error instanceof Error ? error.message : String(error), 'error');
  };
  try {
    const inherit = `Use last selected chat model · ${launchModelLabel('')}`;
    fillModelChoices(select, [], '', inherit);
    mountAuxiliaryModelSelectCombobox(select, {
      searchable: true, anchor, onClose: close, keepOpenOnPick: !!options,
      showReasoningDefault: !options,
    });
    const trigger = host.querySelector<HTMLButtonElement>('.model-select-trigger')!;
    // Only the shared menu is visible; the original issue control remains its anchor.
    trigger.hidden = true;
    trigger.style.display = 'none';
    const panel = host.querySelector<HTMLElement>('.auxiliary-model-popover')!;
    const menu = panel.querySelector<HTMLElement>('.model-select-menu')!;
    // Copy the chat catalog, not its current selection or ungrouped status rows.
    // Populate after mounting so the hidden trigger doesn't render the full list twice.
    const groups = document.querySelectorAll<HTMLOptGroupElement>('#modelSelect > optgroup');
    for (const group of groups) select.append(group.cloneNode(true));
    select.value = value;
    // A missing override also needs discovery, which supplies the unavailable fallback.
    const loading = select.options.length === 1 || select.value !== value;
    if (loading) menu.setAttribute('aria-busy', 'true');
    let selected = value;
    if (options) {
      // Same surface as the chat model picker: graphite sheet with a reasoning column.
      panel.classList.add('composer-model-menu', 'composer-model-menu--code', 'launch-model-picker');
      panel.querySelector('.model-select-host-filter')?.classList.add('composer-model-menu__filter');
    }
    const reasoning = document.createElement('div');
    reasoning.className = 'composer-model-reasoning';
    const renderReasoning = () => {
      if (!options) return;
      const binding = decodeModelSelectKey(selected) ?? readDefaultModelBinding();
      const caps = binding.providerId ? resolveSendCapabilities(binding.providerId, binding.modelId) : undefined;
      const levels = getComposerReasoningLevelOptions(caps?.reasoningAllowedOptions ?? []);
      const toggle = modelShowsComposerBrainToggle(caps);
      reasoning.replaceChildren();
      reasoning.hidden = binding.providerId === 'minnow-router' || (!levels.length && !toggle);
      if (reasoning.hidden) return;
      const heading = document.createElement('div');
      heading.className = 'composer-model-reasoning__heading';
      heading.textContent = 'Reasoning';
      const buttons = document.createElement('div');
      buttons.className = 'composer-model-reasoning__choices';
      buttons.setAttribute('role', 'group');
      buttons.setAttribute('aria-label', 'Reasoning for new chat');
      const values: Array<ReasoningEffortOption | undefined> = [undefined, ...(toggle ? ['off' as const] : []), ...(levels.length ? levels : ['on' as const])];
      const favorite = levels.length ? favoriteReasoningLevel(binding.providerId, binding.modelId) : undefined;
      const favoriteLabel = favorite ? formatReasoningEffortLabel(favorite) : '';
      const markSelected = (button: HTMLButtonElement, selected: boolean) => {
        button.setAttribute('aria-pressed', String(selected));
        button.querySelector('.icon-svg')?.remove();
        if (selected) button.insertAdjacentHTML('beforeend', iconHtml('check'));
      };
      for (const effort of values) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'composer-model-reasoning__choice';
        button.dataset.composerReasoning = effort ?? 'inherit';
        button.textContent = effort ? formatReasoningEffortLabel(effort) : favorite ? `Default (${favoriteLabel})` : 'Default';
        if (!effort && favorite) button.title = `Use your favorite: ${favoriteLabel}`;
        markSelected(button, options.reasoning() === effort);
        button.addEventListener('click', () => {
          options.onReasoning(effort);
          buttons.querySelectorAll<HTMLButtonElement>('.composer-model-reasoning__choice').forEach(item => markSelected(item, item === button));
        });
        const level = effort && levels.includes(effort) ? effort : null;
        const option = wrapReasoningChoiceWithFavorite(button, level, favorite);
        option.querySelector<HTMLButtonElement>('[data-reasoning-favorite]')?.addEventListener('click', (event) => {
          event.stopPropagation();
          const starLevel = level!;
          void saveReasoningFavorite(binding.providerId, binding.modelId, favorite === starLevel ? null : starLevel)
            .catch(async (error) => {
              const { showToast } = await import('./toast');
              showToast(`Could not save favorite reasoning: ${error instanceof Error ? error.message : String(error)}`, 'error');
            });
          renderReasoning();
          reasoning.querySelector<HTMLButtonElement>(`[data-reasoning-favorite="${starLevel}"]`)?.focus();
        });
        buttons.append(option);
      }
      reasoning.append(heading, buttons);
    };
    if (options) menu.after(reasoning);
    select.onchange = () => {
      selected = select.value;
      onPick(selected);
      if (options) renderReasoning();
      else close();
    };
    renderReasoning();
    trigger.click();
    if (loading) {
      void loadModelChoices(abort.signal).then(choices => {
        if (closed || !anchor.isConnected) { close(); return; }
        fillModelChoices(select, choices, selected, inherit);
        menu.removeAttribute('aria-busy');
        renderReasoning();
        syncAuxiliaryModelSelectCombobox(select);
      }).catch(fail);
    }
  } catch (error) {
    void fail(error);
  }
}
