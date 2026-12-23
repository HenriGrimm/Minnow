/**
 * Run with Minnow: one recommended model for this computer, downloaded and
 * served in one step; other models that fit wait behind a disclosure.
 */

import { fetchHardware } from '../../models/hardware-client';
import { modelProducerLogoSvg } from '../../providers/model-producer';
import { el, createStatusPill, renderStepHeader } from '../ui-helpers';
import {
  describeManagedDownload,
  listModelsForHardware,
  pickRecommendedModel,
  runManagedModelSetup,
  runExistingModelSetup,
  type ManagedSetupProgress,
} from '../managed-setup';
import type { DownloadPlan } from '../../models/engines';
import { formatBytes } from '../../lib/format-bytes.mjs';
import type { ModelFitResult, HardwareSnapshot } from '../../models/types';
import type { OnboardingStep } from '../types';
import { recordStepProgress } from '../state-core';
import { mountManagedStorage } from '../managed-storage';
import { encodeModelSelectKey } from '../../lib/model-select-key';
import { persistDefaultModelValue } from '../../ui/default-model';

const FIT_BADGE_CLASS: Record<string, string> = {
  perfect: 'mn-onboarding-fit-badge--perfect',
  good: 'mn-onboarding-fit-badge--good',
  marginal: 'mn-onboarding-fit-badge--marginal',
  too_tight: 'mn-onboarding-fit-badge--tight',
};

let recommended: ModelFitResult | null = null;
let selectedModel: ModelFitResult | null = null;
let availableModels: ModelFitResult[] = [];
let hardware: HardwareSnapshot | null = null;
let setupDone = false;
let setupError = '';
let activeProgress: ManagedSetupProgress | null = null;
let installing = false;
/** What each model's download adds up to, once worked out. */
const plans = new Map<string, DownloadPlan | null>();

function formatHardware(hw: HardwareSnapshot): string {
  if (hw.unifiedMemory) return `${hw.cpuName} · ${hw.totalRamGb} GB unified memory`;
  const gpu = hw.gpuName ? `${hw.gpuName} · ${hw.gpuVramGb ?? '?'} GB VRAM` : 'CPU only';
  return `${hw.cpuName} · ${hw.totalRamGb} GB RAM · ${gpu}`;
}

function shortModelName(name: string): string {
  return name.includes('/') ? (name.split('/').pop() ?? name) : name;
}

function formatModelMeta(row: ModelFitResult): string {
  return `${row.params_b}B · ${row.quant} · ${row.size_gb} GB · ~${row.speed_tps} tok/s`;
}

function formatDownloadSize(row: ModelFitResult): string {
  return `${Math.round(row.size_gb * 10) / 10} GB`;
}

function sameModel(a: ModelFitResult | null, b: ModelFitResult | null): boolean {
  return Boolean(a && b && a.name === b.name && a.quant === b.quant);
}

function fits(row: ModelFitResult): boolean {
  return row.fit_level !== 'too_tight';
}

function renderProgressBar(host: HTMLElement, percent: number): void {
  let track = host.querySelector<HTMLElement>('.mn-onboarding-progress-track');
  if (!track) {
    track = el('div', 'mn-onboarding-progress-track');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', 'Model download progress');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.appendChild(el('div', 'mn-onboarding-progress-fill'));
    host.replaceChildren(track);
  }
  const value = Math.min(100, Math.max(0, percent));
  track.style.setProperty('--mn-progress', String(value / 100));
  track.setAttribute('aria-valuenow', String(value));
}

function modelRowKey(row: ModelFitResult): string {
  return `${row.name}\0${row.quant}`;
}

function modelNameLine(row: ModelFitResult): HTMLElement {
  const nameLine = el('div', 'mn-onboarding-model-row__name-line');
  const logoSvg = modelProducerLogoSvg(row.name);
  if (logoSvg) {
    const logo = document.createElement('span');
    logo.className = 'model-producer-logo';
    logo.setAttribute('aria-hidden', 'true');
    logo.innerHTML = logoSvg;
    nameLine.appendChild(logo);
  }
  nameLine.appendChild(el('span', 'mn-onboarding-model-row__name', shortModelName(row.name)));
  return nameLine;
}

function fitBadge(row: ModelFitResult): HTMLElement {
  return el('span', `mn-onboarding-fit-badge ${FIT_BADGE_CLASS[row.fit_level] ?? ''}`, row.fit_level.replace('_', ' '));
}

/** Toggle selection styling without rebuilding rows (keeps list scroll position). */
function syncModelRowSelection(list: HTMLElement): void {
  const key = selectedModel ? modelRowKey(selectedModel) : '';
  list.querySelectorAll<HTMLButtonElement>('.mn-onboarding-model-row').forEach((button) => {
    const selected = button.dataset.modelKey === key;
    button.classList.toggle('is-selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
}

function renderModelRows(
  list: HTMLElement,
  models: ModelFitResult[],
  onSelect: (row: ModelFitResult) => void,
): void {
  list.replaceChildren();
  if (!models.length) {
    list.appendChild(el('p', 'mn-onboarding-muted', 'No models matched this filter.'));
    return;
  }
  for (const row of models) {
    const button = el('button', 'mn-onboarding-model-row');
    button.type = 'button';
    button.dataset.modelKey = modelRowKey(row);
    const main = el('div', 'mn-onboarding-managed-model-row__main');
    main.append(modelNameLine(row), el('span', 'mn-onboarding-managed-model-row__meta', formatModelMeta(row)));
    const badges = el('span', 'mn-onboarding-model-row__badges');
    badges.appendChild(fitBadge(row));
    if (sameModel(recommended, row)) badges.appendChild(el('span', 'mn-onboarding-chip', 'recommended'));
    button.append(main, badges);
    button.addEventListener('click', () => onSelect(row));
    list.appendChild(button);
  }
  syncModelRowSelection(list);
}

export const providerManagedStep: OnboardingStep = {
  id: 'provider-managed',
  title: 'Run with Minnow',
  canSkip: true,
  isApplicable(ctx) {
    return ctx.providerPath === 'managed';
  },
  render(container, ctx, actions) {
    let active = true;
    if (!installing) {
      setupDone = Boolean(ctx.state.steps['provider-managed']?.done && ctx.providerId && ctx.modelId);
      setupError = '';
      activeProgress = setupDone ? { phase: 'done', percent: 100, message: 'Your model is ready.' } : null;
    }
    container.innerHTML = '';
    container.className = 'mn-onboarding-step';
    renderStepHeader(container, providerManagedStep, actions.stepIndex, actions.totalSteps);

    if (!ctx.serverAvailable) {
      container.appendChild(el('p', 'mn-onboarding-notice',
        'Downloading a model needs Minnow’s local server. Choose another option, or set up later.'));
      actions.setPrimaryEnabled(true);
      actions.setPrimaryLabel('Continue');
      return;
    }

    container.appendChild(el('p', 'mn-onboarding-step-desc',
      'Minnow downloads a model that fits this computer and runs it for you.'));

    const hwLine = el('p', 'mn-onboarding-hardware-line', 'Scanning hardware…');
    const hwCard = el('div', 'mn-onboarding-info-card');
    hwCard.appendChild(hwLine);
    container.appendChild(hwCard);

    // The one recommendation, or the model picked below in its place.
    const card = el('section', 'mn-onboarding-recommend-card hidden');
    const cardLabel = el('p', 'mn-onboarding-step-eyebrow', 'Recommended for this computer');
    const cardModel = el('div', 'mn-onboarding-recommend-body');
    const downloadBtn = el('button', 'mn-onboarding-primary-btn', 'Download and start');
    downloadBtn.type = 'button';
    card.append(cardLabel, cardModel, downloadBtn);
    container.appendChild(card);

    const picker = el('details', 'mn-onboarding-managed-picker hidden');
    picker.appendChild(el('summary', undefined, 'Choose a different model'));
    picker.appendChild(el('p', 'mn-onboarding-muted', 'Models that fit this computer, best first.'));
    const search = el('input', 'mn-onboarding-field');
    search.type = 'search';
    search.placeholder = 'Filter models';
    search.setAttribute('aria-label', 'Filter models');
    search.hidden = true;
    const modelList = el('div', 'mn-onboarding-model-list');
    picker.append(search, modelList);
    container.appendChild(picker);

    const statusRow = el('div', 'mn-onboarding-status-row');
    const statusPill = createStatusPill('pending', 'Working…');
    statusRow.appendChild(statusPill);
    statusRow.hidden = true;
    container.appendChild(statusRow);

    const progressHost = el('div', 'mn-onboarding-managed-progress hidden');
    const progressLabel = el('p', 'mn-onboarding-muted', '');
    const progressBarHost = el('div', 'mn-onboarding-managed-progress__bar');
    progressHost.append(progressLabel, progressBarHost);
    container.appendChild(progressHost);

    const storage = mountManagedStorage(container, async (model) => {
      if (installing) return;
      installing = true;
      setupDone = false;
      setupError = '';
      refreshUi();
      const result = await runExistingModelSetup(model, (progress) => {
        activeProgress = progress;
        refreshUi();
      });
      installing = false;
      setupDone = result.ok;
      setupError = result.error || '';
      if (active && result.ok) {
        ctx.providerId = result.providerId ?? null;
        ctx.modelId = result.modelId ?? null;
        actions.patchContext({ providerId: ctx.providerId, modelId: ctx.modelId });
      }
      refreshUi();
    });

    const paintCard = () => {
      card.classList.toggle('hidden', !selectedModel);
      if (!selectedModel) return;
      cardLabel.textContent = sameModel(selectedModel, recommended) ? 'Recommended for this computer' : 'Your choice';
      const meta = el('span', 'mn-onboarding-managed-model-row__meta', formatModelMeta(selectedModel));
      const line = modelNameLine(selectedModel);
      line.appendChild(fitBadge(selectedModel));
      cardModel.replaceChildren(line, meta);
      const key = modelRowKey(selectedModel);
      const plan = plans.get(key);
      if (plan?.engine) {
        meta.textContent = `${selectedModel.params_b}B · ${selectedModel.quant}`;
        const parts = [
          plan.engine === 'splash' ? 'Splash' : 'llama.cpp',
          plan.modelBytes && `Model ${formatBytes(plan.modelBytes)}`,
          plan.assistantBytes && `Assistant ${formatBytes(plan.assistantBytes)}`,
          plan.runtimeBytes && `Runtime ~${formatBytes(plan.runtimeBytes)}`,
          plan.memoryBytes && `Memory ~${formatBytes(plan.memoryBytes)}`,
        ];
        cardModel.appendChild(el('span', 'mn-onboarding-managed-model-row__meta', parts.filter(Boolean).join(' · ')));
      } else if (plan?.reason) {
        cardModel.appendChild(el('span', 'mn-onboarding-muted', plan.reason));
      }
      downloadBtn.disabled = !plans.has(key) || Boolean(plan && !plan.engine);
      downloadBtn.textContent = `Download and start (${plan?.totalBytes ? formatBytes(plan.totalBytes) : formatDownloadSize(selectedModel)})`;
      if (!plans.has(key)) {
        void describeManagedDownload(selectedModel).then((next) => {
          plans.set(key, next);
          if (active) paintCard();
        });
      }
    };

    const selectModel = (row: ModelFitResult) => {
      if (installing || setupDone) return;
      selectedModel = row;
      syncModelRowSelection(modelList);
      paintCard();
    };

    const refreshPicker = async (filter = '') => {
      if (!hardware || !active) return;
      const rows = await listModelsForHardware(hardware, {
        limit: 50,
        fitOnly: true,
        search: filter.trim() || undefined,
      });
      if (!active) return;
      renderModelRows(modelList, rows.filter(fits), selectModel);
    };

    function refreshUi(): void {
      if (!active) return;
      storage.setBusy(installing || setupDone);
      if (hardware) hwLine.textContent = formatHardware(hardware);
      paintCard();
      downloadBtn.hidden = setupDone || installing;
      if (!selectedModel) downloadBtn.disabled = true;
      picker.classList.toggle('hidden', !hardware || availableModels.length < 2);
      search.disabled = installing || setupDone;
      modelList.querySelectorAll('button').forEach((btn) => {
        (btn as HTMLButtonElement).disabled = installing || setupDone;
      });
      // No status until there is work to report.
      statusRow.hidden = !activeProgress && !installing;
      if (activeProgress) {
        progressHost.classList.remove('hidden');
        progressLabel.textContent = activeProgress.message;
        renderProgressBar(progressBarHost, activeProgress.percent);
      }
      if (activeProgress?.phase === 'error' || (setupError && !installing)) {
        statusPill.className = 'mn-onboarding-status mn-onboarding-status--err';
        statusPill.textContent = activeProgress?.error || setupError || 'Failed';
      } else if (setupDone || activeProgress?.phase === 'done') {
        statusPill.className = 'mn-onboarding-status mn-onboarding-status--ok';
        statusPill.textContent = 'Running';
      } else {
        statusPill.className = 'mn-onboarding-status mn-onboarding-status--pending';
        statusPill.textContent = 'Working…';
      }
      actions.setPrimaryEnabled(true);
      actions.setPrimaryLabel(setupDone ? 'Continue' : 'Skip for now');
    }

    search.addEventListener('input', () => void refreshPicker(search.value));

    void (async () => {
      try {
        hardware = await fetchHardware({ fresh: true });
        if (!active) return;
        const pick = await pickRecommendedModel(hardware);
        if (!active) return;
        recommended = pick && fits(pick) ? pick : null;
        availableModels = (await listModelsForHardware(hardware, { limit: 50, fitOnly: true })).filter(fits);
        if (!active) return;
        // Coming back to the step keeps an earlier pick that still fits.
        const kept = availableModels.find((row) => sameModel(row, selectedModel));
        selectedModel = kept ?? recommended ?? availableModels[0] ?? null;
        if (!selectedModel) {
          hwCard.appendChild(el('p', 'mn-onboarding-muted',
            'No model in the catalog fits this computer. Use a model you already have, or choose another option.'));
        }
        search.hidden = availableModels.length <= 8;
        renderModelRows(modelList, availableModels, selectModel);
      } catch (err) {
        setupError = err instanceof Error ? err.message : 'Hardware scan failed';
        hwLine.textContent = setupError;
      }
      refreshUi();
    })();

    downloadBtn.addEventListener('click', () => {
      if (installing || setupDone || !selectedModel) return;
      installing = true;
      setupError = '';
      activeProgress = null;
      refreshUi();
      void runManagedModelSetup(
        (progress) => {
          activeProgress = progress;
          if (progress.phase === 'done') {
            setupDone = true;
            installing = false;
          }
          if (progress.phase === 'error') {
            setupError = progress.error || progress.message;
            installing = false;
          }
          refreshUi();
        },
        { model: selectedModel, plan: plans.get(modelRowKey(selectedModel)) },
      ).then((result) => {
        if (active && result.ok && result.providerId) {
          setupDone = true;
          ctx.providerId = result.providerId;
          ctx.modelId = result.modelId ?? null;
          actions.patchContext({ providerId: result.providerId, modelId: result.modelId ?? null });
        } else if (!result.ok) {
          setupError = result.error || 'Setup failed';
        }
        installing = false;
        refreshUi();
      });
    });

    actions.setPrimaryLabel('Continue');
    actions.setPrimaryEnabled(setupDone);
    refreshUi();
    return () => { active = false; storage.destroy(); };
  },

  async commit(ctx) {
    if (setupDone && ctx.providerId && ctx.modelId) {
      await persistDefaultModelValue(encodeModelSelectKey(ctx.providerId, ctx.modelId));
    }
    ctx.state = recordStepProgress(ctx.state, 'provider-managed', {
      done: setupDone,
      skipped: !setupDone,
      data: {
        path: 'managed',
        providerId: ctx.providerId,
        modelId: ctx.modelId,
        recommended: recommended?.name ?? null,
        selected: selectedModel?.name ?? null,
      },
    });
  },
};

/** Reset module state when wizard reopens. */
export function resetManagedStepState(): void {
  plans.clear();
  recommended = null;
  selectedModel = null;
  availableModels = [];
  hardware = null;
  setupDone = false;
  setupError = '';
  activeProgress = null;
  installing = false;
}
