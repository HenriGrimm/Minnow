export type NonUtf8Encoding = 'utf-16le' | 'utf-16be' | 'utf-32le' | 'utf-32be' | 'legacy-8bit' | 'binary';
export type StrictUtf8Result =
  | { ok: true; text: string }
  | { ok: false; encoding: NonUtf8Encoding; label: string };
export function decodeUtf8Strict(bytes: Uint8Array, options?: { stripBom?: boolean }): StrictUtf8Result;
export function decodeForDisplay(bytes: Uint8Array, encoding: NonUtf8Encoding): string;
