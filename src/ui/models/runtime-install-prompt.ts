import '../../styles/models-page.css';
import { ENGINE_LABELS } from '../../models/engine-ids.mjs';
import {
  approvalFor,
  cancelEngineSetup,
  notifyEnginesChanged,
  resolveModelEngine,
  setUpModelEngine,
  subscribeEngineSetup,
  type EnginePart,
  type EngineResolution,
  type LocalEngine,
} from '../../models/engines';
import type { LibraryModel } from '../../models/library';
import { markPreviewOccluder } from '../preview-occlusion';
import { el, formatBytes, textButton } from './dom';
import { costList } from './engine-cost';

/** Models whose owner chose to keep the engine they have. Asked once, then left alone. */
const DECLINED_KEY = 'minnow.models.splashDeclined.v1';

function declinedModels(): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(DECLINED_KEY) ?? '[]') as unknown;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function rememberDeclined(id: string): void {
  try {
    localStorage.setItem(DECLINED_KEY, JSON.stringify([...new Set([...declinedModels(), id])].slice(-200)));
  } catch {
  }
}

interface SetupDialog {
  title: string;
  body: string[];
  parts?: EnginePart[];
  primary: { label: string; run: () => Promise<EngineResolution | null> | null };
  /** A way to use the model without the download. */
  secondary?: { label: string; run?: () => Promise<EngineResolution | null> };
  /** The model whose setup job reports progress and can be cancelled. */
  modelId: string;
}

type Outcome = { choice: 'primary' | 'secondary'; result: EngineResolution | null } | { choice: 'cancel' };

let dialogSeq = 0;

function openSetupDialog(spec: SetupDialog): Promise<Outcome> {
  return new Promise((resolve) => {
    const titleId = `modelsRuntimeInstallTitle${(dialogSeq += 1)}`;
    // Setup can open above onboarding or an already open load-settings popover.
    const dialog = el('dialog', 'models-dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', titleId);
    const title = el('h2', 'models-dialog__title', spec.title);
    title.id = titleId;
    const body = el('div', 'models-dialog__body');
    for (const line of spec.body) body.appendChild(el('p', 'models-muted', line));
    if (spec.parts?.length) {
      const total = spec.parts.reduce((sum, part) => sum + (part.bytes ?? 0), 0);
      body.appendChild(costList([
        ...spec.parts.map((part) => ({ label: part.label, value: part.bytes ? formatBytes(part.bytes) : 'Size unknown' })),
        ...(spec.parts.length > 1 && spec.parts.every((part) => part.bytes) ? [{ label: 'Total download', value: formatBytes(total), total: true }] : []),
      ]));
    }

    const progress = el('div', 'models-dialog__progress hidden');
    const bar = el('div', 'models-progress');
    const fill = el('div', 'models-progress__fill');
    bar.appendChild(fill);
    const label = el('p', 'models-dialog__progress-label', '');
    label.setAttribute('role', 'status');
    progress.append(bar, label);

    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let busy = false;
    let unsubscribe: (() => void) | null = null;
    const finish = (outcome: Outcome): void => {
      unsubscribe?.();
      dialog.close();
      dialog.remove();
      opener?.focus?.({ preventScroll: true });
      resolve(outcome);
    };
    const cancel = (): void => {
      if (busy) void cancelEngineSetup(spec.modelId).catch(() => undefined);
      else finish({ choice: 'cancel' });
    };
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      if (!busy) finish({ choice: 'cancel' });
    });

    const run = (choice: 'primary' | 'secondary', task: () => Promise<EngineResolution | null> | null): void => {
      const pending = task();
      if (!pending) { finish({ choice, result: null }); return; }
      busy = true;
      primary.disabled = true;
      if (secondary) secondary.disabled = true;
      progress.classList.remove('hidden');
      fill.style.setProperty('--progress', '1');
      fill.classList.add('is-indeterminate');
      label.textContent = 'Starting…';
      unsubscribe ??= subscribeEngineSetup((job) => {
        if (job.id !== spec.modelId || job.phase !== 'running') return;
        const share = job.totalBytes > 0 && job.receivedBytes > 0 ? job.receivedBytes / job.totalBytes : 0;
        fill.classList.toggle('is-indeterminate', !share);
        fill.style.setProperty('--progress', String(share ? Math.min(1, share) : 1));
        label.textContent = share ? `${job.message} · ${formatBytes(job.receivedBytes)} of ${formatBytes(job.totalBytes)}` : job.message;
      });
      pending.then((result) => finish({ choice, result }), (err: unknown) => {
        busy = false;
        label.textContent = err instanceof Error ? err.message : 'Setup failed. Try again.';
        fill.classList.remove('is-indeterminate');
        fill.style.setProperty('--progress', '0');
        primary.disabled = false;
        primary.textContent = 'Try again';
        if (secondary) secondary.disabled = false;
      });
    };

    const actions = el('div', 'models-dialog__actions');
    const primary = textButton(spec.primary.label, () => run('primary', spec.primary.run), 'primary');
    const secondary = spec.secondary
      ? textButton(spec.secondary.label, () => run('secondary', spec.secondary?.run ?? (() => null)))
      : null;
    actions.append(textButton('Cancel', cancel), ...(secondary ? [secondary] : []), primary);
    dialog.append(title, body, progress, actions);
    document.body.appendChild(dialog);
    markPreviewOccluder(dialog, 'dialog');
    dialog.showModal();
    primary.focus();
  });
}

function openModelsSection(section: 'engine' | 'recommend'): void {
  void import('../models-page').then((m) => m.openModels(section));
}

const setUp = (model: LibraryModel, parts: EnginePart[], engine?: LocalEngine) =>
  () => setUpModelEngine(model.id, approvalFor(parts), engine);

/** Nothing here can run the model with the engine that was asked for. Say why, and what would. */
async function explainUnsupported(model: LibraryModel, resolution: EngineResolution): Promise<boolean> {
  const other = resolution.alternative;
  const outcome = await openSetupDialog({
    modelId: model.id,
    title: `${model.name} cannot load`,
    body: [resolution.reason, ...(other ? [`${ENGINE_LABELS[other.engine]} can run it.`] : [])],
    primary: { label: other ? 'Change engine' : 'Browse models', run: () => null },
  });
  if (outcome.choice === 'primary') {
    if (other) void import('./inspector').then((m) => m.showModelInInspector(model.id, 'load'));
    else openModelsSection('recommend');
  }
  return false;
}

/** Ask for one round of downloads. The answer is what the model resolves to afterwards. */
async function askForSetup(model: LibraryModel, resolution: EngineResolution): Promise<EngineResolution | 'use-other' | null> {
  const engine = resolution.engine!;
  if (!resolution.missing.length) {
    // A custom llama.cpp build that is not built yet. Installing something else would not be what was chosen.
    const outcome = await openSetupDialog({
      modelId: model.id, title: `${ENGINE_LABELS[engine]} is not ready`, body: [resolution.reason],
      primary: { label: 'Open Engine settings', run: () => null },
    });
    if (outcome.choice === 'primary') openModelsSection('engine');
    return null;
  }
  const other = resolution.requested === 'auto' ? resolution.alternative : null;
  const body = engine === 'splash'
    ? [resolution.code === 'splash_damaged'
        ? 'The Splash runtime was damaged and has to be downloaded again.'
        : 'Splash runs compatible models directly on this Mac. Your model file stays as it is.']
    : engine === 'mlx-lm'
      ? [`${resolution.splash.state === 'unsupported' && resolution.splash.reason ? `${resolution.splash.reason} ` : ''}The MLX runtime can run it. Minnow installs and manages it for you.`]
      : ['This model runs with llama.cpp. Minnow installs and manages it for you.'];
  const outcome = await openSetupDialog({
    modelId: model.id,
    title: engine === 'splash' ? 'Get this model ready' : `Install the ${ENGINE_LABELS[engine]} runtime`,
    body,
    parts: resolution.missing,
    primary: { label: 'Download and load', run: setUp(model, resolution.missing) },
    ...(other ? {
      secondary: {
        label: other.ready ? `Use ${ENGINE_LABELS[other.engine]}` : `Install ${ENGINE_LABELS[other.engine]}`,
        ...(other.ready ? {} : { run: () => setUpModelEngine(model.id, [other.engine], other.engine) }),
      },
    } : {}),
  });
  if (outcome.choice === 'cancel') return null;
  notifyEnginesChanged();
  if (outcome.choice === 'secondary') {
    rememberDeclined(model.id);
    return 'use-other';
  }
  return outcome.result;
}

/** Another engine is installed and works, and Splash would be faster. Offer it once per model. */
async function offerSplash(model: LibraryModel, resolution: EngineResolution): Promise<boolean> {
  const { offer } = resolution;
  const outcome = await openSetupDialog({
    modelId: model.id,
    title: 'Run this model faster?',
    body: [`Splash ${offer!.verified ? 'supports' : 'should support'} this model and can speed up replies. ${ENGINE_LABELS[resolution.engine!]} works without another download.`],
    parts: offer!.missing,
    primary: { label: 'Download and load', run: setUp(model, offer!.missing) },
    secondary: { label: `Use ${ENGINE_LABELS[resolution.engine!]}` },
  });
  if (outcome.choice === 'cancel') return false;
  if (outcome.choice === 'secondary') rememberDeclined(model.id);
  else {
    notifyEnginesChanged();
    if (outcome.result && !outcome.result.ready) {
      const next = await askForSetup(model, outcome.result);
      return next === 'use-other' || Boolean(next?.ready);
    }
  }
  return true;
}

/** Make sure whatever engine runs this row is installed, asking before any download. */
export async function ensureRuntimeForModel(model: LibraryModel): Promise<boolean> {
  if (model.source === 'ollama') return true;
  let resolution = await resolveModelEngine(model.id);
  const declined = declinedModels().includes(model.id);
  if (resolution.ready && resolution.requested === 'auto' && resolution.offer?.missing.length && !declined) {
    return offerSplash(model, resolution);
  }
  // Each round installs what was shown. Installing Splash can turn up an assistant, or a refusal.
  for (let round = 0; round < 4; round += 1) {
    if (!resolution.engine) return explainUnsupported(model, resolution);
    if (resolution.ready) return true;
    if (declined && resolution.requested === 'auto' && resolution.alternative?.ready) return true;
    const next = await askForSetup(model, resolution);
    if (next === 'use-other') return true;
    if (!next) return false;
    resolution = next;
  }
  return resolution.ready;
}
