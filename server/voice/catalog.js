/**
 * The on-device speech models, pinned.
 *
 * Every artifact has a SHA-256 and a byte size. Archives are sherpa-onnx's own
 * release assets (`.tar.bz2`); the Kokoro files come one by one from the
 * sherpa-onnx maintainer's Hugging Face repo at a fixed commit. `urls` is tried
 * in order, so a mirror can go first without touching the rest.
 *
 * Measured on an i9-14900K (4 threads), see documentation/plans/voice-v2.md:
 * - Parakeet 110M decodes 7.4 s of speech in 89 ms; 0.6B v3 3.8 s in 126 ms.
 * - Kokoro fp32 speaks at 0.17 real-time; the int8 build is 3.5× slower on
 *   x86, so the larger fp32 file is the one shipped.
 */

const SHERPA_RELEASES = 'https://github.com/k2-fsa/sherpa-onnx/releases/download';
const KOKORO_REPO = 'https://huggingface.co/csukuangfj/kokoro-multi-lang-v1_0/resolve/f7b96bb6bef5c5da4d3aa4f4e0498fbbf62dc78b';

/**
 * @typedef {object} SpeechFile
 * @property {string} name Path inside the model directory.
 * @property {number} bytes
 * @property {string} [sha256] Checked for downloaded files; archive members are checked by size.
 * @property {string[]} [urls] Present when the file is downloaded on its own.
 */

/**
 * @typedef {object} SpeechModel
 * @property {string} id
 * @property {'dictation' | 'speech'} kind
 * @property {string} label
 * @property {string} detail
 * @property {string} licence
 * @property {string} attribution
 * @property {{ urls: string[], sha256: string, bytes: number, root: string } | null} archive
 * @property {SpeechFile[]} files
 */

/** @type {Readonly<Record<string, SpeechModel>>} */
export const SPEECH_MODELS = Object.freeze({
  'dictation-en': {
    id: 'dictation-en',
    kind: 'dictation',
    label: 'English dictation',
    detail: 'Parakeet TDT 110M',
    licence: 'CC-BY-4.0',
    attribution: 'NVIDIA Parakeet TDT 110M (CC-BY-4.0), ONNX export by k2-fsa sherpa-onnx',
    archive: {
      urls: [`${SHERPA_RELEASES}/asr-models/sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8.tar.bz2`],
      sha256: 'f628312e9fdf8686374cb01a69425c41732529d540860311f16f37cbc32cfe9b',
      bytes: 108_035_095,
      root: 'sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8',
    },
    files: [
      { name: 'encoder.int8.onnx', bytes: 131_113_202 },
      { name: 'decoder.int8.onnx', bytes: 3_955_863 },
      { name: 'joiner.int8.onnx', bytes: 1_411_403 },
      { name: 'tokens.txt', bytes: 9_953 },
    ],
  },
  'dictation-multilingual': {
    id: 'dictation-multilingual',
    kind: 'dictation',
    label: 'Multilingual dictation',
    detail: 'Parakeet TDT 0.6B v3',
    licence: 'CC-BY-4.0',
    attribution: 'NVIDIA Parakeet TDT 0.6B v3 (CC-BY-4.0), ONNX export by k2-fsa sherpa-onnx',
    archive: {
      urls: [`${SHERPA_RELEASES}/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2`],
      sha256: 'a2bc508667e1016024d4a335627c1f3d866a0b9e70a2279fed299b18e756e3d1',
      bytes: 488_251_891,
      root: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
    },
    files: [
      { name: 'encoder.int8.onnx', bytes: 653_312_901 },
      { name: 'decoder.int8.onnx', bytes: 11_845_274 },
      { name: 'joiner.int8.onnx', bytes: 6_355_277 },
      { name: 'tokens.txt', bytes: 93_939 },
    ],
  },
  'speech-kokoro': {
    id: 'speech-kokoro',
    kind: 'speech',
    label: 'Read-aloud voices',
    detail: 'Kokoro 82M v1.0',
    licence: 'Apache-2.0',
    attribution: 'Kokoro-82M v1.0 by hexgrad (Apache-2.0), ONNX export by k2-fsa sherpa-onnx',
    archive: null,
    files: [
      {
        name: 'model.onnx',
        bytes: 325_560_556,
        sha256: 'b40f62b166ac8164b0627ef48a0b358eda0985e272fb03ef5252e7206305da11',
        urls: [`${KOKORO_REPO}/model.onnx`],
      },
      {
        name: 'voices.bin',
        bytes: 28_200_960,
        sha256: '1c5a5b983d3d50d8586d437a51f3faa2da7919ce76a013c081e65671a3447c29',
        urls: [`${KOKORO_REPO}/voices.bin`],
      },
      {
        name: 'tokens.txt',
        bytes: 687,
        sha256: '6ebb6bb288f20f3ae8d004d3c2ca27697da27c037d75e81a60e2a6a663f95425',
        urls: [`${KOKORO_REPO}/tokens.txt`],
      },
      {
        name: 'LICENSE',
        bytes: 11_358,
        sha256: 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30',
        urls: [`${KOKORO_REPO}/LICENSE`],
      },
    ],
  },
});

/** Languages the multilingual Parakeet model hears (it detects which one on its own). */
export const MULTILINGUAL_DICTATION_LANGUAGES = Object.freeze({
  bg: 'Bulgarian',
  cs: 'Czech',
  da: 'Danish',
  de: 'German',
  el: 'Greek',
  en: 'English',
  es: 'Spanish',
  et: 'Estonian',
  fi: 'Finnish',
  fr: 'French',
  hr: 'Croatian',
  hu: 'Hungarian',
  it: 'Italian',
  lt: 'Lithuanian',
  lv: 'Latvian',
  mt: 'Maltese',
  nl: 'Dutch',
  pl: 'Polish',
  pt: 'Portuguese',
  ro: 'Romanian',
  ru: 'Russian',
  sk: 'Slovak',
  sl: 'Slovenian',
  sv: 'Swedish',
  uk: 'Ukrainian',
});

/**
 * Kokoro speaker ids (sherpa-onnx scripts/kokoro/v1.0/generate_voices_bin.py).
 * Only the English voices are offered: the phonemizer Minnow ships is English.
 */
export const SPEECH_VOICES = Object.freeze([
  { id: 'af_heart', sid: 3, name: 'Heart', accent: 'American', gender: 'female' },
  { id: 'af_bella', sid: 2, name: 'Bella', accent: 'American', gender: 'female' },
  { id: 'af_nicole', sid: 6, name: 'Nicole', accent: 'American', gender: 'female' },
  { id: 'af_sarah', sid: 9, name: 'Sarah', accent: 'American', gender: 'female' },
  { id: 'af_nova', sid: 7, name: 'Nova', accent: 'American', gender: 'female' },
  { id: 'af_sky', sid: 10, name: 'Sky', accent: 'American', gender: 'female' },
  { id: 'af_alloy', sid: 0, name: 'Alloy', accent: 'American', gender: 'female' },
  { id: 'af_aoede', sid: 1, name: 'Aoede', accent: 'American', gender: 'female' },
  { id: 'af_jessica', sid: 4, name: 'Jessica', accent: 'American', gender: 'female' },
  { id: 'af_kore', sid: 5, name: 'Kore', accent: 'American', gender: 'female' },
  { id: 'af_river', sid: 8, name: 'River', accent: 'American', gender: 'female' },
  { id: 'am_michael', sid: 16, name: 'Michael', accent: 'American', gender: 'male' },
  { id: 'am_fenrir', sid: 14, name: 'Fenrir', accent: 'American', gender: 'male' },
  { id: 'am_puck', sid: 18, name: 'Puck', accent: 'American', gender: 'male' },
  { id: 'am_adam', sid: 11, name: 'Adam', accent: 'American', gender: 'male' },
  { id: 'am_echo', sid: 12, name: 'Echo', accent: 'American', gender: 'male' },
  { id: 'am_eric', sid: 13, name: 'Eric', accent: 'American', gender: 'male' },
  { id: 'am_liam', sid: 15, name: 'Liam', accent: 'American', gender: 'male' },
  { id: 'am_onyx', sid: 17, name: 'Onyx', accent: 'American', gender: 'male' },
  { id: 'bf_emma', sid: 21, name: 'Emma', accent: 'British', gender: 'female' },
  { id: 'bf_isabella', sid: 22, name: 'Isabella', accent: 'British', gender: 'female' },
  { id: 'bf_alice', sid: 20, name: 'Alice', accent: 'British', gender: 'female' },
  { id: 'bf_lily', sid: 23, name: 'Lily', accent: 'British', gender: 'female' },
  { id: 'bm_george', sid: 26, name: 'George', accent: 'British', gender: 'male' },
  { id: 'bm_fable', sid: 25, name: 'Fable', accent: 'British', gender: 'male' },
  { id: 'bm_daniel', sid: 24, name: 'Daniel', accent: 'British', gender: 'male' },
  { id: 'bm_lewis', sid: 27, name: 'Lewis', accent: 'British', gender: 'male' },
]);

export const DEFAULT_SPEECH_VOICE = 'af_heart';

/** @param {string} id */
export function findSpeechVoice(id) {
  return SPEECH_VOICES.find((voice) => voice.id === id) ?? SPEECH_VOICES[0];
}

/** eSpeak NG language for a voice: British voices read with British phonemes. */
export function phonemeLanguageForVoice(id) {
  return findSpeechVoice(id).accent === 'British' ? 'en' : 'en-us';
}

/** @param {string} id */
export function getSpeechModel(id) {
  return Object.prototype.hasOwnProperty.call(SPEECH_MODELS, id) ? SPEECH_MODELS[id] : null;
}

/** Bytes a model downloads. */
export function downloadBytes(model) {
  if (model.archive) return model.archive.bytes;
  return model.files.reduce((sum, file) => sum + file.bytes, 0);
}

/** Bytes a model takes on disk once installed. */
export function installedBytes(model) {
  return model.files.reduce((sum, file) => sum + file.bytes, 0);
}

/**
 * The dictation model for a language and accuracy choice. English uses the
 * small model unless "Higher accuracy" is on; every other supported language
 * uses the multilingual one. An unsupported language returns null.
 * @param {string} language Two-letter code.
 * @param {boolean} highAccuracy
 */
export function dictationModelFor(language, highAccuracy) {
  const code = String(language || 'en').toLowerCase().slice(0, 2);
  if (code === 'en' && !highAccuracy) return 'dictation-en';
  if (Object.prototype.hasOwnProperty.call(MULTILINGUAL_DICTATION_LANGUAGES, code)) return 'dictation-multilingual';
  return null;
}
