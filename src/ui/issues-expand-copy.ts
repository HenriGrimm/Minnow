/**
 * What the Expand buttons say, and which model they will use.
 *
 * "Expand" alone did not say that a model rewrites the draft, which model, or
 * where to choose one; with none set, the user only found out from an error.
 * The new-issue form and the capture popover share this copy, and both show
 * the model up front and disable the buttons when there is none.
 *
 * Kept light: the model lookup lazy-loads the generations client.
 */

import '../styles/issues-expand-model.css';

export const EXPAND_WITH_AI_LABEL = 'Expand with AI';
export const EXPAND_WITH_AI_TITLE =
  'Uses your Utility tasks model to rewrite the title and fill in the description, type, labels and priority. Review it before you create the issue.';
export const CREATE_AND_EXPAND_LABEL = 'Create and expand with AI';
export const CREATE_AND_EXPAND_TITLE =
  'Creates the issue now. The Utility tasks model then rewrites its title and description in the background.';
export const CAPTURE_AND_EXPAND_LABEL = 'Capture and expand with AI';
export const CAPTURE_AND_EXPAND_TITLE =
  'Captures the issue now. The Utility tasks model then rewrites its title and description in the background.';
/** The popover's quick form expands first, then creates. */
export const EXPAND_THEN_CREATE_TITLE =
  'The Utility tasks model writes the title, description, type, labels and priority, then the issue is created.';
export const EXPAND_NEEDS_MODEL =
  'Expand needs a model. Choose one in Settings → Model routing → Utility tasks';

export function expandModelLine(label: string, unsavedDraft: boolean): string {
  return unsavedDraft ? `AI: ${label}. Nothing is saved until you create the issue.` : `AI: ${label}.`;
}

export interface IssueExpandModel {
  label: string;
}

let modelForTests: (() => Promise<IssueExpandModel | null>) | null = null;

/** Replace the model lookup in unit tests; null restores the real one. */
export function setIssueExpandModelForTests(lookup: (() => Promise<IssueExpandModel | null>) | null): void {
  modelForTests = lookup;
}

/**
 * The model Expand will use: null when none is set, undefined when the lookup
 * failed (then the buttons stay as they are and a failed expand says why).
 */
export async function loadIssueExpandModel(): Promise<IssueExpandModel | null | undefined> {
  try {
    if (modelForTests) return await modelForTests();
    const { describeIssueExpandModel } = await import('./issues-expand-client');
    return await describeIssueExpandModel();
  } catch {
    return undefined;
  }
}

function openModelRouting(): void {
  void import('./settings-page').then((settings) => settings.openSettings('model-routing'));
}

/**
 * Paint the muted AI line under the Expand buttons and enable or disable them.
 * `busy` buttons (an expansion in flight) are left alone.
 */
export function paintIssueExpandModel(
  line: HTMLElement,
  buttons: Array<HTMLButtonElement | null | undefined>,
  model: IssueExpandModel | null | undefined,
  options: { unsavedDraft: boolean },
): void {
  line.replaceChildren();
  line.hidden = model === undefined;
  if (model === undefined) return;
  line.classList.toggle('is-missing', !model);
  for (const button of buttons) {
    if (!button || button.getAttribute('aria-busy') === 'true') continue;
    button.disabled = !model;
    if (model) button.removeAttribute('aria-describedby');
    else if (line.id) button.setAttribute('aria-describedby', line.id);
  }
  if (model) {
    line.textContent = expandModelLine(model.label, options.unsavedDraft);
    return;
  }
  const text = document.createElement('span');
  text.textContent = EXPAND_NEEDS_MODEL;
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'mn-expand-model__open';
  open.textContent = 'Open settings';
  open.addEventListener('click', openModelRouting);
  line.append(text, ' ', open);
}
