import { fetchHubFiles, fetchHubGgufFacts, type HubFile, type ModelDownloadFormat } from '../../models/api-client';
import { fetchDownloadPlan, type DownloadPlan } from '../../models/engines';
import { ENGINE_LABELS } from '../../models/engine-ids.mjs';
import { discoverFit, formatDiscoverMemory, recommendDiscoverVariant } from '../../models/discover-fit';
import type { GgufGeometryFacts } from '../../models/serve-memory-estimate';
import type { HardwareSnapshot } from '../../models/types';
import { el, formatBytes, icon, textButton } from './dom';
import { costList, type CostRow } from './engine-cost';
import { downloadModel, getModelsState } from './store';
import { openDownloadedModels } from './discover-downloads';

export interface DiscoverSelection {
  repoId: string;
  name: string;
  reason?: string;
  params: number | null;
  arch?: string;
  maxContext?: number;
  format: ModelDownloadFormat;
  sizeBytes?: number | null;
  preferredFilename?: string;
  /** Header facts for one of the repo's GGUFs; scaled to each variant's size for the fit. */
  gguf?: GgufGeometryFacts | null;
}

function quantName(file: HubFile): string {
  return file.quant || file.filename.split('/').pop()!;
}

const compactFitLabels: Record<string, string> = {
  'Fits GPU memory': 'Fits GPU',
  'Fits unified memory': 'Fits unified',
  'Fits GPU + RAM': 'GPU + RAM',
  'Fits in RAM': 'Fits RAM',
  'Exceeds memory budget': 'Over budget',
};

/** Node reports every network failure as "fetch failed"; say what that means here. */
function downloadsError(err: unknown): string {
  if (!(err instanceof Error)) return 'Could not find repository downloads.';
  return /^fetch failed$/i.test(err.message)
    ? 'Could not reach Hugging Face. Check your connection, then try again.'
    : err.message;
}

export function createDiscoverInspector(
  host: HTMLElement,
  environment: () => { hardware: HardwareSnapshot | null; context: number },
  backToResults: () => void,
) {
  let selection: DiscoverSelection | null = null;
  let files: HubFile[] = [];
  let ggufFacts: GgufGeometryFacts | null = null;
  let chosenFilename = '';
  let showQuants = false;
  let loading = false;
  let error = '';
  let downloadError = '';
  /** What a download involves, by file. The engine, its parts and the memory it wants. */
  const plans = new Map<string, DownloadPlan | 'loading' | 'failed'>();
  const pendingRepos = new Set<string>();
  let controller: AbortController | null = null;
  let disposed = false;
  host.setAttribute('aria-label', 'Model details');

  const render = () => {
    const focused = document.activeElement;
    const focusKey = host.contains(focused) ? (focused as HTMLElement).dataset.discoverFocus : undefined;
    const scrollTop = host.scrollTop;
    const quantScroll = host.querySelector('.discover-quant-options')?.scrollTop ?? 0;
    host.replaceChildren();
    paint();
    host.scrollTop = scrollTop;
    const options = host.querySelector('.discover-quant-options');
    if (options) options.scrollTop = quantScroll;
    if (focusKey) {
      const replacement = [...host.querySelectorAll<HTMLElement>('[data-discover-focus]')]
        .find((node) => node.dataset.discoverFocus === focusKey && !node.matches(':disabled'));
      (replacement ?? host.querySelector<HTMLElement>('h3'))?.focus({ preventScroll: true });
    }
  };

  function paint(): void {
    if (!selection) {
      host.append(
        el('h3', undefined, 'Choose a model'),
        el('p', 'models-muted', 'Select a model to see its download and estimated memory fit.'),
      );
      return;
    }
    const model = selection;
    const back = textButton('Back to models', backToResults);
    back.classList.add('discover-inspector__back');
    back.dataset.discoverFocus = 'back';
    const heading = el('h3', undefined, model.name);
    heading.tabIndex = -1;
    heading.dataset.discoverFocus = 'heading';
    host.append(back, heading);
    if (model.reason) host.append(el('p', 'models-muted', model.reason));
    const link = el('a', 'discover-source', 'Model card on Hugging Face');
    link.href = `https://huggingface.co/${model.repoId}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.dataset.discoverFocus = 'source';
    host.append(link);
    if (loading) {
      const message = el('p', 'models-muted discover-file-status', 'Finding a download…');
      message.setAttribute('role', 'status');
      host.append(message);
      return;
    }
    if (error) {
      const message = el('p', 'discover-error discover-file-status', error);
      message.setAttribute('role', 'alert');
      const actions = el('div', 'discover-error-actions');
      actions.append(
        textButton('Try again', () => void select(model, true)),
        textButton(
          'Hugging Face settings',
          () => void import('../models-page').then((m) => m.openModels('settings')),
        ),
      );
      host.append(message, actions);
      return;
    }
    if (model.format === 'gguf' && !files.length) {
      host.append(el('p', 'models-muted discover-file-status', 'No GGUF model weights found in this repository.'));
      return;
    }

    const env = environment();
    const variants = files.map((file) => ({
      file,
      fit: discoverFit({ ...env, ...model, sizeBytes: file.sizeBytes, projectorSizeBytes: file.projectorSizeBytes, gguf: ggufFacts }),
    }));
    const suggested = recommendDiscoverVariant(variants, model.preferredFilename);
    let variant = variants.find(({ file }) => file.filename === chosenFilename) ?? suggested;
    const summary = el('section', 'discover-variant-summary');
    summary.setAttribute('aria-label', 'Download options');
    host.append(summary);
    const paintDownload = () => {
      summary.replaceChildren();
      if (model.format === 'mlx') {
        summary.append(el('h4', undefined, 'MLX snapshot'));
      } else if (variant) {
        const { file, fit } = variant;
        const heading = el('h4', undefined, variant === suggested && fit.fits ? 'Recommended download' : 'Selected download');
        const identity = el('div', 'discover-variant-summary__file');
        const quant = el('strong', undefined, quantName(file));
        quant.title = file.filename;
        identity.append(quant, el('span', 'models-muted', file.sizeBytes ? `${formatBytes(file.sizeBytes)} download` : 'Download size unknown'));
        const status = el('div', 'discover-variant-summary__fit');
        const badge = el('span', `discover-fit discover-fit--${fit.tone}`);
        if (fit.fits) badge.append(icon('check'));
        badge.append(fit.label);
        status.append(badge);
        // Splash plans memory its own way. Its figure is in the list below.
        const plan = plans.get(file.filename);
        const splash = typeof plan === 'object' && plan.engine === 'splash';
        if (fit.memoryGb !== null && !splash) status.append(el('span', 'models-muted', `${formatDiscoverMemory(fit)} at ${env.context.toLocaleString()} tokens`));
        status.title = fit.detail;
        summary.append(heading, identity, status);
        if (fit.label === 'Context too long') summary.append(el('p', 'models-muted', fit.detail));
        if (fit.label === 'Fits in RAM' && env.hardware?.hasGpu) {
          summary.append(el('p', 'models-muted', 'Running from RAM can be slower.'));
        }
      } else {
        summary.append(el('p', 'models-muted', 'No complete download is available.'));
        return;
      }
      appendDownload(summary, model, variant?.file);
    };
    paintDownload();

    if (variants.length > 1 || variants.some(({ file }) => file.error)) {
      const options = el('div', 'discover-quant-options');
      options.id = 'discover-quant-options';
      const toggle = textButton('', () => {
        showQuants = !showQuants;
        paintOptions();
      });
      toggle.classList.add('discover-quant-toggle');
      toggle.dataset.discoverFocus = 'quants';
      toggle.setAttribute('aria-controls', options.id);
      const paintOptions = () => {
        toggle.setAttribute('aria-expanded', String(showQuants));
        toggle.replaceChildren(icon(showQuants ? 'angle-small-up' : 'angle-small-down'), showQuants ? 'Hide quants' : 'Show all quants');
        options.hidden = !showQuants;
        options.replaceChildren();
        if (!showQuants) return;
        const fieldset = el('fieldset', 'discover-files');
        fieldset.setAttribute('aria-label', 'Quantizations');
        const quantCounts = new Map<string, number>();
        for (const { file } of variants) quantCounts.set(file.quant, (quantCounts.get(file.quant) ?? 0) + 1);
        for (const row of variants) {
          const { file, fit } = row;
          const label = el('label', 'discover-file');
          label.title = file.error ?? `${file.filename}\n${fit.detail}`;
          const radio = el('input');
          radio.type = 'radio';
          radio.name = 'discover-gguf-file';
          radio.value = file.filename;
          radio.dataset.discoverFocus = `file:${file.filename}`;
          radio.checked = variant === row;
          radio.disabled = Boolean(file.error) || pendingRepos.has(model.repoId);
          radio.addEventListener('change', () => {
            chosenFilename = file.filename;
            variant = row;
            downloadError = '';
            paintDownload();
          });
          const copy = el('span', 'discover-file__copy');
          copy.append(el('strong', undefined, quantName(file)));
          if (file.quant && (quantCounts.get(file.quant) ?? 0) > 1) {
            copy.append(el('span', 'discover-file__name', file.filename));
          }
          const size = el('span', 'discover-file__size', file.sizeBytes ? formatBytes(file.sizeBytes) : 'Unknown size');
          const status = el('span', `discover-fit discover-fit--${file.error ? 'unknown' : fit.tone}`);
          if (!file.error && fit.fits) status.append(icon('check'));
          status.append(file.error ? 'Unavailable' : (compactFitLabels[fit.label] ?? fit.label));
          label.append(radio, copy, size, status);
          fieldset.append(label);
        }
        options.append(fieldset);
      };
      paintOptions();
      host.append(toggle, options);
    }
  }

  function appendDownload(summary: HTMLElement, model: DiscoverSelection, file?: HubFile): void {
    const exactInstalled = getModelsState().library.find((row) =>
      row.repoId === model.repoId && !row.incomplete && row.path &&
      (file ? row.path.replace(/\\/g, '/').endsWith(`/${file.filename}`) : model.format === 'mlx' && row.format === 'MLX'));
    const repair = exactInstalled?.source === 'downloaded' && file?.projector && !exactInstalled.hasProjector;
    if (exactInstalled) {
      const open = textButton('Open in My Models', openDownloadedModels, repair ? undefined : 'primary');
      open.dataset.discoverFocus = repair ? 'open-installed' : 'download';
      summary.append(open);
      if (!repair) return;
    }
    const plan = repair ? undefined : planFor(model, file);
    if (plan) appendPlan(summary, plan, Boolean(file?.sizeBytes));
    const active = getModelsState().downloads.find(
      (job) => job.repoId === model.repoId &&
        (model.format === 'mlx' || (job.repoFilePath ?? job.filename) === file?.filename) &&
        ['queued', 'running', 'paused', 'interrupted'].includes(job.status),
    );
    const pending = pendingRepos.has(model.repoId);
    const button = textButton(
      active ? (active.status === 'paused' ? 'Paused in downloads' : 'In download queue')
        : pending ? 'Adding to downloads…' : repair ? 'Download vision projector' : 'Download',
      () => {
        pendingRepos.add(model.repoId);
        downloadError = '';
        render();
        void downloadModel(model.repoId, file?.quant, {
          format: model.format,
          filename: file?.filename,
          sizeBytes: (typeof plan === 'object' ? plan.modelBytes : null) ?? file?.sizeBytes ?? model.sizeBytes ?? undefined,
          accelerate: typeof plan === 'object' && plan.engine === 'splash',
          quote: typeof plan === 'object' && plan.engine === 'splash' ? plan : undefined,
        }).catch((err: unknown) => {
          if (selection === model) {
            downloadError = err instanceof Error ? err.message : 'Could not queue download. Try again.';
          }
        }).finally(() => {
          pendingRepos.delete(model.repoId);
          if (!disposed && selection?.repoId === model.repoId) render();
        });
      },
      'primary',
    );
    // Wait for the plan, so nobody agrees to a size that then grows.
    button.disabled = pending || Boolean(active) || plan === 'loading' || (typeof plan === 'object' && !plan.engine);
    if (file && !repair && !button.disabled) button.setAttribute('aria-label', `Download ${quantName(file)}`);
    button.dataset.discoverFocus = 'download';
    summary.append(button);
    if (downloadError) {
      const feedback = el('p', 'discover-error', downloadError);
      feedback.setAttribute('role', 'alert');
      summary.append(feedback);
    }
    if (repair) {
      const size = file.projectorSizeBytes ? ` (${formatBytes(file.projectorSizeBytes)})` : '';
      summary.append(el('p', 'models-muted', `Only the projector${size} is missing. Reload the model after downloading it.`));
      return;
    }
    if (file?.projector) {
      summary.append(el('p', 'models-muted', `Includes the vision projector (${file.projector.split('/').pop()}).`));
    }
    if (file && file.files.length > 1) {
      summary.append(el('p', 'models-muted', `Includes all ${file.files.length} parts of this model.`));
    }
  }

  async function select(model: DiscoverSelection, focus = false): Promise<void> {
    controller?.abort();
    const request = new AbortController();
    controller = request;
    selection = model;
    files = [];
    ggufFacts = model.gguf ?? null;
    chosenFilename = '';
    showQuants = false;
    error = '';
    downloadError = '';
    plans.clear();
    loading = model.format === 'gguf';
    host.scrollTop = 0;
    render();
    if (focus) host.querySelector('h3')?.focus({ preventScroll: true });
    if (!loading) return;
    try {
      const result = await fetchHubFiles(model.repoId, request.signal);
      if (!request.signal.aborted) {
        files = result;
        if (!ggufFacts) void loadHeaderFacts(model, request);
      }
    } catch (err) {
      if (!request.signal.aborted) error = downloadsError(err);
    } finally {
      if (!request.signal.aborted) {
        loading = false;
        render();
      }
    }
  }

  function planFor(model: DiscoverSelection, file?: HubFile): DownloadPlan | 'loading' | 'failed' | undefined {
    const key = file?.filename ?? '';
    const known = plans.get(key);
    if (known) return known;
    const request = controller;
    if (!request) return undefined;
    plans.set(key, 'loading');
    void fetchDownloadPlan({ repoId: model.repoId, filename: file?.filename, format: model.format }, request.signal)
      .catch(() => 'failed' as const)
      .then((plan) => {
        if (request.signal.aborted || disposed || selection !== model) return;
        plans.set(key, plan);
        render();
      });
    return 'loading';
  }

  function appendPlan(summary: HTMLElement, plan: DownloadPlan | 'loading' | 'failed', sized: boolean): void {
    if (plan === 'loading') {
      const status = el('p', 'models-muted', 'Checking this computer…');
      status.setAttribute('role', 'status');
      summary.append(status);
      return;
    }
    if (plan === 'failed') {
      summary.append(el('p', 'models-muted', 'Could not check which engine runs this model. You can still download it.'));
      return;
    }
    if (!plan.engine) {
      summary.append(el('p', 'discover-error', plan.reason));
      return;
    }
    const accelerated = plan.engine === 'splash';
    const line = el('p', `discover-engine${accelerated ? ' is-accelerated' : ''}`);
    line.append(icon(accelerated ? 'bolt' : 'check'), accelerated ? 'Accelerated with Splash' : `Runs with ${ENGINE_LABELS[plan.engine]}`);
    line.title = plan.reason;
    summary.append(line);
    const rows: CostRow[] = [];
    if (plan.modelBytes) rows.push({ label: 'Model', value: formatBytes(plan.modelBytes) });
    if (plan.assistantBytes) rows.push({ label: 'Speed-up assistant', value: formatBytes(plan.assistantBytes) });
    if (plan.runtimeBytes) rows.push({ label: `${ENGINE_LABELS[plan.engine]} runtime`, value: `${accelerated ? '' : '~'}${formatBytes(plan.runtimeBytes)}` });
    if (plan.totalBytes && rows.length > 1) rows.push({ label: 'Total storage', value: formatBytes(plan.totalBytes), total: true });
    // For GGUF on llama.cpp the fit above uses the selected context and actual tensor geometry.
    const usePlanMemory = accelerated || !sized;
    if (plan.memoryBytes && usePlanMemory) rows.push({ label: 'Memory at 16K', value: `~${formatBytes(plan.memoryBytes)}` });
    // A GGUF's own size is already above. Repeat it only as part of a sum.
    const shown = !sized || rows.some((row) => row.total) ? rows : rows.filter((row) => row.label !== 'Model');
    if (shown.length) summary.append(costList(shown));
    if (plan.note) summary.append(el('p', 'models-muted', plan.note));
    if (plan.compatibility === 'expected') summary.append(el('p', 'models-muted', plan.reason));
    if (usePlanMemory && plan.fitsMemory === false) summary.append(el('p', 'discover-error', 'This model may need more memory than is available. Consider a smaller download.'));
    if (plan.freeBytes != null && plan.totalBytes != null && plan.totalBytes > plan.freeBytes) {
      summary.append(el('p', 'discover-error', `Only ${formatBytes(plan.freeBytes)} is free on this drive.`));
    }
  }

  /**
   * Reads one variant's GGUF header from Hugging Face, then repaints: the fit then knows which
   * bytes llama.cpp keeps in RAM and which are MoE experts. Every quant of a repo shares them.
   */
  async function loadHeaderFacts(model: DiscoverSelection, request: AbortController): Promise<void> {
    const ok = files.filter((file) => !file.error && /\.gguf$/i.test(file.filename));
    const probe = ok.find((file) => file.filename === model.preferredFilename)
      ?? ok.find((file) => file.quant === 'Q4_K_M')
      ?? ok[0];
    if (!probe) return;
    const facts = await fetchHubGgufFacts(model.repoId, probe.filename);
    if (!facts || request.signal.aborted || disposed || selection !== model) return;
    ggufFacts = facts;
    render();
  }

  render();
  return { select, refresh: render, dispose: () => { disposed = true; controller?.abort(); } };
}
