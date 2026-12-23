import type { EngineChoice } from '../../models/engine-ids.mjs';
import {
  fetchEngines,
  fetchSplashNotices,
  notifyEnginesChanged,
  runSplashAction,
  setDefaultEngine,
  type EnginesOverview,
  type SplashAction,
  type SplashStatus,
} from '../../models/engines';
import { appConfirm } from '../app-dialog';
import { setStatus } from '../status';
import { showToast } from '../toast';
import { chip, el, formatBytes, textButton, withButtonBusy } from './dom';

/** Models → Engine, top half: the engine for every model, and the Splash runtime. */

let overview: EnginesOverview | null = null;

const CHOICES: Record<EngineChoice, { label: string; desc: string }> = {
  auto: { label: 'Automatic', desc: 'Checks each model and chooses an engine for this computer.' },
  splash: { label: 'Splash', desc: 'Prefer Metal acceleration for compatible GGUF and MLX models.' },
  'llama-cpp': { label: 'llama.cpp', desc: 'Use llama.cpp for GGUF models.' },
  'mlx-lm': { label: 'MLX', desc: 'Use the optional MLX runtime for MLX models.' },
};

export async function loadEngineOverview(): Promise<void> {
  overview = await fetchEngines();
}

export function engineOverviewBlocks(): HTMLElement[] {
  if (!overview) return [];
  const choice = el('section', 'models-block');
  choice.id = 'modelsEngineDefault';
  const blocks = [choice];
  renderChoice(choice);
  if (overview.splash.supported) {
    const splash = el('section', 'models-block');
    splash.id = 'modelsEngineSplash';
    renderSplash(splash, overview.splash);
    blocks.push(splash);
  }
  return blocks;
}

function renderChoice(block: HTMLElement): void {
  const current = overview!;
  const list = el('div', 'models-engine-list');
  list.setAttribute('role', 'radiogroup');
  list.setAttribute('aria-label', 'Inference engine');
  const usable: EngineChoice[] = ['auto', ...current.engines.map((engine) => engine.id)];
  for (const id of usable) {
    const card = el('article', `models-engine${current.default === id ? ' is-active' : ''}`);
    const radio = el('input', 'models-engine__radio') as HTMLInputElement;
    radio.type = 'radio';
    radio.name = 'modelsDefaultEngine';
    radio.id = `modelsDefaultEngine-${id}`;
    radio.checked = current.default === id;
    radio.setAttribute('aria-describedby', `${radio.id}-desc`);
    radio.addEventListener('change', () => {
      void setDefaultEngine(id).then((next) => {
        overview = next;
        notifyEnginesChanged();
      }).catch((err: unknown) => {
        setStatus('err', err instanceof Error ? err.message : 'Could not change the engine');
      }).finally(() => {
        renderChoice(block);
        document.getElementById(`modelsDefaultEngine-${overview!.default}`)?.focus();
      });
    });
    const main = el('div', 'models-engine__main');
    const head = el('div', 'models-engine__head');
    const name = el('label', 'models-engine__name', CHOICES[id].label);
    name.htmlFor = radio.id;
    head.append(name);
    if (id === 'auto') head.append(chip('Recommended', 'fit-perfect'));
    else if (!current.engines.find((engine) => engine.id === id)?.installed) head.append(chip('Installs when needed', 'muted'));
    const desc = el('p', 'models-engine__desc', CHOICES[id].desc);
    desc.id = `${radio.id}-desc`;
    main.append(head, desc);
    card.append(radio, main);
    list.append(card);
  }
  block.replaceChildren(
    el('h3', 'models-block__label', 'Inference engine'),
    el('p', 'models-hint', 'Applies the next time a model loads. You can choose differently for one model in its load settings.'),
    list,
  );
}

function renderSplash(block: HTMLElement, status: SplashStatus): void {
  const head = el('div', 'models-engine__head');
  head.append(el('span', 'models-engine__name', status.version ? `Splash ${status.version}` : 'Splash'));
  if (status.damaged) head.append(chip('Needs repair', 'fit-tight'));
  else if (status.installed) head.append(chip('Installed', 'fit-perfect'));
  else head.append(chip('Not installed', 'muted'));
  const facts = status.damaged ? `${status.damage ?? ''} Repair downloads it again. Your models are not touched.`
    : status.installed ? `${formatBytes(status.sizeBytes)} on disk · supports ${status.families.length} model families`
      : `${formatBytes(status.downloadBytes)} download. Minnow offers it when you load a model it supports.`;
  const progress = el('p', 'models-hint');
  progress.setAttribute('role', 'status');
  progress.hidden = true;

  const actions = el('div', 'models-inline-form models-engine__mlx-actions');
  const action = (label: string, busy: string, run: SplashAction, done: string, options: { variant?: 'primary' | 'danger'; confirm?: string } = {}): void => {
    const button = textButton(label, () => {
      void withButtonBusy(button, busy, async () => {
        if (options.confirm && !await appConfirm(options.confirm, { confirmLabel: label, danger: options.variant === 'danger' })) return;
        const poll = run === 'install' || run === 'repair' ? window.setInterval(() => {
          void fetchEngines().then(({ splash }) => {
            if (!splash.job || splash.job.phase !== 'installing') return;
            progress.hidden = false;
            progress.textContent = `${splash.job.message} · ${splash.job.percent}%`;
          }).catch(() => undefined);
        }, 750) : 0;
        try {
          const splash = await runSplashAction(run);
          if (overview) overview = { ...overview, splash };
          if (block.isConnected) renderSplash(block, splash);
          showToast(done);
          notifyEnginesChanged();
        } catch (err) {
          setStatus('err', err instanceof Error ? err.message : `${label} failed`);
        } finally {
          window.clearInterval(poll);
          await loadEngineOverview().catch(() => undefined);
          const choice = document.getElementById('modelsEngineDefault');
          if (choice) renderChoice(choice);
          if (block.isConnected && overview) renderSplash(block, overview.splash);
        }
      });
    }, options.variant);
    actions.append(button);
  };
  if (!status.installed && !status.damaged) action('Install', 'Installing…', 'install', 'Splash installed', { variant: 'primary' });
  else {
    action('Repair', 'Repairing…', 'repair', 'Splash repaired', status.damaged ? { variant: 'primary' } : {});
    if (status.previousVersion) {
      action(`Go back to ${status.previousVersion}`, 'Switching…', 'rollback', `Using Splash ${status.previousVersion}`);
    }
    action('Uninstall', 'Uninstalling…', 'uninstall', 'Splash uninstalled', {
      variant: 'danger', confirm: 'Uninstall Splash? Your models and settings stay. Models it was running use another engine.',
    });
  }

  block.replaceChildren(el('h3', 'models-block__label', 'Splash'), head,
    el('p', 'models-engine__desc', 'Runs supported GGUF and MLX models directly on the Mac’s GPU, without converting them.'),
    el('p', 'models-engine__facts', facts), actions, progress);

  if (status.installed) {
    const notices = el('details', 'models-engine__log');
    notices.append(el('summary', undefined, 'Licenses and notices'));
    const text = el('pre', 'models-engine__log-body', 'Loading…');
    text.tabIndex = 0;
    notices.append(text);
    notices.addEventListener('toggle', () => {
      if (!notices.open || text.dataset.loaded) return;
      void fetchSplashNotices().then((body) => {
        text.dataset.loaded = 'true';
        text.textContent = `${body.license.trim()}\n\n${body.notices.trim()}`;
      }).catch((err: unknown) => { text.textContent = err instanceof Error ? err.message : 'Could not read the notices.'; });
    });
    block.append(notices);
  }
}
