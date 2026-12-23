/**
 * SHA-256 as lowercase hex.
 *
 * SubtleCrypto only exists in secure contexts. A phone paired over the home
 * network loads Minnow from `http://<lan-ip>`, where `crypto.subtle` is
 * undefined, so fall back to the bundled pure-JS implementation there.
 */
export async function sha256Hex(data: Uint8Array | ArrayBuffer): Promise<string> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let digest: Uint8Array;
  if (globalThis.crypto?.subtle) {
    // Web Crypto requires an unshared BufferSource. Copy only shared views.
    const source = bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : new Uint8Array(bytes);
    digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', source));
  } else {
    const { sha256 } = await import('@noble/hashes/sha2.js');
    digest = sha256(bytes);
  }
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
