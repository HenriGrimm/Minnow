export function filePreviewHttpError(status: number): string {
  if (status === 404) return 'File not found in this checkout. It may have been moved or deleted.';
  if (status === 401) return 'This session could not access the file. Reconnect and try again.';
  if (status === 403) return 'Permission denied for this file preview.';
  return `Could not load the file preview (HTTP ${status}).`;
}

/** An image element hides the HTTP status. Check only on failure. */
export async function diagnoseImagePreviewFailure(src: string): Promise<string> {
  try {
    const response = await fetch(src, { cache: 'no-store', signal: AbortSignal.timeout(5_000) });
    void response.body?.cancel().catch(() => {});
    if (!response.ok) return filePreviewHttpError(response.status);
    return 'Could not display this image. The file may be damaged or use an unsupported format.';
  } catch {
    return 'Could not reach the file preview service. Try opening the file again.';
  }
}
