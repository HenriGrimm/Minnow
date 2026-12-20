import type { LlamaLaunchPreview, LlamaServeSettings, ServeRecord } from '../../models/api-client';
import type { LibraryModel } from '../../models/library';
import type { HardwareSnapshot } from '../../models/types';
import type { LlamaGpuDevice } from '../../models/llama-devices.mjs';
import { joinArgv, tokenizeArgv } from '../../models/argv-tokenize.mjs';
import { createSwitch } from '../components/switch';
import { el, icon } from './dom';
import {
  applyDraftPatch,
  changedSettingKeys,
  CONTEXT_SLIDER_MIN,
  CONTEXT_SLIDER_POSITIONS,
  contextSliderMax,
  contextSliderTicks,
  contextToSliderPosition,
  sliderPositionToContext,
  stepContext,
  settingsForDraft,
  snapCtxPerSlot,
} from './inspector-launch';
import { launchPreviewFor, subscribeLaunchPreview, type LaunchPreviewState } from './launch-preview';

/**
 * The llama.cpp Load settings: Basic (graphics memory, context, images, memory detail) and an
 * Advanced console (every setting as a row on Auto or set, the launch command, and why Auto chose
 * what it did). Everything shown comes from the server's preview of the launch the Load button
 * will run; edits are pins on top of Auto, never a separate Manual mode.
 */

export interface LoadConsoleDeps {
  model: LibraryModel;
  getDraft(): LlamaServeSettings | undefined;
  /** Store and save the draft (debounced by the caller). */
  setDraft(next: LlamaServeSettings): void;
  hardware: HardwareSnapshot | null;
  trainCtx: number | null;
  mtpCapable: boolean | null;
  isMoe: boolean;
  engine: {
    label: string;
    asymmetricKv: boolean;
    extraKvTypes: string[];
    devices: LlamaGpuDevice[];
  };
  draftModels: Array<{ value: string; label: string }>;
  /** Estimated load time from the last load, in ms. */
  loadDurationMs: number | null;
  serve: ServeRecord | undefined;
  /** "N changes" next to the Advanced tab. */
  tabCount: HTMLElement;
  /** Footer status line. */
  footerNote: HTMLElement;
  /** Enabled while the draft differs from Auto. */
  resetButton: HTMLButtonElement;
  /** Reload a running model with the draft. */
  onReload?: () => void;
}

const GIB = 1024 ** 3;
const KV_LABELS: Record<string, string> = { q4_0: 'Compact', q8_0: 'Balanced', f16: 'Exact' };
const PRECISIONS: Array<{ id: 'auto' | 'q4_0' | 'q8_0' | 'f16'; label: string; help: string }> = [
  { id: 'auto', label: 'Auto', help: '' },
  { id: 'q4_0', label: 'Compact', help: 'Least memory per token. Recall of long, detailed code gets a little fuzzier.' },
  { id: 'q8_0', label: 'Balanced', help: 'Half the memory of Exact, with no difference you are likely to notice.' },
  { id: 'f16', label: 'Exact', help: 'Full precision, at twice the memory per token of Balanced.' },
];
const KV_TYPES = ['f32', 'f16', 'bf16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl'];
const IDLE_TTL: Array<{ value: string; label: string }> = [
  { value: '0', label: 'never' },
  { value: String(5 * 60_000), label: '5 min' },
  { value: String(10 * 60_000), label: '10 min' },
  { value: String(20 * 60_000), label: '20 min' },
  { value: String(30 * 60_000), label: '30 min' },
  { value: String(60 * 60_000), label: '1 hour' },
];
const SPEC_TYPES: Array<{ value: string; label: string }> = [
  { value: 'none', label: 'off' },
  { value: 'draft-mtp', label: 'draft-mtp' },
  { value: 'draft-simple', label: 'draft-simple' },
  { value: 'draft-eagle3', label: 'draft-eagle3' },
  { value: 'ngram-simple', label: 'ngram-simple' },
  { value: 'ngram-mod', label: 'ngram-mod' },
];
const ON_OFF = [
  { value: 'on', label: 'on' },
  { value: 'off', label: 'off' },
];

let active: LoadConsole | null = null;
subscribeLaunchPreview((modelId) => {
  if (active && active.modelId === modelId) active.update();
});

/** Render the llama.cpp Load settings into the Basic and Advanced panels. */
export function renderLoadConsole(deps: LoadConsoleDeps, basic: HTMLElement, advanced: HTMLElement): void {
  active = new LoadConsole(deps, basic, advanced);
  active.update();
}

// ── formatting ──────────────────────────────────────────────────────────────

function gb(bytes: number): number {
  return Math.max(0, Number(bytes) || 0) / GIB;
}

function gbText(value: number): string {
  return `${value.toFixed(value >= 10 ? 1 : value >= 1 ? 1 : 2)} GB`;
}

function kText(tokens: number): string {
  if (tokens >= 1_048_576) {
    const m = tokens / 1_048_576;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return tokens >= 1024 ? `${Math.round(tokens / 1024)}k` : String(tokens);
}

function tokensText(tokens: number): string {
  return Math.round(tokens).toLocaleString('en-US');
}

function basename(value: string): string {
  return value.split(/[\\/]/).filter(Boolean).at(-1) ?? value;
}

function plainContext(tokens: number): string {
  const words = Math.round(tokens * 0.75);
  const pages = Math.max(1, Math.round(words / 300));
  const files = Math.max(1, Math.round(tokens / 9000));
  return `≈ ${words.toLocaleString('en-US')} words, about a ${pages.toLocaleString('en-US')}-page book or ${files} mid-sized source ${files === 1 ? 'file' : 'files'}.`;
}

/** Value after a flag in llama-server argv; `true` for a bare flag; `undefined` when absent. */
function argValue(args: string[], ...flags: string[]): string | true | undefined {
  for (let i = args.length - 1; i >= 0; i -= 1) {
    if (!flags.includes(args[i])) continue;
    const next = args[i + 1];
    return next != null && !isFlag(next) ? next : true;
  }
  return undefined;
}

function argText(args: string[], fallback: string, ...flags: string[]): string {
  const value = argValue(args, ...flags);
  return typeof value === 'string' ? value : fallback;
}

function hasArg(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function isFlag(token: string): boolean {
  return /^-{1,2}[a-z]/i.test(token);
}

// ── view model ──────────────────────────────────────────────────────────────

interface MemorySegment {
  id: string;
  name: string;
  gb: number;
  inside: string;
  /** Legend text when it is not a size. */
  note?: string;
}

interface View {
  preview: LlamaLaunchPreview;
  draft: LlamaServeSettings;
  slots: number;
  cpu: boolean;
  totalGb: number;
  measured: boolean;
  segments: MemorySegment[];
  usedAfterLoadGb: number;
  offHostGb: number;
  fitPerSlot: number;
  /** The n-gram / per-layer embedding table (Qwen4, Gemma 3n); 0 when the model has none. */
  tableGb: number;
  /** `true`: llama.cpp reads it from disk on demand; `false`: it is held in RAM. */
  tableOnDisk: boolean;
}

function buildView(preview: LlamaLaunchPreview, draft: LlamaServeSettings): View {
  const plan = preview.plan;
  const b = plan.breakdown;
  const cpu = /^cpu/i.test(preview.variant);
  const unified = plan.kvUnified ?? hasArg(preview.args, '--kv-unified');
  const parallel = plan.parallel ?? argText(preview.args, '4', '--parallel', '-np');
  const slots = unified ? 1 : Math.max(1, Number(parallel) || 1);
  const free = preview.hardware.freeVramGb;
  const measured = !cpu && free != null;
  const totalGb = cpu ? preview.hardware.ramGb : preview.hardware.gpuVramGb;
  const model_ = b ? gb(cpu ? b.weightsRam : b.weightsVram) : 0;
  const working = b ? gb(b.compute) + gb(b.overhead) : 0;
  const encoder = b ? gb(cpu ? b.projectorRam : b.projectorVram) : 0;
  const conversation = b ? gb(cpu ? b.kvRam : b.kvVram) : 0;
  const desktop = measured ? Math.max(0, totalGb - (Number(free) + preview.hardware.residentGb)) : 0;
  const buffer = measured ? preview.marginGb : 0;
  const used = model_ + working + encoder + conversation;
  const unused = Math.max(0, totalGb - desktop - buffer - used);
  const segments: MemorySegment[] = [];
  if (measured) {
    segments.push({ id: 'desktop', name: 'Desktop & apps', gb: desktop, inside: 'Desktop' });
    segments.push({ id: 'buffer', name: 'Safety buffer', gb: buffer, inside: '' });
  }
  segments.push({ id: 'model', name: 'Model', gb: model_, inside: 'Model' });
  segments.push({ id: 'working', name: 'Working memory', gb: working, inside: '' });
  if (Number(plan.projectorBytes) > 0) {
    segments.push({
      id: 'encoder',
      name: 'Image encoder',
      gb: encoder,
      inside: encoder > 0 ? 'Images' : '',
      note: !cpu && encoder <= 0 ? 'in RAM' : undefined,
    });
  }
  segments.push({ id: 'conversation', name: 'Conversation', gb: conversation, inside: 'Conversation' });
  segments.push({ id: 'unused', name: 'Unused', gb: unused, inside: '' });
  const offHostGb = cpu ? 0 : Math.max(Number(plan.overflowGb) || 0, Number(plan.expertsOnHostGb) || 0);
  return {
    preview,
    draft,
    slots,
    cpu,
    totalGb,
    measured,
    segments,
    usedAfterLoadGb: desktop + used,
    offHostGb,
    fitPerSlot: Number(plan.maxCtxPerSlot) || plan.ctxPerSlot,
    tableGb: b ? gb(b.hostTable ?? 0) : 0,
    tableOnDisk: b?.hostTableOnDisk === true,
  };
}

// ── advanced rows ───────────────────────────────────────────────────────────

type Editor =
  | { kind: 'select'; options: Array<{ value: string; label: string }> }
  | { kind: 'number'; min?: number; step?: number }
  | { kind: 'text'; placeholder?: string };

interface RowDef {
  id: string;
  section: string;
  name: string;
  flag: string;
  desc: string | ((c: LoadConsole) => string);
  editor: Editor | ((c: LoadConsole) => Editor);
  /** Draft keys this row owns; set when any of them is. */
  keys: Array<keyof LlamaServeSettings>;
  /** What Auto runs, from the preview. */
  auto(v: View, c: LoadConsole): string;
  /** The set value, as the editor holds it. */
  value(d: LlamaServeSettings, c: LoadConsole): string;
  /** Draft patch for an edited value; `null` leaves it unchanged (invalid input). */
  patch(raw: string, c: LoadConsole): LlamaServeSettings | null;
  visible?(c: LoadConsole, v: View | null): boolean;
}

interface SectionDef {
  id: string;
  label: string;
  blurb: string;
}

const SECTIONS: SectionDef[] = [
  { id: 'memory', label: 'Memory & context', blurb: 'What the conversation can hold' },
  { id: 'gpu', label: 'GPU & placement', blurb: 'Where each part of the model lives' },
  { id: 'speed', label: 'Speed', blurb: 'Throughput' },
  { id: 'spec', label: 'Speculative decoding', blurb: 'Draft ahead, verify in one pass' },
  { id: 'server', label: 'Server & lifetime', blurb: 'How long it stays loaded' },
  { id: 'tmpl', label: 'Prompt template', blurb: 'How messages become tokens' },
  { id: 'raw', label: 'Escape hatch', blurb: 'Anything without a control' },
];

function intPatch(key: keyof LlamaServeSettings, min = 0): (raw: string) => LlamaServeSettings | null {
  return (raw) => {
    const n = Number(raw.replace(/[,_\s]/g, ''));
    if (!raw.trim()) return { [key]: undefined } as LlamaServeSettings;
    if (!Number.isFinite(n) || n < min) return null;
    return { [key]: Math.trunc(n) } as LlamaServeSettings;
  };
}

function floatPatch(key: keyof LlamaServeSettings): (raw: string) => LlamaServeSettings | null {
  return (raw) => {
    if (!raw.trim()) return { [key]: undefined } as LlamaServeSettings;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? ({ [key]: n } as LlamaServeSettings) : null;
  };
}

function boolPatch(key: keyof LlamaServeSettings): (raw: string) => LlamaServeSettings {
  return (raw) => ({ [key]: raw === 'on' }) as LlamaServeSettings;
}

function textPatch(key: keyof LlamaServeSettings): (raw: string) => LlamaServeSettings {
  return (raw) => ({ [key]: raw.trim() || undefined }) as LlamaServeSettings;
}

function str(value: unknown): string {
  return value == null ? '' : String(value);
}

function onOff(value: boolean | undefined): string {
  return value ? 'on' : 'off';
}

function kvOptions(c: LoadConsole): Array<{ value: string; label: string }> {
  return [...KV_TYPES, ...c.deps.engine.extraKvTypes].map((value) => ({ value, label: value }));
}

function envText(env: Record<string, string> | undefined): string {
  return env ? Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ') : '';
}

const ROWS: RowDef[] = [
  {
    id: 'ctx', section: 'memory', name: 'Context length', flag: '--ctx-size',
    desc: (c) => `Tokens the model sees at once. Auto aims for ${kText(c.view?.preview.plan.goalCtxPerSlot ?? 131072)} on this card and stops where it is full; a set length is used even past that.`,
    editor: { kind: 'number', min: CONTEXT_SLIDER_MIN, step: 1024 },
    keys: ['ctx_pin'],
    auto: (v) => tokensText(v.preview.plan.ctx),
    value: (d) => str(d.ctx_pin),
    patch: intPatch('ctx_pin', 1),
  },
  {
    id: 'kv', section: 'memory', name: 'KV cache type', flag: '--cache-type-k/v',
    desc: 'How precisely the conversation is stored. q8_0 uses half the memory of f16; a set type is never lowered.',
    editor: (c) => ({ kind: 'select', options: kvOptions(c) }),
    keys: ['cache_type_pin'],
    auto: (v) => v.preview.plan.cache_type,
    value: (d) => str(d.cache_type_pin),
    patch: textPatch('cache_type_pin'),
  },
  {
    id: 'kv-k', section: 'memory', name: 'K cache type', flag: '--cache-type-k',
    desc: (c) => c.deps.engine.asymmetricKv
      ? `${c.deps.engine.label} runs different K and V types natively.`
      : 'Only the K side. Mixed K and V types move prompt reading onto the CPU on upstream llama.cpp.',
    editor: (c) => ({ kind: 'select', options: kvOptions(c) }),
    keys: ['cache_type_k'],
    auto: (v) => argText(v.preview.args, v.preview.plan.cache_type, '--cache-type-k'),
    value: (d) => str(d.cache_type_k),
    patch: textPatch('cache_type_k'),
  },
  {
    id: 'kv-v', section: 'memory', name: 'V cache type', flag: '--cache-type-v',
    desc: 'Only the V side. Leave it with K unless the engine runs mixed pairs.',
    editor: (c) => ({ kind: 'select', options: kvOptions(c) }),
    keys: ['cache_type_v'],
    auto: (v) => argText(v.preview.args, v.preview.plan.cache_type, '--cache-type-v'),
    value: (d) => str(d.cache_type_v),
    patch: textPatch('cache_type_v'),
  },
  {
    id: 'unified', section: 'memory', name: 'Unified KV', flag: '--kv-unified',
    desc: 'One shared context pool across slots instead of one per slot.',
    editor: { kind: 'select', options: ON_OFF },
    keys: ['kv_unified'],
    auto: (v) => onOff(hasArg(v.preview.args, '--kv-unified')),
    value: (d) => onOff(d.kv_unified),
    patch: boolPatch('kv_unified'),
  },
  {
    id: 'parallel', section: 'memory', name: 'Parallel slots', flag: '--parallel',
    desc: 'Requests served at once. Without unified KV, each extra slot splits the context.',
    editor: { kind: 'number', min: 1, step: 1 },
    keys: ['parallel'],
    auto: (v) => argText(v.preview.args, '4', '--parallel'),
    value: (d) => str(d.parallel),
    patch: intPatch('parallel', 1),
  },
  {
    id: 'ckpt', section: 'memory', name: 'Context checkpoints', flag: '--ctx-checkpoints',
    desc: 'Saved states that let an edited prompt reuse its cache. They cost system RAM.',
    editor: { kind: 'number', min: 0, step: 1 },
    keys: ['ctx_checkpoints'],
    auto: (v) => argText(v.preview.args, 'default', '-ctxcp', '--ctx-checkpoints'),
    value: (d) => str(d.ctx_checkpoints),
    patch: intPatch('ctx_checkpoints', 0),
  },
  {
    id: 'shift', section: 'memory', name: 'Context shift', flag: '--context-shift',
    desc: 'Drop the oldest tokens instead of stopping when the context fills.',
    editor: { kind: 'select', options: ON_OFF },
    keys: ['context_shift'],
    auto: (v) => onOff(hasArg(v.preview.args, '--context-shift')),
    value: (d) => onOff(d.context_shift),
    patch: boolPatch('context_shift'),
  },
  {
    id: 'swa', section: 'memory', name: 'Full sliding-window cache', flag: '--swa-full',
    desc: 'Keep the whole window for sliding-attention layers. Costs memory; Auto sizes for it.',
    editor: { kind: 'select', options: ON_OFF },
    keys: ['swa_full'],
    auto: (v) => onOff(hasArg(v.preview.args, '--swa-full')),
    value: (d) => onOff(d.swa_full),
    patch: (raw) => ({ swa_full: raw === 'on' ? true : undefined }),
  },
  {
    id: 'rope-base', section: 'memory', name: 'RoPE frequency base', flag: '--rope-freq-base',
    desc: 'Stretch positions past the trained length. Leave it to the model unless its card says otherwise.',
    editor: { kind: 'number', min: 0 },
    keys: ['rope_freq_base'],
    auto: (v) => argText(v.preview.args, 'from model', '--rope-freq-base'),
    value: (d) => str(d.rope_freq_base),
    patch: floatPatch('rope_freq_base'),
  },
  {
    id: 'rope-scale', section: 'memory', name: 'RoPE frequency scale', flag: '--rope-freq-scale',
    desc: 'Linear position scaling. 1 is none.',
    editor: { kind: 'number', min: 0 },
    keys: ['rope_freq_scale'],
    auto: (v) => argText(v.preview.args, 'from model', '--rope-freq-scale'),
    value: (d) => str(d.rope_freq_scale),
    patch: floatPatch('rope_freq_scale'),
  },
  {
    id: 'ngl', section: 'gpu', name: 'GPU layers', flag: '-ngl',
    desc: 'Layers placed on the card. On Auto, llama.cpp fits them to free memory; a set count turns that off.',
    editor: { kind: 'number', min: 0, step: 1 },
    keys: ['n_gpu_layers_pin'],
    auto: (v) => {
      const set = argValue(v.preview.args, '-ngl');
      if (typeof set === 'string') return set;
      return v.cpu ? '0' : 'fit';
    },
    value: (d) => str(d.n_gpu_layers_pin),
    patch: intPatch('n_gpu_layers_pin', 0),
    visible: (_c, v) => !v?.cpu,
  },
  {
    id: 'moe', section: 'gpu', name: 'Experts in RAM', flag: '--n-cpu-moe',
    desc: 'Mixture-of-experts layers kept in system RAM. Auto lets --fit move only what does not fit.',
    editor: { kind: 'number', min: 0, step: 1 },
    keys: ['n_cpu_moe'],
    auto: (v) => {
      const set = argValue(v.preview.args, '--n-cpu-moe');
      if (typeof set === 'string') return set;
      const host = Number(v.preview.plan.expertsOnHostGb) || 0;
      return host > 0 ? `${gbText(host)} by fit` : '0';
    },
    value: (d) => str(d.n_cpu_moe),
    patch: intPatch('n_cpu_moe', 0),
    visible: (c, v) => c.deps.isMoe && !v?.cpu,
  },
  {
    id: 'encoder', section: 'gpu', name: 'Image encoder', flag: '--mmproj',
    desc: 'Where the vision projector runs. "card" is Fast images on Basic; "off" loads without vision.',
    editor: {
      kind: 'select',
      options: [
        { value: 'card', label: 'card' },
        { value: 'off', label: 'off' },
      ],
    },
    keys: ['fast_images', 'no_mmproj'],
    auto: (v) => (v.preview.plan.mmprojOffload === false ? 'RAM' : v.cpu ? 'RAM' : 'card'),
    value: (d) => (d.no_mmproj ? 'off' : d.fast_images ? 'card' : ''),
    patch: (raw) => (raw === 'off'
      ? { no_mmproj: true, fast_images: undefined }
      : { fast_images: true, no_mmproj: undefined }),
    visible: (c) => c.deps.model.hasProjector === true,
  },
  {
    id: 'ngram', section: 'gpu', name: 'N-gram table', flag: '--lazy-mode',
    desc: (c) => {
      const size = c.view ? gbText(c.view.tableGb) : 'large';
      const mapped = c.deps.getDraft()?.no_mmap === true
        ? ' With memory-mapping off it is always held in RAM.'
        : '';
      return `The model's ${size} n-gram lookup table. "disk" reads the rows each reply needs from the file: a faster load and no RAM held. "RAM" reads it all at load so no reply waits on the disk.${mapped}`;
    },
    editor: {
      kind: 'select',
      options: [
        { value: 'disk', label: 'disk' },
        { value: 'RAM', label: 'RAM' },
      ],
    },
    keys: ['lazy_mode'],
    auto: (v) => (v.tableOnDisk ? 'disk' : 'RAM'),
    value: (d) => (d.lazy_mode === 'on' ? 'disk' : d.lazy_mode === 'off' ? 'RAM' : ''),
    patch: (raw) => ({ lazy_mode: raw === 'disk' ? 'on' : raw === 'RAM' ? 'off' : undefined }),
    visible: (c, v) => (v?.tableGb ?? 0) > 0 || c.deps.getDraft()?.lazy_mode !== undefined,
  },
  {
    id: 'device', section: 'gpu', name: 'Devices', flag: '--device',
    desc: (c) => `GPUs to use, first is primary. Found: ${c.deps.engine.devices.map((d) => d.id).join(', ') || 'none'}.`,
    editor: { kind: 'text', placeholder: 'CUDA0,CUDA1' },
    keys: ['device'],
    auto: (v) => argText(v.preview.args, 'all', '--device'),
    value: (d) => str(d.device),
    patch: (raw) => ({ device: raw.split(',').map((t) => t.trim()).filter(Boolean).join(',') || undefined }),
    visible: (c) => c.deps.engine.devices.length > 1 || Boolean(c.deps.getDraft()?.device),
  },
  {
    id: 'split', section: 'gpu', name: 'Split mode', flag: '--split-mode',
    desc: 'How layers spread over more than one GPU. Tensor is experimental and turns fit off.',
    editor: {
      kind: 'select',
      options: [
        { value: 'layer', label: 'layer' },
        { value: 'tensor', label: 'tensor' },
        { value: 'none', label: 'none' },
      ],
    },
    keys: ['split_mode'],
    auto: (v) => argText(v.preview.args, 'layer', '--split-mode'),
    value: (d) => str(d.split_mode),
    patch: textPatch('split_mode'),
    visible: (c) => c.deps.engine.devices.length > 1 || Boolean(c.deps.getDraft()?.split_mode),
  },
  {
    id: 'tensor-split', section: 'gpu', name: 'Tensor split', flag: '--tensor-split',
    desc: 'Share of the model per GPU, as proportions (3,1 puts three quarters on the first).',
    editor: { kind: 'text', placeholder: '3,1' },
    keys: ['tensor_split'],
    auto: (v) => argText(v.preview.args, 'by free VRAM', '--tensor-split'),
    value: (d) => str(d.tensor_split),
    patch: textPatch('tensor_split'),
    visible: (c) => c.deps.engine.devices.length > 1 || Boolean(c.deps.getDraft()?.tensor_split),
  },
  {
    id: 'main-gpu', section: 'gpu', name: 'Main GPU', flag: '--main-gpu',
    desc: 'The GPU that holds intermediate results when splitting.',
    editor: { kind: 'number', min: 0, step: 1 },
    keys: ['main_gpu'],
    auto: (v) => argText(v.preview.args, '0', '--main-gpu'),
    value: (d) => str(d.main_gpu),
    patch: intPatch('main_gpu', 0),
    visible: (c) => c.deps.engine.devices.length > 1 || c.deps.getDraft()?.main_gpu != null,
  },
  {
    id: 'kv-offload', section: 'gpu', name: 'KV cache on GPU', flag: '--no-kv-offload',
    desc: 'Keep the conversation memory on the card. Off frees VRAM and slows every reply.',
    editor: { kind: 'select', options: ON_OFF },
    keys: ['kv_offload'],
    auto: (v) => onOff(!hasArg(v.preview.args, '--no-kv-offload')),
    value: (d) => (d.kv_offload === false ? 'off' : d.kv_offload === true ? 'on' : ''),
    patch: (raw) => ({ kv_offload: raw === 'off' ? false : undefined }),
    visible: (_c, v) => !v?.cpu,
  },
  {
    id: 'uma', section: 'gpu', name: 'CUDA unified memory', flag: 'GGML_CUDA_ENABLE_UNIFIED_MEMORY',
    desc: 'Let CUDA page past the card into system RAM instead of failing. Slow when it does.',
    editor: { kind: 'select', options: ON_OFF },
    keys: [],
    auto: () => 'off',
    value: (d) => (d.env?.GGML_CUDA_ENABLE_UNIFIED_MEMORY ? 'on' : ''),
    patch: (raw, c) => {
      const env = { ...(c.deps.getDraft()?.env ?? {}) };
      if (raw === 'on') env.GGML_CUDA_ENABLE_UNIFIED_MEMORY = '1';
      else delete env.GGML_CUDA_ENABLE_UNIFIED_MEMORY;
      return { env: Object.keys(env).length ? env : undefined };
    },
    visible: (_c, v) => !v?.cpu,
  },
  {
    id: 'fa', section: 'speed', name: 'Flash attention', flag: '--flash-attn',
    desc: 'Faster attention with less memory. A quantized KV cache needs it.',
    editor: {
      kind: 'select',
      options: [
        { value: 'on', label: 'on' },
        { value: 'off', label: 'off' },
        { value: 'auto', label: 'auto' },
      ],
    },
    keys: ['flash_attn'],
    auto: (v) => argText(v.preview.args, v.preview.plan.flash_attn, '--flash-attn', '-fa'),
    value: (d) => str(d.flash_attn),
    patch: (raw) => ({ flash_attn: raw as LlamaServeSettings['flash_attn'] }),
  },
  {
    id: 'batch', section: 'speed', name: 'Batch size', flag: '-b',
    desc: 'Tokens per prompt-reading step.',
    editor: { kind: 'number', min: 1, step: 256 },
    keys: ['batch_size'],
    auto: (v) => argText(v.preview.args, '2048', '-b', '--batch-size'),
    value: (d) => str(d.batch_size),
    patch: intPatch('batch_size', 1),
  },
  {
    id: 'ubatch', section: 'speed', name: 'Micro-batch', flag: '-ub',
    desc: 'Tokens per GPU pass. Larger reads long prompts faster but costs memory.',
    editor: { kind: 'number', min: 1, step: 256 },
    keys: ['ubatch_size'],
    auto: (v) => argText(v.preview.args, '512', '-ub', '--ubatch-size'),
    value: (d) => str(d.ubatch_size),
    patch: intPatch('ubatch_size', 1),
  },
  {
    id: 'threads', section: 'speed', name: 'Threads', flag: '-t',
    desc: 'CPU threads for anything that runs off the card.',
    editor: { kind: 'number', min: 1, step: 1 },
    keys: ['threads'],
    auto: (v) => argText(v.preview.args, 'auto', '-t', '--threads'),
    value: (d) => str(d.threads),
    patch: intPatch('threads', 1),
  },
  {
    id: 'mmap', section: 'speed', name: 'Memory-map weights', flag: '--no-mmap',
    desc: 'Read the weights straight from disk as needed. Off copies them into RAM first.',
    editor: { kind: 'select', options: ON_OFF },
    keys: ['no_mmap'],
    auto: (v) => onOff(!hasArg(v.preview.args, '--no-mmap')),
    value: (d) => (d.no_mmap ? 'off' : ''),
    patch: (raw) => ({ no_mmap: raw === 'off' ? true : undefined }),
  },
  {
    id: 'spec', section: 'spec', name: 'Mode', flag: '--spec-type',
    desc: (c) => (c.deps.mtpCapable
      ? 'These weights carry MTP heads: draft-mtp needs no second model.'
      : 'Draft models and n-gram drafting guess ahead; MTP needs heads these weights do not have.'),
    editor: (c) => ({
      kind: 'select',
      options: SPEC_TYPES.filter((o) => o.value !== 'draft-mtp' || c.deps.mtpCapable !== false),
    }),
    keys: ['spec_type'],
    auto: (v) => argText(v.preview.args, 'off', '--spec-type'),
    value: (d) => str(d.spec_type),
    patch: textPatch('spec_type'),
  },
  {
    id: 'spec-model', section: 'spec', name: 'Draft model', flag: '--spec-draft-model',
    desc: 'A smaller model of the same family that guesses ahead.',
    editor: (c) => ({ kind: 'select', options: c.deps.draftModels }),
    keys: ['spec_draft_model'],
    auto: () => 'none',
    value: (d) => str(d.spec_draft_model),
    patch: textPatch('spec_draft_model'),
    visible: (c) => ['draft-simple', 'draft-eagle3'].includes(String(c.deps.getDraft()?.spec_type)),
  },
  {
    id: 'spec-ngl', section: 'spec', name: 'Draft GPU layers', flag: '--spec-draft-ngl',
    desc: 'Draft model layers on the card.',
    editor: { kind: 'number', min: 0, step: 1 },
    keys: ['spec_draft_ngl'],
    auto: () => 'all',
    value: (d) => str(d.spec_draft_ngl),
    patch: intPatch('spec_draft_ngl', 0),
    visible: (c) => ['draft-simple', 'draft-eagle3'].includes(String(c.deps.getDraft()?.spec_type)),
  },
  {
    id: 'spec-max', section: 'spec', name: 'Max draft tokens', flag: '--spec-draft-n-max',
    desc: 'Tokens guessed per step.',
    editor: { kind: 'number', min: 1, step: 1 },
    keys: ['spec_draft_n_max'],
    auto: (v) => argText(v.preview.args, '—', '--spec-draft-n-max'),
    value: (d) => str(d.spec_draft_n_max),
    patch: intPatch('spec_draft_n_max', 1),
    visible: (c) => specSet(c),
  },
  {
    id: 'spec-min', section: 'spec', name: 'Min draft tokens', flag: '--spec-draft-n-min',
    desc: 'Skip drafting when fewer than this many tokens would be guessed.',
    editor: { kind: 'number', min: 0, step: 1 },
    keys: ['spec_draft_n_min'],
    auto: (v) => argText(v.preview.args, '0', '--spec-draft-n-min'),
    value: (d) => str(d.spec_draft_n_min),
    patch: intPatch('spec_draft_n_min', 0),
    visible: (c) => specSet(c),
  },
  {
    id: 'spec-p', section: 'spec', name: 'Draft probability', flag: '--spec-draft-p-min',
    desc: 'Stop a draft once its confidence falls below this.',
    editor: { kind: 'number', min: 0 },
    keys: ['spec_draft_p_min'],
    auto: (v) => argText(v.preview.args, '0', '--spec-draft-p-min'),
    value: (d) => str(d.spec_draft_p_min),
    patch: floatPatch('spec_draft_p_min'),
    visible: (c) => specSet(c),
  },
  {
    id: 'ttl', section: 'server', name: 'Auto unload', flag: 'minnow',
    desc: 'Free the memory after this long without a request.',
    editor: { kind: 'select', options: IDLE_TTL },
    keys: ['idle_ttl_ms'],
    auto: () => '20 min',
    value: (d) => str(d.idle_ttl_ms),
    patch: (raw) => ({ idle_ttl_ms: raw === '' ? undefined : Number(raw) }),
  },
  {
    id: 'mlock', section: 'server', name: 'Lock in memory', flag: '--mlock',
    desc: 'Stop the OS paging the model out.',
    editor: { kind: 'select', options: ON_OFF },
    keys: ['mlock'],
    auto: (v) => onOff(hasArg(v.preview.args, '--mlock')),
    value: (d) => (d.mlock ? 'on' : ''),
    patch: (raw) => ({ mlock: raw === 'on' ? true : undefined }),
  },
  {
    id: 'seed', section: 'server', name: 'Seed', flag: '--seed',
    desc: 'Fixed seed for repeatable output. -1 is random.',
    editor: { kind: 'number', min: -1, step: 1 },
    keys: ['seed'],
    auto: (v) => argText(v.preview.args, 'random', '-s', '--seed'),
    value: (d) => str(d.seed),
    patch: intPatch('seed', -1),
  },
  {
    id: 'template', section: 'tmpl', name: 'Chat template', flag: '--chat-template',
    desc: "A built-in template name or Jinja source. Unset uses the model's own.",
    editor: { kind: 'text', placeholder: 'chatml' },
    keys: ['chat_template'],
    auto: () => 'built-in',
    value: (d) => str(d.chat_template),
    patch: textPatch('chat_template'),
  },
  {
    id: 'template-file', section: 'tmpl', name: 'Template file', flag: '--chat-template-file',
    desc: 'Path to a .jinja file. Wins over the model’s own template.',
    editor: { kind: 'text', placeholder: 'C:\\templates\\model.jinja' },
    keys: ['chat_template_file'],
    auto: () => 'none',
    value: (d) => str(d.chat_template_file),
    patch: textPatch('chat_template_file'),
  },
  {
    id: 'budget-message', section: 'tmpl', name: 'Reasoning budget message', flag: '--reasoning-budget-message',
    desc: 'Injected when the thinking budget runs out.',
    editor: { kind: 'text', placeholder: 'Time to answer.' },
    keys: ['reasoning_budget_message'],
    auto: () => 'none',
    value: (d) => str(d.reasoning_budget_message),
    patch: textPatch('reasoning_budget_message'),
  },
  {
    id: 'extra', section: 'raw', name: 'Extra arguments', flag: 'argv',
    desc: 'Appended last; wins over the same flag above.',
    editor: { kind: 'text', placeholder: '--no-warmup' },
    keys: ['extra_args'],
    auto: () => 'none',
    value: (d) => joinArgv(d.extra_args ?? []),
    patch: (raw) => {
      const tokens = raw.trim() ? tokenizeArgv(raw.trim()) : [];
      return { extra_args: tokens.length ? tokens : undefined };
    },
  },
  {
    id: 'env', section: 'raw', name: 'Environment', flag: 'env',
    desc: 'Variables for the llama-server process, as KEY=VALUE pairs.',
    editor: { kind: 'text', placeholder: 'GGML_CUDA_GRAPHS=1' },
    keys: ['env'],
    auto: () => 'none',
    value: (d) => envText(d.env),
    patch: (raw) => {
      const env: Record<string, string> = {};
      for (const token of raw.trim() ? tokenizeArgv(raw.trim()) : []) {
        const at = token.indexOf('=');
        if (at <= 0) return null;
        env[token.slice(0, at)] = token.slice(at + 1);
      }
      return { env: Object.keys(env).length ? env : undefined };
    },
  },
];

function specSet(c: LoadConsole): boolean {
  const type = c.deps.getDraft()?.spec_type;
  return Boolean(type && type !== 'none');
}

/** Which draft keys a launch flag comes from, for marking user-set lines in the command. */
const FLAG_KEYS: Record<string, Array<keyof LlamaServeSettings>> = {
  '-c': ['ctx_pin'],
  '--lazy-mode': ['lazy_mode'],
  '--cache-type-k': ['cache_type_pin', 'cache_type_k'],
  '--cache-type-v': ['cache_type_pin', 'cache_type_v'],
  '-ngl': ['n_gpu_layers_pin'],
  '--fit': ['n_gpu_layers_pin'],
  '-b': ['batch_size'],
  '-ub': ['ubatch_size'],
  '-t': ['threads'],
  '--parallel': ['parallel'],
  '--kv-unified': ['kv_unified'],
  '--no-kv-unified': ['kv_unified'],
  '--flash-attn': ['flash_attn'],
  '-ctxcp': ['ctx_checkpoints'],
  '--context-shift': ['context_shift'],
  '--swa-full': ['swa_full'],
  '--no-kv-offload': ['kv_offload'],
  '--spec-type': ['spec_type'],
  '--spec-draft-model': ['spec_draft_model'],
  '--spec-draft-ngl': ['spec_draft_ngl'],
  '--spec-draft-n-max': ['spec_draft_n_max'],
  '--spec-draft-n-min': ['spec_draft_n_min'],
  '--spec-draft-p-min': ['spec_draft_p_min'],
  '--mlock': ['mlock'],
  '--no-mmap': ['no_mmap'],
  '-s': ['seed'],
  '--chat-template': ['chat_template'],
  '--chat-template-file': ['chat_template_file'],
  '--reasoning-budget-message': ['reasoning_budget_message'],
  '--rope-freq-base': ['rope_freq_base'],
  '--rope-freq-scale': ['rope_freq_scale'],
  '--device': ['device'],
  '--split-mode': ['split_mode'],
  '--tensor-split': ['tensor_split'],
  '--main-gpu': ['main_gpu'],
  '--n-cpu-moe': ['n_cpu_moe'],
  '--mmproj': ['fast_images'],
};
/** Flags Auto decides on its own. */
const PLANNED_FLAGS = new Set(['-c', '--cache-type-k', '-ngl', '--fit', '--fit-target', '--no-mmproj-offload', '--spec-type']);
/** Minnow plumbing, not settings. */
const HIDDEN_FLAGS = new Set(['--port', '--host', '--alias', '-m', '--model']);

// ── the console ─────────────────────────────────────────────────────────────

const selectedSections = new Map<string, string>();

class LoadConsole {
  readonly modelId: string;
  private state: LaunchPreviewState = { preview: null, pending: true, error: null };
  /** The latest preview as drawn; rows read it for live descriptions. */
  view: View | null = null;
  private query = '';
  // Basic
  private readonly meterBar = el('div', 'lc-meter__bar');
  private readonly meterKey = el('div', 'lc-meter__key');
  private readonly meterLabel = el('span', 'lc-label', 'Graphics memory');
  private readonly meterHw = el('span', 'lc-meter__hw');
  private readonly ctxBadge = el('div', 'lc-ctx__badge');
  private readonly ctxReadout = el('span', 'lc-ctx__readout');
  private readonly ctxUnit = el('span', 'lc-ctx__unit', 'tokens');
  private readonly ctxPlain = el('p', 'lc-ctx__plain');
  private readonly ctxTrack = el('div', 'lc-ctx__track');
  private readonly ctxFill = el('div', 'lc-ctx__fill');
  private readonly ctxOver = el('div', 'lc-ctx__over');
  private readonly ctxMarker = el('div', 'lc-ctx__marker');
  private readonly ctxRange = el('input', 'lc-ctx__range models-field__range') as HTMLInputElement;
  private readonly ctxTicks = el('div', 'lc-ctx__ticks');
  private readonly ctxNote = el('div', 'lc-ctx__note');
  private readonly imagesBody = el('div', 'lc-images');
  private readonly precisionFlag = el('span', 'lc-mono lc-muted');
  private readonly precisionButtons = new Map<string, HTMLButtonElement>();
  private readonly precisionHelp = el('p', 'lc-help');
  private readonly stats = el('div', 'lc-stats');
  private readonly banner = el('div', 'lc-banner-host');
  private readonly status = el('p', 'lc-status');
  // Advanced
  private readonly nav = el('nav', 'lc-nav__list');
  private readonly sectionHead = el('div', 'lc-section__head');
  private readonly rowsHost = el('div', 'lc-rows');
  private readonly command = el('div', 'lc-command');
  private readonly reasons = el('ol', 'lc-reasons');
  private readonly advancedFoot = el('span', 'lc-mono lc-muted');
  private rowEls = new Map<string, { row: HTMLElement; sync: () => void }>();
  private ctxDragging = false;

  constructor(
    readonly deps: LoadConsoleDeps,
    private readonly basic: HTMLElement,
    private readonly advanced: HTMLElement,
  ) {
    this.modelId = deps.model.id;
    this.buildBasic();
    this.buildAdvanced();
  }

  private draft(): LlamaServeSettings {
    return settingsForDraft(this.deps.getDraft());
  }

  /** Apply a change, save it, and ask for a new plan. */
  change(patch: LlamaServeSettings): void {
    this.deps.setDraft(applyDraftPatch(this.deps.getDraft(), patch));
    this.update();
  }

  update(): void {
    if (!this.basic.isConnected && !this.advanced.isConnected && this.view) return;
    const draft = this.draft();
    this.state = launchPreviewFor(
      this.deps.model,
      draft,
      (this.deps.hardware as unknown as Record<string, unknown>) ?? undefined,
    );
    this.view = this.state.preview ? buildView(this.state.preview, draft) : null;
    this.basic.classList.toggle('is-pending', this.state.pending);
    this.advanced.classList.toggle('is-pending', this.state.pending);
    this.syncChrome(draft);
    this.syncBasic();
    this.syncAdvanced();
  }

  private syncChrome(draft: LlamaServeSettings): void {
    const changed = changedSettingKeys(draft).length;
    this.deps.tabCount.textContent = changed ? String(changed) : '';
    this.deps.resetButton.disabled = changed === 0;
    this.deps.footerNote.textContent = changed
      ? `${changed} ${changed === 1 ? 'change' : 'changes'} from Auto. Saved; applies on your next load.`
      : 'Everything on Auto. Changes save automatically and apply on your next load.';
    this.deps.footerNote.classList.toggle('is-changed', changed > 0);
  }

  // ── Basic ────────────────────────────────────────────────────────────────

  private buildBasic(): void {
    const meter = el('section', 'lc-meter');
    meter.setAttribute('aria-label', 'Graphics memory');
    const meterHead = el('div', 'lc-row-head');
    meterHead.append(this.meterLabel, this.meterHw);
    this.meterBar.setAttribute('role', 'img');
    meter.append(meterHead, this.meterBar, this.meterKey);

    const columns = el('div', 'lc-columns');

    // Context
    const ctx = el('section', 'lc-ctx');
    const ctxHead = el('div', 'lc-row-head lc-row-head--control');
    ctxHead.append(el('span', 'lc-label', 'Context length'), this.ctxBadge);
    const readout = el('div', 'lc-ctx__value');
    this.ctxReadout.id = 'lcContextReadout';
    readout.append(this.ctxReadout, this.ctxUnit);
    this.ctxRange.type = 'range';
    this.ctxRange.min = '0';
    this.ctxRange.max = String(CONTEXT_SLIDER_POSITIONS);
    this.ctxRange.step = '1';
    this.ctxRange.setAttribute('aria-label', 'Context length in tokens');
    this.ctxRange.setAttribute('aria-describedby', 'lcContextReadout');
    this.ctxRange.addEventListener('pointerdown', () => {
      this.ctxDragging = true;
    });
    this.ctxRange.addEventListener('input', () => {
      if (!this.view) return;
      const { min, max } = this.sliderBounds();
      this.pinContext(sliderPositionToContext(Number(this.ctxRange.value), min, max));
    });
    // One position is a fraction of a grid step near the top, so arrows move by the grid instead.
    this.ctxRange.addEventListener('keydown', (event) => {
      const dir = event.key === 'ArrowRight' || event.key === 'ArrowUp'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 0;
      if (!dir || !this.view) return;
      event.preventDefault();
      const { min, max } = this.sliderBounds();
      const next = stepContext(this.shownPerSlot, dir, min, max);
      this.ctxRange.value = String(contextToSliderPosition(next, min, max));
      this.pinContext(next);
      this.update();
    });
    this.ctxRange.addEventListener('change', () => {
      this.ctxDragging = false;
      this.update();
    });
    this.ctxRange.addEventListener('blur', () => {
      this.ctxDragging = false;
    });
    this.ctxMarker.append(el('span', 'lc-ctx__marker-label'), el('span', 'lc-ctx__marker-line'));
    this.ctxTrack.append(el('div', 'lc-ctx__rail'), this.ctxOver, this.ctxFill, this.ctxMarker, this.ctxRange);
    ctx.append(ctxHead, readout, this.ctxPlain, this.ctxTrack, this.ctxTicks, this.ctxNote);

    // Images + memory detail
    const side = el('section', 'lc-side');
    side.append(this.imagesBody);
    const precisionHead = el('div', 'lc-row-head');
    precisionHead.append(el('span', 'lc-label', 'Memory detail'), this.precisionFlag);
    const segmented = el('div', 'lc-segmented');
    segmented.setAttribute('role', 'group');
    segmented.setAttribute('aria-label', 'Memory detail');
    for (const option of PRECISIONS) {
      const button = el('button', 'lc-segmented__btn', option.label);
      button.type = 'button';
      button.addEventListener('click', () => {
        this.change({ cache_type_pin: option.id === 'auto' ? undefined : option.id });
      });
      this.precisionButtons.set(option.id, button);
      segmented.append(button);
    }
    side.append(precisionHead, segmented, this.precisionHelp);

    columns.append(ctx, side);
    this.basic.append(this.banner, meter, el('div', 'lc-divider'), columns, el('div', 'lc-spacer'), this.stats, this.status);
  }

  private syncBasic(): void {
    const v = this.view;
    this.syncBanner();
    this.status.textContent = this.state.error && !v ? `Could not plan this load: ${this.state.error}` : '';
    this.status.hidden = !this.status.textContent;
    if (!v) {
      this.meterHw.textContent = 'Measuring free memory…';
      this.meterBar.replaceChildren(el('div', 'lc-meter__seg lc-meter__seg--loading'));
      this.meterKey.replaceChildren();
      this.ctxReadout.textContent = '—';
      this.ctxRange.disabled = true;
      return;
    }
    this.ctxRange.disabled = false;
    this.syncMeter(v);
    if (!this.ctxDragging) this.syncContext(v);
    this.syncImages(v);
    this.syncPrecision(v);
    this.syncStats(v);
  }

  private syncBanner(): void {
    const serve = this.deps.serve;
    const plan = this.view?.preview.plan;
    const settings = serve?.status === 'running' ? serve.llamaSettings : null;
    const running = settings && Number(settings.ctx) > 0
      ? { ctx: Number(settings.ctx), cache_type: String(settings.cache_type_k ?? settings.cache_type ?? '') }
      : null;
    if (!running || !plan) {
      this.banner.replaceChildren();
      return;
    }
    const differs = running.ctx !== plan.ctx || (running.cache_type !== '' && running.cache_type !== plan.cache_type);
    if (!differs) {
      this.banner.replaceChildren();
      return;
    }
    const box = el('div', 'lc-banner');
    const text = el('p', 'lc-banner__text');
    text.append(
      'Running now with ',
      el('strong', undefined, `${tokensText(running.ctx)} tokens at ${running.cache_type}`),
      '. These settings load ',
      el('strong', undefined, `${tokensText(plan.ctx)} at ${plan.cache_type}`),
      '.',
    );
    box.append(icon('refresh'), text);
    if (this.deps.onReload) {
      const reload = el('button', 'lc-link', 'Reload now');
      reload.type = 'button';
      reload.addEventListener('click', () => this.deps.onReload?.());
      box.append(reload);
    }
    this.banner.replaceChildren(box);
  }

  private syncMeter(v: View): void {
    const hw = v.preview.hardware;
    this.meterLabel.textContent = v.cpu ? 'System memory' : 'Graphics memory';
    const parts: string[] = [];
    if (!v.cpu && hw.gpuName) parts.push(hw.gpuName);
    if (v.totalGb > 0) parts.push(`${Math.round(v.totalGb)} GB`);
    if (v.measured) {
      const free = Number(hw.freeVramGb) + hw.residentGb;
      parts.push(`${free.toFixed(1)} GB free, measured just now`);
    } else if (!v.cpu) {
      parts.push('free memory not measured');
    }
    this.meterHw.textContent = parts.join(' · ');
    const sum = v.segments.reduce((total, s) => total + s.gb, 0);
    const scale = Math.max(v.totalGb, sum, 0.001);
    const bars: HTMLElement[] = [];
    const keys: HTMLElement[] = [];
    for (const s of v.segments) {
      if (s.gb > 0) {
        const seg = el('div', `lc-meter__seg lc-meter__seg--${s.id}`);
        seg.style.width = `${((s.gb / scale) * 100).toFixed(2)}%`;
        const share = s.gb / scale;
        if (s.inside && share > (s.id === 'conversation' ? 0.1 : 0.07)) seg.textContent = s.inside;
        bars.push(seg);
      }
      if (s.id === 'unused' && s.gb <= 0) continue;
      const item = el('span', 'lc-meter__item');
      item.append(el('span', `lc-meter__swatch lc-meter__swatch--${s.id}`), s.name, el('span', 'lc-mono lc-ink', s.note ?? gbText(s.gb)));
      keys.push(item);
    }
    if (v.tableGb > 0) {
      const item = el('span', 'lc-meter__item');
      item.title = v.tableOnDisk
        ? 'Read from disk as replies need it; holds no RAM. Change it in Advanced → GPU & placement.'
        : 'Held in system RAM. Change it in Advanced → GPU & placement.';
      item.append(
        el('span', 'lc-meter__swatch lc-meter__swatch--table'),
        'N-gram table',
        el('span', 'lc-mono lc-ink', v.tableOnDisk ? 'on disk' : `${gbText(v.tableGb)} in RAM`),
      );
      keys.push(item);
    }
    if (v.offHostGb > 0) {
      const item = el('span', 'lc-meter__item lc-meter__item--warning');
      item.append(el('span', 'lc-meter__swatch lc-meter__swatch--spill'), 'In system RAM', el('span', 'lc-mono lc-ink', gbText(v.offHostGb)));
      keys.push(item);
    }
    this.meterBar.replaceChildren(...bars);
    this.meterBar.setAttribute(
      'aria-label',
      v.segments.filter((s) => s.gb > 0).map((s) => `${s.name} ${gbText(s.gb)}`).join(', '),
    );
    this.meterKey.replaceChildren(...keys);
  }

  private sliderBounds(): { min: number; max: number } {
    const max = contextSliderMax(this.deps.trainCtx);
    return { min: Math.min(CONTEXT_SLIDER_MIN, max), max };
  }

  /** Per-slot context the slider shows now: the pin while dragging, else the plan's. */
  private shownPerSlot = 0;

  private pinContext(perSlot: number): void {
    this.paintContext(perSlot, true);
    this.deps.setDraft(applyDraftPatch(this.deps.getDraft(), { ctx_pin: perSlot * (this.view?.slots ?? 1) }));
  }

  private syncContext(v: View): void {
    const plan = v.preview.plan;
    const { min, max } = this.sliderBounds();
    const pinned = this.draft().ctx_pin != null;
    this.ctxBadge.replaceChildren();
    if (pinned) {
      const autoPerSlot = v.preview.alternatives.autoCtxPerSlot;
      const back = el('button', 'lc-link', autoPerSlot ? `Back to Auto · ${kText(autoPerSlot)}` : 'Back to Auto');
      back.type = 'button';
      back.addEventListener('click', () => this.change({ ctx_pin: undefined }));
      this.ctxBadge.append(back);
    } else {
      this.ctxBadge.append(el('span', 'lc-badge', 'AUTO'));
    }
    this.ctxRange.value = String(contextToSliderPosition(snapCtxPerSlot(plan.ctxPerSlot, max), min, max));
    this.paintContext(plan.ctxPerSlot, false);
    // 4k, 16k, 64k, 256k, 1M: even steps on the log track.
    const ticks = contextSliderTicks(min, max).map((tokens) => {
      const tick = el('span', undefined, kText(tokens));
      tick.style.left = `${(contextToSliderPosition(tokens, min, max) / CONTEXT_SLIDER_POSITIONS) * 100}%`;
      return tick;
    });
    this.ctxTicks.replaceChildren(...ticks);
  }

  /** Readout, fill and note for a context; `live` while dragging, before the plan comes back. */
  private paintContext(perSlot: number, live: boolean): void {
    const v = this.view;
    if (!v) return;
    const { min, max } = this.sliderBounds();
    const pct = (tokens: number): number =>
      (contextToSliderPosition(Math.max(min, Math.min(max, tokens)), min, max) / CONTEXT_SLIDER_POSITIONS) * 100;
    this.shownPerSlot = perSlot;
    const fit = v.fitPerSlot;
    const total = perSlot * v.slots;
    this.ctxReadout.textContent = tokensText(perSlot);
    this.ctxUnit.textContent = v.slots > 1 ? `tokens per slot · ${tokensText(total)} in all` : 'tokens';
    this.ctxPlain.textContent = plainContext(perSlot);
    this.ctxRange.setAttribute('aria-valuetext', `${tokensText(perSlot)} tokens`);
    const fitAt = pct(fit);
    const at = pct(perSlot);
    this.ctxFill.style.width = `${Math.min(at, fitAt)}%`;
    this.ctxOver.style.left = `${fitAt}%`;
    this.ctxOver.style.width = `${Math.max(0, at - fitAt)}%`;
    const showMarker = fit > 0 && fit <= max;
    this.ctxMarker.hidden = !showMarker;
    this.ctxMarker.style.left = `${fitAt}%`;
    (this.ctxMarker.firstChild as HTMLElement).textContent = `fits ${kText(fit)}`;
    this.ctxTrack.style.setProperty('--lc-fit', `${fitAt}%`);

    const plan = v.preview.plan;
    const over = live ? perSlot > fit : v.offHostGb > 0;
    if (over) {
      const box = el('div', 'lc-warning');
      const amount = live ? '' : `${gbText(v.offHostGb)} of the model`;
      box.append(
        icon('triangle-warning'),
        el(
          'span',
          undefined,
          live
            ? 'Past the marker, part of the model moves to system RAM and replies slow down.'
            : plan.pinned?.ctx
              ? `${amount} runs from system RAM to make room. Replies slow down; stay at the marker to keep it all on the card.`
              : `Auto moved ${amount} to system RAM to reach this context. Replies are slower than with everything on the card.`,
        ),
      );
      this.ctxNote.replaceChildren(box);
    } else if (!plan.fits) {
      this.ctxNote.replaceChildren(el('div', 'lc-warning', plan.reason));
    } else {
      const trained = this.deps.trainCtx ? `Trained to ${tokensText(this.deps.trainCtx)} tokens. ` : '';
      this.ctxNote.replaceChildren(el('p', 'lc-help lc-help--quiet', `${trained}Past the marker, part of the model moves to system RAM and replies slow down.`));
    }
  }

  private syncImages(v: View): void {
    const model = this.deps.model;
    const draft = this.draft();
    if (!model.hasProjector) {
      this.imagesBody.replaceChildren();
      this.imagesBody.hidden = true;
      return;
    }
    this.imagesBody.hidden = false;
    const head = el('div', 'lc-row-head lc-row-head--control');
    head.append(el('span', 'lc-label', 'Images'));
    if (draft.no_mmproj) {
      const on = el('button', 'lc-link', 'Turn vision on');
      on.type = 'button';
      on.addEventListener('click', () => this.change({ no_mmproj: undefined }));
      this.imagesBody.replaceChildren(
        head,
        el('p', 'lc-help', 'Vision is off: this model loads without its image encoder and cannot read pictures.'),
        on,
        el('div', 'lc-divider lc-divider--tight'),
      );
      return;
    }
    const labelId = 'lcFastImagesLabel';
    const helpId = 'lcFastImagesHelp';
    const row = el('div', 'lc-switch-row');
    const label = el('span', 'lc-switch-row__label', 'Fast images');
    label.id = labelId;
    const toggle = createSwitch({
      checked: draft.fast_images === true,
      labelledBy: labelId,
      describedBy: helpId,
      onChange: (checked) => this.change({ fast_images: checked ? true : undefined }),
    });
    row.append(label, toggle.root);
    const plan = v.preview.plan;
    const alt = v.preview.alternatives.projector;
    const projectorGb = gbText(gb(Number(plan.projectorBytes) || 0));
    let cost = '';
    if (plan.mmprojOffload === false && alt?.mmprojOffload === true) {
      const lost = Math.max(0, v.fitPerSlot - alt.maxCtxPerSlot);
      cost = lost > 0 ? ` It costs ${projectorGb}, about ${kText(lost)} tokens of context.` : ` It costs ${projectorGb} of graphics memory.`;
    } else if (plan.mmprojOffload === true && draft.fast_images && alt?.mmprojOffload === false) {
      const lost = Math.max(0, alt.maxCtxPerSlot - v.fitPerSlot);
      cost = lost > 0 ? ` Right now that costs about ${kText(lost)} tokens of context.` : '';
    } else if (plan.mmprojOffload === true) {
      cost = ' There is room for it on the card without costing context, so images are fast already.';
    }
    const help = el(
      'p',
      'lc-help',
      `Keeps the image encoder on the card, so a picture reads in about a second instead of several on the CPU.${cost}`,
    );
    help.id = helpId;
    this.imagesBody.replaceChildren(head, row, help, el('div', 'lc-divider lc-divider--tight'));
  }

  private syncPrecision(v: View): void {
    const plan = v.preview.plan;
    const pin = this.draft().cache_type_pin;
    this.precisionFlag.textContent = `--cache-type ${plan.cache_type}`;
    for (const [id, button] of this.precisionButtons) {
      const on = id === 'auto' ? !pin : pin === id;
      button.setAttribute('aria-pressed', String(on));
    }
    if (!pin) {
      this.precisionHelp.textContent = `Exact when it fits ${kText(plan.goalCtxPerSlot ?? 131072)}, otherwise Balanced if that buys at least a quarter more room. Now: ${KV_LABELS[plan.cache_type] ?? plan.cache_type}.`;
    } else {
      this.precisionHelp.textContent = PRECISIONS.find((p) => p.id === pin)?.help ?? `Set in Advanced: ${pin}.`;
    }
  }

  private syncStats(v: View): void {
    const plan = v.preview.plan;
    const args = v.preview.args;
    const stat = (label: string, value: string, unit: string, tone?: 'warning'): HTMLElement => {
      const cell = el('div', `lc-stat${tone ? ` lc-stat--${tone}` : ''}`);
      const val = el('span', 'lc-stat__value lc-mono', value);
      if (unit) val.append(el('span', 'lc-stat__unit', ` ${unit}`));
      cell.append(el('span', 'lc-stat__label', label), val);
      return cell;
    };
    const spec = argValue(args, '--spec-type');
    const nMax = argText(args, '', '--spec-draft-n-max');
    const cells = [
      v.cpu
        ? stat('Runs on', 'CPU', '')
        : v.offHostGb > 0
          ? stat('Placement', gbText(v.offHostGb), 'in RAM', 'warning')
          : stat('Placement', 'All', 'on the card'),
      typeof spec === 'string' && spec !== 'none'
        ? stat('Drafting', spec === 'draft-mtp' ? 'MTP' : spec, nMax ? `${nMax} tokens` : '')
        : stat('Drafting', 'Off', ''),
      this.deps.loadDurationMs != null
        ? stat('Load time', `~${Math.max(1, Math.round(this.deps.loadDurationMs / 1000))}`, 's')
        : stat('Load time', '—', 'first load'),
      v.cpu
        ? stat('RAM after load', (v.usedAfterLoadGb).toFixed(1), `/ ${Math.round(v.totalGb)} GB`)
        : stat(
          'VRAM after load',
          (v.measured ? v.usedAfterLoadGb : Number(plan.vramGb) || 0).toFixed(1),
          `/ ${Math.round(v.totalGb)} GB`,
        ),
    ];
    this.stats.replaceChildren(...cells);
  }

  // ── Advanced ─────────────────────────────────────────────────────────────

  private buildAdvanced(): void {
    const grid = el('div', 'lc-console');
    const side = el('aside', 'lc-nav');
    const search = el('label', 'lc-search');
    const input = el('input', 'lc-search__input') as HTMLInputElement;
    input.type = 'search';
    input.placeholder = 'Search settings or flags';
    input.setAttribute('aria-label', 'Search settings or flags');
    input.value = this.query;
    input.addEventListener('input', () => {
      this.query = input.value.trim().toLowerCase();
      this.renderRows();
      this.syncNav();
    });
    search.append(icon('search'), input);
    side.append(
      search,
      this.nav,
      el('p', 'lc-help lc-help--quiet lc-nav__foot', 'A dot marks a section you changed. Everything else follows Auto and adjusts to your hardware on every load.'),
    );

    const main = el('div', 'lc-section');
    main.append(this.sectionHead, this.rowsHost);

    const aside = el('aside', 'lc-explain');
    const commandHead = el('div', 'lc-row-head');
    const copy = el('button', 'lc-link lc-link--quiet', 'Copy');
    copy.type = 'button';
    copy.addEventListener('click', () => {
      const args = this.view?.preview.args;
      if (!args) return;
      void navigator.clipboard?.writeText(`llama-server ${joinArgv(args)}`).then(() => {
        copy.textContent = 'Copied';
        window.setTimeout(() => {
          copy.textContent = 'Copy';
        }, 1200);
      });
    });
    commandHead.append(el('span', 'lc-label', 'Launch command'), copy);
    aside.append(commandHead, this.command, el('span', 'lc-label lc-label--spaced', 'Why Auto chose this'), this.reasons, this.advancedFoot);
    grid.append(side, main, aside);
    this.advanced.append(grid);
    this.renderRows();
  }

  private section(): string {
    return selectedSections.get(this.modelId) ?? 'memory';
  }

  private visibleRows(): RowDef[] {
    return ROWS.filter((row) => !row.visible || row.visible(this, this.view));
  }

  private isSet(row: RowDef, draft: LlamaServeSettings): boolean {
    if (row.id === 'uma') return Boolean(draft.env?.GGML_CUDA_ENABLE_UNIFIED_MEMORY);
    if (row.id === 'env') {
      const rest = { ...(draft.env ?? {}) };
      delete rest.GGML_CUDA_ENABLE_UNIFIED_MEMORY;
      return Object.keys(rest).length > 0;
    }
    return row.keys.some((key) => draft[key] !== undefined);
  }

  private syncNav(): void {
    const draft = this.draft();
    const rows = this.visibleRows();
    const current = this.section();
    const buttons = SECTIONS.map((section) => {
      const inSection = rows.filter((row) => row.section === section.id);
      const button = el('button', 'lc-nav__item');
      button.type = 'button';
      if (!this.query && section.id === current) button.setAttribute('aria-current', 'page');
      const dot = el('span', 'lc-dot');
      dot.classList.toggle('is-on', inSection.some((row) => this.isSet(row, draft)));
      button.append(el('span', 'lc-nav__label', section.label), dot, el('span', 'lc-mono lc-nav__count', String(inSection.length)));
      button.addEventListener('click', () => {
        selectedSections.set(this.modelId, section.id);
        this.query = '';
        const search = this.advanced.querySelector<HTMLInputElement>('.lc-search__input');
        if (search) search.value = '';
        this.renderRows();
        this.syncNav();
      });
      return button;
    });
    this.nav.replaceChildren(...buttons);
  }

  private renderRows(): void {
    const all = this.visibleRows();
    const sectionId = this.section();
    const section = SECTIONS.find((s) => s.id === sectionId) ?? SECTIONS[0];
    const query = this.query;
    const rows = query
      ? all.filter((row) => {
          const desc = typeof row.desc === 'function' ? row.desc(this) : row.desc;
          return `${row.name} ${row.flag} ${desc}`.toLowerCase().includes(query);
        })
      : all.filter((row) => row.section === section.id);
    this.sectionHead.replaceChildren(
      el('h3', 'lc-section__title', query ? `Results for “${query}”` : section.label),
      el('span', 'lc-muted', query ? `${rows.length} ${rows.length === 1 ? 'setting' : 'settings'}` : section.blurb),
    );
    this.rowEls = new Map();
    const nodes = rows.map((row) => {
      const built = this.buildRow(row);
      this.rowEls.set(row.id, built);
      return built.row;
    });
    if (!nodes.length) nodes.push(el('p', 'lc-help lc-help--quiet', 'No setting matches. Anything llama-server takes can go in Escape hatch → Extra arguments.'));
    this.rowsHost.replaceChildren(...nodes);
    for (const built of this.rowEls.values()) built.sync();
  }

  private buildRow(def: RowDef): { row: HTMLElement; sync: () => void } {
    const row = el('div', 'lc-setting');
    row.dataset.setting = def.id;
    const text = el('div', 'lc-setting__text');
    const head = el('div', 'lc-setting__head');
    const dot = el('span', 'lc-dot');
    const nameId = `lcSetting-${def.id}`;
    const name = el('span', 'lc-setting__name', def.name);
    name.id = nameId;
    head.append(dot, name, el('span', 'lc-mono lc-setting__flag', def.flag));
    const desc = el('p', 'lc-setting__desc');
    text.append(head, desc);
    const valueBox = el('div', 'lc-setting__value');
    const reset = el('button', 'lc-link lc-setting__action', 'Reset');
    reset.type = 'button';
    reset.setAttribute('aria-label', `Reset ${def.name} to Auto`);
    row.append(text, valueBox, reset);

    const editorDef = (): Editor => (typeof def.editor === 'function' ? def.editor(this) : def.editor);

    const clear = (): void => {
      valueBox.classList.remove('is-invalid');
      if (def.id === 'uma') {
        this.change(def.patch('off', this) ?? {});
        return;
      }
      const patch: LlamaServeSettings = {};
      for (const key of def.keys) (patch as Record<string, unknown>)[key] = undefined;
      this.change(patch);
    };
    reset.addEventListener('click', clear);

    // Every row is its own editor: typing or picking a value sets it, emptying it (or picking
    // the auto entry) puts it back on Auto.
    const commit = (raw: string): void => {
      if (!raw.trim()) {
        if (this.isSet(def, this.draft())) clear();
        return;
      }
      const patch = def.patch(raw, this);
      if (!patch) {
        valueBox.classList.add('is-invalid');
        return;
      }
      valueBox.classList.remove('is-invalid');
      this.change(patch);
    };

    let control: HTMLInputElement | HTMLSelectElement | null = null;
    let controlKey = '';
    const tag = el('span', 'lc-tag');

    const build = (set: boolean, current: string, autoText: string): HTMLInputElement | HTMLSelectElement => {
      const e = editorDef();
      if (e.kind === 'select') {
        const select = el('select', 'lc-setting__input lc-mono') as HTMLSelectElement;
        const options = [{ value: '', label: `auto · ${autoText}` }, ...e.options];
        if (current && !options.some((o) => o.value === current)) options.push({ value: current, label: current });
        for (const option of options) {
          const node = el('option', undefined, option.label) as HTMLOptionElement;
          node.value = option.value;
          select.append(node);
        }
        select.value = set ? current : '';
        select.addEventListener('change', () => commit(select.value));
        return select;
      }
      const input = el('input', 'lc-setting__input lc-mono') as HTMLInputElement;
      input.type = e.kind === 'number' ? 'number' : 'text';
      if (e.kind === 'number') {
        if (e.min != null) input.min = String(e.min);
        if (e.step != null) input.step = String(e.step);
        input.inputMode = 'numeric';
      }
      input.placeholder = autoText || (e.kind === 'text' ? e.placeholder ?? '' : '');
      input.value = set ? current : '';
      input.addEventListener('change', () => commit(input.value));
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') input.blur();
      });
      return input;
    };

    const sync = (): void => {
      const draft = this.draft();
      const set = this.isSet(def, draft);
      const v = this.view;
      const autoText = v ? def.auto(v, this) : '…';
      row.classList.toggle('is-set', set);
      dot.classList.toggle('is-on', set);
      desc.textContent = typeof def.desc === 'function' ? def.desc(this) : def.desc;
      reset.hidden = !set;
      tag.textContent = set ? 'SET' : 'AUTO';
      const current = set ? def.value(draft, this) : '';
      // Leave the control alone while it has focus: rebuilding it would drop what is being typed.
      if (control && valueBox.contains(document.activeElement)) {
        if (control.tagName === 'INPUT') (control as HTMLInputElement).placeholder = autoText;
        return;
      }
      const key = `${set}|${current}|${autoText}`;
      if (control && key === controlKey) return;
      controlKey = key;
      control = build(set, current, autoText);
      control.setAttribute('aria-labelledby', nameId);
      control.setAttribute('aria-description', set ? 'Set by you' : `On Auto: ${autoText}`);
      valueBox.replaceChildren(control, tag);
    };
    return { row, sync };
  }

  private syncAdvanced(): void {
    // Rows that appear or disappear with the draft (draft model, multi-GPU) need a rebuild.
    const ids = this.visibleRows().map((row) => row.id).join('|');
    if (ids !== this.advanced.dataset.rows) {
      this.advanced.dataset.rows = ids;
      this.renderRows();
    } else {
      for (const built of this.rowEls.values()) built.sync();
    }
    this.syncNav();
    this.syncCommand();
    this.syncReasons();
    const v = this.view;
    this.advancedFoot.textContent = v
      ? v.cpu
        ? `RAM after load ≈ ${v.usedAfterLoadGb.toFixed(1)} / ${Math.round(v.totalGb)} GB`
        : `VRAM after load ≈ ${(v.measured ? v.usedAfterLoadGb : Number(v.preview.plan.vramGb) || 0).toFixed(1)} / ${Math.round(v.totalGb)} GB`
      : '';
  }

  private syncCommand(): void {
    const v = this.view;
    if (!v) {
      this.command.replaceChildren(el('span', 'lc-muted', 'Planning…'));
      return;
    }
    const draft = this.draft();
    const args = v.preview.args;
    const extra = new Set(draft.extra_args ?? []);
    const lines: HTMLElement[] = [];
    const modelPath = argValue(args, '-m', '--model');
    const first = el('div', 'lc-command__line');
    first.append(
      el('span', 'lc-command__bin', 'llama-server'),
      el('span', 'lc-command__val', typeof modelPath === 'string' ? `-m ${basename(modelPath)}` : ''),
    );
    lines.push(first);
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i];
      if (!isFlag(flag)) continue;
      const values: string[] = [];
      while (i + 1 < args.length && !isFlag(args[i + 1])) {
        values.push(args[i + 1]);
        i += 1;
      }
      if (HIDDEN_FLAGS.has(flag)) continue;
      const byUser = extra.has(flag) || (FLAG_KEYS[flag] ?? []).some((key) => draft[key] !== undefined);
      const line = el('div', `lc-command__line lc-command__line--arg${byUser ? ' is-user' : ''}`);
      const shown = values.map((value) => (/[\\/]/.test(value) && value.length > 24 ? basename(value) : value)).join(' ');
      const note = byUser ? 'you' : PLANNED_FLAGS.has(flag) ? 'auto' : '';
      line.append(el('span', 'lc-command__flag', flag), el('span', 'lc-command__val', shown), el('span', 'lc-command__note', note));
      line.title = [flag, ...values].join(' ');
      lines.push(line);
    }
    this.command.replaceChildren(...lines);
  }

  private syncReasons(): void {
    const v = this.view;
    if (!v) {
      this.reasons.replaceChildren();
      return;
    }
    const plan = v.preview.plan;
    const alt = v.preview.alternatives;
    const hw = v.preview.hardware;
    const draft = this.draft();
    const items: Array<Array<string | HTMLElement>> = [];
    const strong = (text: string): HTMLElement => el('strong', undefined, text);
    if (v.cpu) {
      items.push(['This engine runs on the CPU, so Auto plans against ', strong(gbText(v.totalGb)), ' of system RAM.']);
    } else if (v.measured) {
      const resident = hw.residentGb > 0 ? `, counting the ${gbText(hw.residentGb)} this model holds now, since a reload replaces it` : '';
      items.push([
        'llama.cpp reported ',
        strong(gbText(Number(hw.freeVramGb) + hw.residentGb)),
        ` free${resident}. Auto keeps `,
        strong(gbText(v.preview.marginGb)),
        ' back so the desktop cannot push the model off the card.',
      ]);
    } else {
      items.push(['Free graphics memory was not measured, so Auto plans against the card’s ', strong(gbText(v.totalGb)), '.']);
    }
    const spilled = !draft.ctx_pin && Number(plan.expertsOnHostGb) > 0;
    if (draft.cache_type_pin) {
      items.push(['You set the KV cache to ', strong(plan.cache_type), '; Auto sizes the context around it.']);
    } else if (spilled) {
      items.push([
        'With every expert on the card only ',
        strong(kText(v.fitPerSlot)),
        ` tokens fit, so Auto moves ${gbText(Number(plan.expertsOnHostGb))} of experts to system RAM and plans `,
        strong(kText(plan.ctxPerSlot)),
        ` at ${plan.cache_type}.`,
      ]);
    } else if (alt.f16MaxCtxPerSlot && plan.cache_type !== 'f16') {
      const ratio = v.fitPerSlot / Math.max(1, alt.f16MaxCtxPerSlot);
      items.push([
        `f16 fits ${kText(alt.f16MaxCtxPerSlot)} tokens, ${plan.cache_type} fits `,
        strong(kText(v.fitPerSlot)),
        `: ${ratio.toFixed(1)}× the room, over the 1.25× bar.`,
      ]);
    } else {
      items.push([`${plan.cache_type} fits `, strong(kText(v.fitPerSlot)), ' tokens, so Auto keeps full precision.']);
    }
    if (draft.ctx_pin) {
      items.push([
        'You set the context to ',
        strong(tokensText(plan.ctx)),
        alt.autoCtx ? `; Auto would load ${tokensText(alt.autoCtx)}.` : '.',
      ]);
    }
    if (Number(plan.projectorBytes) > 0 && typeof plan.mmprojOffload === 'boolean') {
      if (plan.mmprojOffload === false && alt.projector) {
        const lost = Math.max(0, v.fitPerSlot - alt.projector.maxCtxPerSlot);
        items.push([`The image encoder on the card would cost ${kText(lost)} tokens, so it runs from RAM.`]);
      } else if (plan.mmprojOffload && draft.fast_images) {
        items.push(['Fast images keeps the image encoder on the card.']);
      } else if (plan.mmprojOffload) {
        items.push(['The image encoder fits on the card without costing context.']);
      }
    }
    const spec = argValue(v.preview.args, '--spec-type');
    if (spec === 'draft-mtp' && !draft.spec_type) {
      const n = argText(v.preview.args, '2', '--spec-draft-n-max');
      const t = argText(v.preview.args, '', '--spec-draft-type-k');
      items.push([`MTP heads found: drafts ${n} tokens${t ? ` with a ${t} draft cache` : ''}.`]);
    }
    if (v.tableGb > 0) {
      const table = strong(gbText(v.tableGb));
      if (draft.lazy_mode === 'off' || (!v.tableOnDisk && !draft.no_mmap)) {
        items.push(['The ', table, ' n-gram table is held in system RAM, so no reply waits on the disk.']);
      } else if (!v.tableOnDisk) {
        items.push(['With memory-mapping off, the ', table, ' n-gram table is held in system RAM.']);
      } else if (draft.lazy_mode === 'on') {
        items.push(['The ', table, ' n-gram table is read from disk as replies need it, so it holds no RAM.']);
      } else {
        items.push(['The ', table, ' n-gram table is over 4 GB, so llama.cpp reads it from disk as replies need it instead of holding it in RAM.']);
      }
    }
    if (v.offHostGb > 0) {
      items.push([strong(gbText(v.offHostGb)), ' of the model runs from system RAM; llama.cpp --fit picks which layers.']);
    }
    if (v.preview.warning) items.push([v.preview.warning]);
    this.reasons.replaceChildren(
      ...items.map((parts, index) => {
        const li = el('li', 'lc-reason');
        const body = el('span');
        body.append(...parts);
        li.append(el('span', 'lc-mono lc-reason__n', String(index + 1)), body);
        return li;
      }),
    );
  }
}
