import { MAX_PERSISTED_IMAGE_BYTES } from './attachment-image';

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const MAX_PNG_BYTES = Math.floor((MAX_PERSISTED_IMAGE_BYTES - PNG_DATA_URL_PREFIX.length) / 4) * 3;
const MAX_CANVAS_SIDE = 8192;
const MAX_CANVAS_PIXELS = 16 * 1024 * 1024;

/** Try a full-resolution lossless encode first, then resize from the original pixels. */
export async function fitScreenshot(file: File, signal?: AbortSignal): Promise<Blob> {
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
      if (blob.size <= MAX_PNG_BYTES) return blob;
      scale *= Math.max(0.5, Math.min(0.9, 0.95 * Math.sqrt(MAX_PNG_BYTES / blob.size)));
    }
    throw new Error('Could not fit image');
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}
