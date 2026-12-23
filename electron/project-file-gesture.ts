/// <reference lib="dom" />
export const PROJECT_FILE_DRAG = 'application/x-minnow-project-drag';
export const PROJECT_DROP_ROW = '#chatList .chat-item-row[data-chat-id], #chatList .sidebar-lead__row[data-chat-id], #chatList .needs-you-card[data-chat-id], #chatList .ws-heading, .ws-strip .ws-tab';

export interface ProjectFileRequest {
  paths: string[];
  root?: string;
  destination: string;
  chatId?: string;
  nativePaths?: string[];
}
export interface ProjectFileDelivery {
  destination: string;
  chatId: string;
  attachments: { name: string; bytes: Uint8Array<ArrayBuffer> }[];
}
export interface ProjectFileResult { error?: string; copied?: number }

/** Isolated preload world. A renderer cannot manufacture a gesture by setting
 * MIME data, calling a bridge method outside dispatch, or replaying a drop. */
export function projectFileGesture(
  host: Window,
  nativePath: (file: File) => string,
  submit: (request: ProjectFileRequest) => Promise<ProjectFileResult>,
) {
  let start: DragEvent | undefined;
  let pending: { paths: string[]; root?: string; nonce: string } | undefined;
  let drop: DragEvent | undefined;
  function reset() { start = pending = drop = undefined; }
  host.addEventListener('dragstart', event => {
    reset();
    if (event.isTrusted) start = event;
  }, true);
  host.addEventListener('drop', event => {
    if (event.isTrusted) drop = event;
    setTimeout(reset, 0);
  }, true);
  host.addEventListener('dragend', reset, true);
  host.addEventListener('pointerdown', reset, true);
  return {
    beginProjectDrag(paths: string[], root?: string) {
      if (!start?.eventPhase || !start.dataTransfer) return;
      const nonce = crypto.randomUUID();
      start.dataTransfer.setData(PROJECT_FILE_DRAG, nonce);
      pending = { paths: [...paths], root, nonce };
      start = undefined;
    },
    finishProjectDrag(destination: string, chatId?: string): Promise<ProjectFileResult> {
      const event = drop;
      const source = pending;
      reset();
      const transfer = event?.dataTransfer;
      const row = event?.target instanceof Element && event.target.closest<HTMLElement>(PROJECT_DROP_ROW);
      if (event?.eventPhase && transfer && source && row && row.dataset.chatId === chatId &&
        (chatId || row.dataset.projectDrop === destination)) {
        const { nonce, ...file } = source;
        if (transfer.getData(PROJECT_FILE_DRAG) === nonce) return submit({ ...file, destination, chatId });
        // Chromium replaces the tree's drag with an OS file drag. Main compares
        // every actual file path with the recorded, independently resolved source.
        const nativePaths = Array.from(transfer.files, nativePath);
        if (nativePaths.length && nativePaths.every(Boolean)) return submit({ ...file, nativePaths, destination, chatId });
      }
      return Promise.resolve({ error: 'Drag the file again from this project.' });
    },
  };
}
