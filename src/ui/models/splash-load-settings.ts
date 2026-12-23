import type { ServeRecord } from '../../models/api-client';
import type { EngineResolution } from '../../models/engines';
import {
  estimateSplashMemory,
  PRESET_KEYS,
  resolveSplashSettings,
  splashControls,
  type ResolvedSplashSettings,
  type SplashControls,
  type SplashPreset,
  type SplashSettings,
} from '../../models/splash-settings.mjs';
import { createSwitch } from '../components/switch';
import { el, formatBytes, icon } from './dom';

/**
 * Load settings for a model Splash runs. Basic is a preset, a context and images; Advanced lists
 * only what acts on this model and this Mac. Nothing here changes the weights.
 */

export interface SplashLoadSettingsDeps {
  resolution: EngineResolution;
  settings: SplashSettings;
  onChange(next: SplashSettings): void;
  serve: ServeRecord | undefined;
  onReload?: () => void;
}

const GIB = 1024 ** 3;

const PRESETS: Array<{ id: SplashPreset; label: string; help: string }> = [
  { id: 'balanced', label: 'Balanced', help: 'Uses the recommended settings for this model family.' },
  { id: 'quality', label: 'Quality', help: 'Full-precision memory and math. Uses about twice the memory per token of Performance.' },
  { id: 'performance', label: 'Performance', help: 'Compact memory and adaptive drafting. Not checked for quality as closely as Balanced.' },
  { id: 'custom', label: 'Custom', help: 'Your own choices from Advanced.' },
];

const KV_LABELS: Record<string, string> = {
  bf16: 'Full precision (BF16)', int8: 'Compact (INT8)', nvfp4: 'Smallest (NVFP4)', q4_gs32_zpf16: 'Smallest (4-bit)',
};

const KV_SHORT: Record<string, string> = { bf16: 'BF16', int8: 'INT8', nvfp4: 'NVFP4', q4_gs32_zpf16: '4-bit' };

interface Row {
  key: keyof SplashSettings;
  name: string;
  desc: string;
  /** Options for a select; a number editor when absent. */
  options?: Array<{ value: string; label: string }>;
  unit?: string;
  min?: number;
  /** The value in use when the person set none. */
  current(resolved: ResolvedSplashSettings): string;
  parse(raw: string): unknown;
  visible?(controls: SplashControls): boolean;
}

const asNumber = (raw: string): number => Number(raw);
const IDLE = [[0, 'Never'], [5, '5 minutes'], [10, '10 minutes'], [20, '20 minutes'], [30, '30 minutes'], [60, '1 hour'], [240, '4 hours']] as const;
const SSD = [['0', 'Off'], ['auto', 'Sized by Splash'], ['8', '8 GB'], ['16', '16 GB'], ['32', '32 GB'], ['64', '64 GB']] as const;
const options = (rows: ReadonlyArray<readonly [string | number, string]>) => rows.map(([value, label]) => ({ value: String(value), label }));

function rowsFor(controls: SplashControls): Row[] {
  return [
    {
      key: 'max_memory_gb', name: 'Memory limit', unit: 'GB', min: 4,
      desc: 'The most this model may use, context included. Empty uses what macOS allows.',
      current: () => 'Automatic', parse: asNumber,
    },
    {
      key: 'kv_format', name: 'Context memory precision',
      desc: 'How exactly the conversation is stored. The 4-bit choice is experimental.',
      options: controls.kvFormats.map((value) => ({ value, label: KV_LABELS[value] ?? value })),
      current: (r) => KV_SHORT[r.kv_format ?? ''] ?? '', parse: (raw) => raw,
    },
    {
      key: 'activations', name: 'Activation precision',
      desc: 'The precision of the math between layers. Mixed is faster on some models.',
      options: options([['bf16', 'Full precision (BF16)'], ['auto', 'Mixed, chosen by Splash']]),
      current: (r) => (r.activations === 'bf16' ? 'BF16' : 'Mixed'), parse: (raw) => raw,
    },
    {
      key: 'verify_rows', name: 'Draft checking',
      desc: 'Every drafted token is checked by the model either way. Adaptive checks fewer at once when drafts miss.',
      options: options([['all', 'Fixed'], ['auto', 'Adaptive']]),
      current: (r) => (r.verify_rows === 'all' ? 'Fixed' : 'Adaptive'), parse: (raw) => raw,
    },
    {
      key: 'neural_engine', name: 'Neural Engine',
      desc: 'Drafts on the Neural Engine while the GPU checks. Experimental.',
      options: options([['off', 'Off'], ['on', 'On']]),
      current: (r) => (r.neural_engine ? 'On' : 'Off'), parse: (raw) => raw === 'on', visible: (c) => c.neuralEngine,
    },
    {
      key: 'expert_memory', name: 'Expert streaming',
      desc: 'Reads parts of the model from disk as they are needed. Slower, but runs models larger than memory.',
      options: options([['auto', 'When it does not fit'], ['off', 'Off, load everything']]),
      current: (r) => (r.expert_memory === 'off' ? 'Off' : 'If needed'), parse: (raw) => raw, visible: (c) => c.expertStreaming,
    },
    {
      key: 'concurrent', name: 'Requests at once', min: 1,
      desc: 'More lets several chats run together. They share memory and speed.',
      current: (r) => String(r.concurrent ?? ''), parse: asNumber,
    },
    {
      key: 'prefix_cache', name: 'Prompt reuse',
      desc: 'Skips text the model has already read. Only identical text is reused, so answers do not change.',
      options: options([['shared', 'Shared between chats'], ['chat', 'Within each chat'], ['off', 'Off']]),
      current: (r) => ({ shared: 'Shared', chat: 'Per chat', off: 'Off' })[r.prefix_cache ?? 'shared'], parse: (raw) => raw,
    },
    {
      key: 'ssd_cache_gb', name: 'Prompt cache on disk',
      desc: 'Keeps read prompts on the SSD when memory fills. Parts of your chats are written to disk while the model is loaded.',
      options: options(SSD),
      current: (r) => SSD.find(([value]) => value === String(r.ssd_cache_gb))?.[1] ?? `${r.ssd_cache_gb} GB`, parse: (raw) => (raw === 'auto' ? raw : Number(raw)),
    },
    {
      key: 'idle_minutes', name: 'Unload when idle',
      desc: 'Frees the model’s memory after a quiet spell. Your next message loads it again.',
      options: options(IDLE),
      current: (r) => IDLE.find(([value]) => value === r.idle_minutes)?.[1] ?? `${r.idle_minutes} minutes`, parse: asNumber,
    },
  ];
}

const editorValue = (value: unknown): string => (typeof value === 'boolean' ? (value ? 'on' : 'off') : value == null ? '' : String(value));

function contextChoices(controls: SplashControls): number[] {
  const max = controls.maxContext || 262_144;
  return [16_384, 32_768, 65_536, 131_072, 262_144, 524_288, 1_048_576].filter((tokens) => tokens <= max);
}

const contextLabel = (tokens: number): string => (tokens >= 1_048_576 ? '1M tokens' : `${Math.round(tokens / 1024)}K tokens`);

export function renderSplashLoadSettings(deps: SplashLoadSettingsDeps, basic: HTMLElement, advanced: HTMLElement): void {
  const { splash } = deps.resolution;
  if (!splash.facts) {
    basic.append(el('p', 'lc-help', 'Splash picks settings for this model when it is set up. Load the model to finish.'));
    advanced.append(el('p', 'lc-help', 'Settings appear here once Splash is installed.'));
    return;
  }
  const controls = splashControls(splash.facts);
  const resolve = (settings: SplashSettings) => resolveSplashSettings({
    settings, family: splash.family ?? undefined, facts: splash.facts, weightBytes: splash.weightBytes ?? 0,
    assistantBytes: splash.assistantBytes ?? 0, budgetBytes: splash.budgetBytes ?? 0,
  });
  const resolved = resolve(deps.settings);
  const preset = resolved.preset ?? 'balanced';

  /** Changing something a preset owns keeps the rest of what that preset does, as Custom. */
  const change = (key: keyof SplashSettings, value: unknown): void => {
    const next: SplashSettings = { ...deps.settings, [key]: value };
    if (value === undefined) delete next[key];
    if (PRESET_KEYS.includes(key) && preset !== 'custom') {
      for (const owned of PRESET_KEYS) if (owned !== key) (next as Record<string, unknown>)[owned] = resolved[owned as keyof ResolvedSplashSettings];
      next.preset = 'custom';
    }
    deps.onChange(next);
  };

  // ── Basic ──
  const running = deps.serve?.status === 'running' && deps.serve.runtime === 'splash' ? deps.serve.splashSettings : null;
  const watched: Array<keyof SplashSettings> = ['kv_format', 'activations', 'verify_rows', 'neural_engine', 'concurrent', 'ssd_cache_gb', 'prefix_cache', 'idle_minutes', 'max_memory_gb', 'expert_memory'];
  if (running && (watched.some((key) => running[key] !== resolved[key as keyof ResolvedSplashSettings]) || (deps.settings.context && running.context !== resolved.context))) {
    const banner = el('div', 'lc-banner');
    banner.append(icon('refresh'), el('p', 'lc-banner__text', 'The loaded model still uses its earlier settings.'));
    if (deps.onReload) {
      const reload = el('button', 'lc-link', 'Reload now');
      reload.type = 'button';
      reload.addEventListener('click', () => deps.onReload?.());
      banner.append(reload);
    }
    basic.append(banner);
  }

  const performance = el('section', 'lc-side');
  const segmented = el('div', 'lc-segmented');
  segmented.setAttribute('role', 'group');
  segmented.setAttribute('aria-label', 'Performance');
  for (const option of PRESETS) {
    const button = el('button', 'lc-segmented__btn', option.label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(preset === option.id));
    button.addEventListener('click', () => {
      if (option.id === preset) return;
      const next: SplashSettings = { ...deps.settings, preset: option.id };
      for (const key of PRESET_KEYS) {
        if (option.id === 'custom') (next as Record<string, unknown>)[key] = resolved[key as keyof ResolvedSplashSettings];
        else delete next[key];
      }
      deps.onChange(next);
    });
    segmented.append(button);
  }
  performance.append(el('span', 'lc-label', 'Performance'), segmented,
    el('p', 'lc-help', `${PRESETS.find((option) => option.id === preset)!.help} Your model’s quantization never changes.`));

  const contextBlock = el('section', 'lc-side');
  const contextLabelNode = el('label', 'lc-label', 'Context length');
  const contextSelect = el('select', 'models-field__input') as HTMLSelectElement;
  contextSelect.id = 'splashContext';
  contextLabelNode.htmlFor = contextSelect.id;
  const automatic = resolve({ ...deps.settings, context: undefined }).context;
  const choices = contextChoices(controls);
  if (deps.settings.context && !choices.includes(deps.settings.context)) choices.push(deps.settings.context);
  contextSelect.append(new Option(automatic ? `Automatic · ${contextLabel(automatic)}` : 'Automatic', ''),
    ...choices.sort((a, b) => a - b).map((tokens) => new Option(contextLabel(tokens), String(tokens))));
  contextSelect.value = deps.settings.context ? String(deps.settings.context) : '';
  contextSelect.addEventListener('change', () => change('context', contextSelect.value ? Number(contextSelect.value) : undefined));
  contextBlock.append(contextLabelNode, contextSelect, el('p', 'lc-help', 'How much text the model can hold at once. Memory grows as a chat gets longer.'));

  const columns = el('div', 'lc-columns');
  columns.append(performance, contextBlock);
  basic.append(columns);

  if (splash.vision) {
    const row = el('div', 'lc-switch-row');
    const name = el('span', 'lc-switch-row__label', 'Read images');
    name.id = 'splashVisionLabel';
    row.append(name, createSwitch({ checked: resolved.vision !== false, labelledBy: name.id, onChange: (on) => change('vision', on ? undefined : false) }).root);
    basic.append(el('div', 'lc-divider'), row);
  } else if (splash.visionNote) {
    basic.append(el('div', 'lc-divider'), el('p', 'lc-help', 'This download works with text only. Splash cannot read its vision weights.'));
  }

  const stat = (label: string, value: string): HTMLElement => {
    const cell = el('div', 'lc-stat');
    cell.append(el('span', 'lc-stat__label', label), el('span', 'lc-stat__value lc-mono', value));
    return cell;
  };
  const memory = (contextTokens: number) => estimateSplashMemory({
    weightBytes: splash.weightBytes ?? 0, assistantBytes: splash.assistantBytes ?? 0, contextTokens: contextTokens * (resolved.concurrent ?? 1), kvFormat: resolved.kv_format,
  });
  const full = resolved.context ? memory(resolved.context) : null;
  const stats = el('div', 'lc-stats');
  stats.append(stat('Memory, short chat', `~${formatBytes(memory(16_384))}`),
    stat('Memory, full context', full ? `~${formatBytes(full)}` : 'Decided at load'),
    stat('Speed-up', 'DFlash-2 drafting'),
    stat('Unloads when idle', IDLE.find(([value]) => value === resolved.idle_minutes)?.[1] ?? `${resolved.idle_minutes} min`));
  basic.append(el('div', 'lc-spacer'), stats);
  const limit = (Number(resolved.max_memory_gb) || 0) * GIB || (splash.budgetBytes ?? 0);
  if (full && limit && full > limit) {
    const warning = el('div', 'lc-warning');
    warning.append(icon('triangle-warning'), el('span', undefined, 'A chat this long may not fit in memory. Choose a shorter context if long chats fail.'));
    basic.append(warning);
  }

  // ── Advanced ──
  const list = el('div', 'lc-rows');
  for (const row of rowsFor(controls)) {
    if (row.visible && !row.visible(controls)) continue;
    if (row.key === 'kv_format' && controls.kvFormats.length < 2) continue;
    if (row.key === 'ssd_cache_gb' && resolved.prefix_cache === 'off') continue;
    const set = deps.settings[row.key] !== undefined && (preset === 'custom' || !PRESET_KEYS.includes(row.key));
    const node = el('div', `lc-setting${set ? ' is-set' : ''}`);
    const text = el('div', 'lc-setting__text');
    const head = el('div', 'lc-setting__head');
    const name = el('span', 'lc-setting__name', row.name);
    name.id = `splashSetting-${row.key}`;
    head.append(el('span', `lc-dot${set ? ' is-on' : ''}`), name);
    text.append(head, el('p', 'lc-setting__desc', row.desc));
    const box = el('div', 'lc-setting__value');
    let editor: HTMLSelectElement | HTMLInputElement;
    if (row.options) {
      editor = el('select', 'lc-setting__input lc-mono') as HTMLSelectElement;
      editor.append(new Option(`Auto · ${row.current(resolve({ ...deps.settings, [row.key]: undefined, ...(PRESET_KEYS.includes(row.key) ? { preset: preset === 'custom' ? 'balanced' : preset } : {}) }))}`, ''),
        ...row.options.map((option) => new Option(option.label, option.value)));
    } else {
      editor = el('input', 'lc-setting__input lc-mono') as HTMLInputElement;
      editor.type = 'number';
      editor.min = String(row.min ?? 0);
      editor.placeholder = row.current(resolve({ ...deps.settings, [row.key]: undefined }));
    }
    editor.value = set ? editorValue(deps.settings[row.key]) : '';
    editor.setAttribute('aria-labelledby', name.id);
    editor.addEventListener('change', () => {
      const raw = editor.value.trim();
      if (!raw) { change(row.key, undefined); return; }
      const value = row.parse(raw);
      const invalid = typeof value === 'number' && (!Number.isFinite(value) || value < (row.min ?? 0));
      box.classList.toggle('is-invalid', invalid);
      if (!invalid) change(row.key, value);
    });
    box.append(editor);
    if (row.unit) box.append(el('span', 'lc-tag', row.unit));
    const reset = el('button', 'lc-link lc-setting__action', 'Reset');
    reset.type = 'button';
    reset.hidden = !set;
    reset.setAttribute('aria-label', `Reset ${row.name}`);
    reset.addEventListener('click', () => change(row.key, undefined));
    node.append(text, box, reset);
    list.append(node);
  }
  advanced.append(list);
}
