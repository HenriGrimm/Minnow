/**
 * Strict text decoding for every path that writes a file back.
 *
 * Decoding a Latin-1, Windows-1252 or UTF-16 file as UTF-8 swaps each byte it
 * cannot read for U+FFFD, and writing that text back damages the file without
 * a trace. Edit paths (agent text tools, apply_patch, the editor) decode here
 * and refuse anything that is not UTF-8 instead of guessing a code page.
 */

/** Leading bytes inspected for the NUL layout that marks UTF-16 without a BOM. */
const NUL_SAMPLE_BYTES = 8192;

/** @type {Record<string, string>} */
const LABELS = {
  'utf-16le': 'UTF-16 LE text',
  'utf-16be': 'UTF-16 BE text',
  'utf-32le': 'UTF-32 LE text',
  'utf-32be': 'UTF-32 BE text',
  'legacy-8bit': 'text in a legacy 8-bit encoding (probably Latin-1 or Windows-1252)',
  binary: 'binary data',
};

/** @param {Uint8Array} bytes @returns {string | null} */
function encodingFromBom(bytes) {
  const [a, b, c, d] = bytes;
  if (a === 0xff && b === 0xfe && c === 0 && d === 0) return 'utf-32le';
  if (a === 0 && b === 0 && c === 0xfe && d === 0xff) return 'utf-32be';
  if (a === 0xff && b === 0xfe) return 'utf-16le';
  if (a === 0xfe && b === 0xff) return 'utf-16be';
  return null;
}

/**
 * UTF-16 without a BOM puts a NUL in every other byte of Latin text; any other
 * NUL layout is binary.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function encodingFromNulLayout(bytes) {
  const length = Math.min(bytes.length, NUL_SAMPLE_BYTES);
  let even = 0;
  let odd = 0;
  for (let i = 0; i < length; i += 1) {
    if (bytes[i] !== 0) continue;
    if (i % 2 === 0) even += 1;
    else odd += 1;
  }
  const pairs = Math.max(1, Math.floor(length / 2));
  if (odd >= pairs * 0.3 && even <= odd * 0.1) return 'utf-16le';
  if (even >= pairs * 0.3 && odd <= even * 0.1) return 'utf-16be';
  return 'binary';
}

/** @param {string} encoding */
function refused(encoding) {
  return { ok: false, encoding, label: LABELS[encoding] ?? LABELS.binary };
}

/**
 * Decode bytes as UTF-8 only when that is lossless.
 *
 * A UTF-8 byte-order mark stays in the text (so writing the text back keeps
 * it) unless `stripBom` is set, which matches what `Response.text()` returns.
 *
 * @param {Uint8Array} bytes
 * @param {{ stripBom?: boolean }} [options]
 */
export function decodeUtf8Strict(bytes, options = {}) {
  const fromBom = encodingFromBom(bytes);
  if (fromBom) return refused(fromBom);
  if (bytes.indexOf(0) !== -1) return refused(encodingFromNulLayout(bytes));
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: !options.stripBom });
    return { ok: true, text: decoder.decode(bytes) };
  } catch {
    return refused('legacy-8bit');
  }
}

/**
 * Best-effort text for showing (never saving) a file `decodeUtf8Strict` refused.
 *
 * @param {Uint8Array} bytes
 * @param {string} encoding
 * @returns {string}
 */
export function decodeForDisplay(bytes, encoding) {
  const label = encoding === 'legacy-8bit' ? 'windows-1252' : encoding;
  if (label !== 'binary') {
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      // Runtimes without this decoder (UTF-32 is rarely built in) fall through.
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}
