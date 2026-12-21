/** Reads a File as a data URL (used for images). */
export function readFileAsDataUrl(file: Blob, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const onAbort = () => reader.abort();
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    reader.onload = () => { cleanup(); resolve(String(reader.result ?? '')); };
    reader.onerror = () => { cleanup(); reject(reader.error ?? new Error('Failed to read file')); };
    reader.onabort = () => { cleanup(); reject(new DOMException('File read canceled', 'AbortError')); };
    if (signal?.aborted) { reject(new DOMException('File read canceled', 'AbortError')); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    reader.readAsDataURL(file);
  });
}
