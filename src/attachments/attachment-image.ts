/**
 * One accessor for the pixels a composer attachment carries.
 *
 * Three attachment kinds hold image bytes under three different field names —
 * a dropped/pasted file (`dataUrl`), a Design Mode element pick (`croppedDataUrl`),
 * and a design annotation (`compositedDataUrl`). Every send, estimate, and render
 * path reads them through here so none can quietly handle only two of the three.
 */

import type { Attachment } from './types';

/** Encoded image budget per message; also enforced by the chat server. */
export const MAX_PERSISTED_IMAGE_BYTES = 6 * 1024 * 1024;
export const IMAGE_BUDGET_ERROR = 'Images are too large for one message. Remove an image or send them separately.';

export function attachmentsExceedImageBudget(attachments: Attachment[]): boolean {
  return attachments.reduce((sum, attachment) => sum + (attachmentImageDataUrl(attachment)?.length ?? 0), 0)
    > MAX_PERSISTED_IMAGE_BYTES;
}

/** Image data URL for this attachment, or undefined when it carries no pixels. */
export function attachmentImageDataUrl(att: Attachment): string | undefined {
  if (att.kind === 'image') return att.dataUrl;
  if (att.kind === 'elementRef') return att.croppedDataUrl;
  if (att.kind === 'designRef') return att.compositedDataUrl;
  return undefined;
}

/** True when any of these attachments carries image bytes. */
export function attachmentsHaveImages(attachments: Attachment[]): boolean {
  return attachments.some((att) => Boolean(attachmentImageDataUrl(att)));
}
