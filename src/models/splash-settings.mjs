/**
 * Splash load settings: what a user may set, what each preset means for a model
 * family, and which controls apply. Shared by the tool server, which launches
 * with them, and the load settings panel, which shows them.
 *
 * A preset never changes the weights. It only changes how a loaded checkpoint
 * runs: cache precision, verification, activations. Which weights to run is the
 * user's choice of download.
 */

export const SPLASH_PRESETS = Object.freeze(['balanced', 'quality', 'performance', 'custom']);
export const SPLASH_KV_FORMATS = Object.freeze(['bf16', 'int8', 'nvfp4', 'q4_gs32_zpf16']);

/** Idle time before the engine gives its weights back. The process and its settings stay. */
export const DEFAULT_IDLE_MINUTES = 20;
/** Largest context Auto picks. Models go further when asked to and memory holds it. */
export const AUTO_CONTEXT_TOKENS = 131_072;
const MIN_AUTO_CONTEXT = 16_384;
const GIB = 1024 ** 3;
/** Engine buffers beside weights, assistant and cache, from Glimmer runs on an M5 Max. */
const ENGINE_OVERHEAD_BYTES = GIB;
/** Upper bound for INT8 cache bytes per token: Qwen4-35B stores 11,040, Glimmer about 6,900. */
const KV_BYTES_PER_TOKEN = 11_040;

/**
 * Settings Minnow has measured on a family, over the engine's own defaults.
 * Glimmer: 24/24 held-out checks with full-precision cache and fixed
 * verification on an M5 Max. Families not listed run on the engine's defaults.
 */
const REFERENCE_PROFILES = Object.freeze({
  'Muse-Glimmer-1.5-30B': Object.freeze({
    kv_format: 'bf16', verify_rows: 'all', neural_engine: false, concurrent: 1, ssd_cache_gb: 0,
    sampling: Object.freeze({ min_p: 0.05, temperature: 1, top_k: 64, top_p: 0.95 }), reasoning_effort: 'xhigh',
  }),
});

const has = (facts, flag) => !facts?.unusable?.includes(flag);

/**
 * Which controls act on this model, by the release's own account of its family.
 * @param {any} facts `facts` of a compatibility answer
 */
export function splashControls(facts) {
  return {
    kvFormats: SPLASH_KV_FORMATS.filter((format) => facts?.kv_formats?.includes(format)),
    neuralEngine: has(facts, '--disable-ane'),
    expertStreaming: Boolean(facts?.experts) && has(facts, '--expert-memory'),
    recurrentState: Boolean(facts?.recurrent_state) && has(facts, '--state-format'),
    vision: Boolean(facts?.vision),
    maxContext: Number(facts?.max_context_tokens) || 0,
    nativeContext: Number(facts?.context_tokens) || 0,
  };
}

const integer = (value, min, max) => {
  const number = Number(value);
  return value !== null && value !== '' && Number.isInteger(number) && number >= min && number <= max ? number : undefined;
};
const amount = (value, min, max) => {
  const number = Number(value);
  return value !== null && value !== '' && Number.isFinite(number) && number >= min && number <= max ? number : undefined;
};

/**
 * Keep only settings Splash understands. Anything else is dropped here, before it is stored.
 * @param {unknown} raw
 */
export function normalizeSplashSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const source = /** @type {Record<string, unknown>} */ (raw);
  const out = {
    preset: SPLASH_PRESETS.includes(/** @type {any} */ (source.preset)) ? source.preset : undefined,
    context: integer(source.context, 1024, 1_048_576),
    max_memory_gb: amount(source.max_memory_gb, 4, 2048),
    kv_format: SPLASH_KV_FORMATS.includes(/** @type {any} */ (source.kv_format)) ? source.kv_format : undefined,
    activations: ['auto', 'bf16'].includes(/** @type {any} */ (source.activations)) ? source.activations : undefined,
    verify_rows: ['auto', 'all'].includes(/** @type {any} */ (source.verify_rows)) ? source.verify_rows : undefined,
    concurrent: integer(source.concurrent, 1, 64),
    prefix_cache: ['shared', 'chat', 'off'].includes(/** @type {any} */ (source.prefix_cache)) ? source.prefix_cache : undefined,
    /** 0 turns the SSD cache off; 'auto' lets the engine size it. */
    ssd_cache_gb: source.ssd_cache_gb === 'auto' ? 'auto' : amount(source.ssd_cache_gb, 0, 1024),
    neural_engine: typeof source.neural_engine === 'boolean' ? source.neural_engine : undefined,
    /** 'auto' streams experts only when they do not fit; 'off' loads them all; a number is GB of RAM. */
    expert_memory: ['auto', 'off'].includes(/** @type {any} */ (source.expert_memory)) ? source.expert_memory : amount(source.expert_memory, 1, 1024),
    /** 0 keeps the model in memory. */
    idle_minutes: integer(source.idle_minutes, 0, 1440),
    vision: typeof source.vision === 'boolean' ? source.vision : undefined,
  };
  return Object.fromEntries(Object.entries(out).filter(([, value]) => value !== undefined));
}

/** Settings a preset owns. Touching one of them turns the preset into Custom. */
export const PRESET_KEYS = Object.freeze(['kv_format', 'activations', 'verify_rows', 'neural_engine']);

/**
 * What a preset sets for a family, before the user's own choices.
 * @param {string} preset
 * @param {string | undefined} family
 * @param {any} facts
 */
export function splashPreset(preset, family, facts) {
  const reference = REFERENCE_PROFILES[/** @type {keyof typeof REFERENCE_PROFILES} */ (family)] ?? {};
  const controls = splashControls(facts);
  const engine = {
    kv_format: 'int8', activations: facts?.activations ?? 'auto', verify_rows: 'auto',
    neural_engine: false, concurrent: 1,
    // Long prompts of a model with an n-gram table keep part of their cache on disk.
    ssd_cache_gb: facts?.ple_table ? 'auto' : 0,
    prefix_cache: 'chat', expert_memory: 'auto', idle_minutes: DEFAULT_IDLE_MINUTES, vision: true,
    default_effort: reference.reasoning_effort,
  };
  const { sampling: _sampling, reasoning_effort: _effort, ...referenceSettings } = reference;
  if (preset === 'performance') {
    return { ...engine, ...referenceSettings, kv_format: 'int8', activations: 'auto', verify_rows: 'auto', neural_engine: controls.neuralEngine };
  }
  if (preset === 'quality') {
    return { ...engine, ...referenceSettings, kv_format: 'bf16', activations: 'bf16', verify_rows: 'all', neural_engine: false, exact_states: controls.recurrentState };
  }
  return { ...engine, ...referenceSettings };
}

/**
 * Sampling to send when a request leaves it out, over the family's published defaults.
 * @param {string | undefined} family
 */
export function splashSamplingDefaults(family) {
  return REFERENCE_PROFILES[/** @type {keyof typeof REFERENCE_PROFILES} */ (family)]?.sampling ?? {};
}

/** Cache bytes per token for a format. BF16 takes about twice INT8, the 4-bit formats about 0.6 of it. */
function kvBytesPerToken(format) {
  return format === 'bf16' ? KV_BYTES_PER_TOKEN * 2 : format === 'int8' ? KV_BYTES_PER_TOKEN : KV_BYTES_PER_TOKEN * 0.6;
}

/**
 * Memory a model needs with a context in use. An estimate: the first load replaces it with the
 * footprint macOS reports.
 * @param {{ weightBytes: number, assistantBytes: number, contextTokens: number, kvFormat?: string }} model
 */
export function estimateSplashMemory({ weightBytes, assistantBytes, contextTokens, kvFormat = 'int8' }) {
  return Math.round((Number(weightBytes) || 0) + (Number(assistantBytes) || 0) + ENGINE_OVERHEAD_BYTES
    + (Number(contextTokens) || 0) * kvBytesPerToken(kvFormat));
}

/**
 * The settings a load runs with: the user's over the preset's over the family's.
 * @param {{ settings?: unknown, family?: string, facts?: any, weightBytes?: number, assistantBytes?: number, budgetBytes?: number }} input
 */
export function resolveSplashSettings({ settings, family, facts, weightBytes = 0, assistantBytes = 0, budgetBytes = 0 }) {
  const user = normalizeSplashSettings(settings);
  const controls = splashControls(facts);
  const preset = /** @type {string} */ (user.preset ?? 'balanced');
  const base = splashPreset(preset === 'custom' ? 'balanced' : preset, family, facts);
  // Outside Custom, a leftover override of a preset's own settings does not apply.
  const chosen = Object.fromEntries(Object.entries(user).filter(([key]) => key !== 'preset' && (preset === 'custom' || !PRESET_KEYS.includes(key))));
  const out = /** @type {Record<string, any>} */ ({ ...base, ...chosen, preset });
  if (controls.kvFormats.length && !controls.kvFormats.includes(out.kv_format)) out.kv_format = controls.kvFormats[0];
  if (!controls.neuralEngine) out.neural_engine = false;
  if (!controls.expertStreaming) delete out.expert_memory;

  const native = controls.nativeContext || AUTO_CONTEXT_TOKENS;
  if (out.context) {
    out.context = Math.min(out.context, controls.maxContext || out.context);
  } else {
    const limit = (Number(out.max_memory_gb) || 0) * GIB || budgetBytes;
    const room = limit ? limit - estimateSplashMemory({ weightBytes, assistantBytes, contextTokens: 0 }) : Infinity;
    const fits = Math.floor(room / out.concurrent / kvBytesPerToken(out.kv_format) / 1024) * 1024;
    const wanted = Math.min(AUTO_CONTEXT_TOKENS, native, controls.maxContext || native, fits);
    // Too little room to judge from here. The engine plans the context itself.
    out.context = wanted >= MIN_AUTO_CONTEXT ? wanted : null;
  }
  return out;
}

const size = (gb) => `${Math.round(gb * 1024)}M`;

/**
 * `splash serve` arguments. Loopback only, no web page, no Hub.
 * @param {{ settings: Record<string, any>, facts?: any, port: number, modelPath: string, assistantDir: string, projector?: string | null, label: string, languageOnly: boolean, sampling?: Record<string, number> }} launch
 */
export function buildSplashArgs({ settings, facts, port, modelPath, assistantDir, projector, label, languageOnly, sampling = {} }) {
  const args = [
    'serve', '--offline', '--no-webui', '--host', '127.0.0.1', '--port', String(port),
    // The API reports the served name, so a chat keeps the model id it was bound to.
    '--model', 'local/model', `--served-model-name=${label}`, '--announce-served-name',
    '--model-dir', modelPath, '--draft-model', assistantDir,
    '--weights', 'original',
    '--kv-format', settings.kv_format,
    '--activations', settings.activations,
    '--verify-rows', settings.verify_rows,
    '--max-concurrent-requests', String(settings.concurrent),
    '--max-context', settings.context ? String(settings.context) : 'auto',
    '--max-cache-disk', settings.ssd_cache_gb === 'auto' ? 'auto' : settings.ssd_cache_gb ? size(settings.ssd_cache_gb) : '0',
    '--idle-release', settings.idle_minutes ? `${settings.idle_minutes}m` : 'off',
    '--shutdown-timeout', '2',
  ];
  if (languageOnly) args.push('--language-only');
  else if (projector) args.push('--mmproj', projector);
  if (settings.default_effort && has(facts, '--default-reasoning-effort')) {
    args.push('--default-reasoning-effort', settings.default_effort);
  }
  if (settings.max_memory_gb) args.push('--max-memory', size(settings.max_memory_gb));
  if (!settings.neural_engine && has(facts, '--disable-ane')) args.push('--disable-ane');
  if (settings.exact_states && has(facts, '--cached-states')) args.push('--cached-states', 'exact');
  if (settings.expert_memory === 'off') args.push('--expert-memory', 'off');
  else if (typeof settings.expert_memory === 'number') args.push('--expert-memory', size(settings.expert_memory));
  for (const [name, value] of Object.entries(sampling)) args.push('--sampling-default', `${name}=${value}`);
  return args;
}
