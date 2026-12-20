import { MAX_PERSISTED_IMAGE_BYTES } from './attachment-image';
import { readFileAsDataUrl } from './read-file-as-data-url';

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const MAX_CANVAS_SIDE = 8192;
const MAX_CANVAS_PIXELS = 16 * 1024 * 1024;

/** Fit the inline copy of an already captured PNG, leaving small images byte-for-byte intact. */
export async function fitScreenshotDataUrl(dataUrl: string, maxChars: number, signal: AbortSignal): Promise<string> {
  if (dataUrl.length <= maxChars) return dataUrl;
  if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) throw new Error('Expected a PNG screenshot');
  const binary = atob(dataUrl.slice(PNG_DATA_URL_PREFIX.length));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const fitted = await fitScreenshot(new Blob([bytes], { type: 'image/png' }), signal, maxChars);
  return readFileAsDataUrl(fitted, signal);
}

/** Try a full-resolution lossless encode first, then resize from the original pixels. */
export async function fitScreenshot(file: Blob, signal?: AbortSignal, maxDataUrlChars = MAX_PERSISTED_IMAGE_BYTES): Promise<Blob> {
  const maxPngBytes = Math.floor((maxDataUrlChars - PNG_DATA_URL_PREFIX.length) / 4) * 3;
  if (maxPngBytes <= 0) throw new Error('No room for image');
  signal?.throwIfAborted();
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  try {
    signal?.throwIfAborted();
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas is unavailable');
    let scale = Math.min(1, MAX_CANVAS_SIDE / Math.max(bitmap.width, bitmap.height),
      Math.sqrt(MAX_CANVAS_PIXELS / (bitmap.width * bitmap.height)));
    for (let attempt = 0; attempt < 6; attempt++) {
      canvas.width = Math.max(1, Math.floor(bitmap.width * scale));
      canvas.height = Math.max(1, Math.floor(bitmap.height * scale));
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
      signal?.throwIfAborted();
      if (!blob?.size) break;
      if (blob.size <= maxPngBytes) return blob;
      scale *= Math.max(0.5, Math.min(0.9, 0.95 * Math.sqrt(maxPngBytes / blob.size)));
    }
    throw new Error('Could not fit image');
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}
