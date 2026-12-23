import { PROJECT_DROP_ROW, PROJECT_FILE_DRAG, type ProjectFileDelivery } from '../../electron/project-file-gesture';
import { isNativeWorkspaceDrag } from '../attachments/native-file-drag';
import { isImageFilePath, mimeTypeForImagePath } from '../attachments/image-path';
import { workspacePathsEqual } from '../lib/normalize-workspace-path';
import { chatReadOnlyReason } from '../state/chat-relationships';
import { findChatById, sessionState } from '../state/sessions';
import { getViewWorkspacePath } from '../state/view-workspace';
import { showToast } from './toast';

function accepts(chatId: string, destination: string) {
  const chat = findChatById(chatId);
  return !!chat && workspacePathsEqual(chat.workspacePath ?? '', destination) && !chatReadOnlyReason(chat);
}

/** Only the receiving view owns its composer. No path, link, or source scope
 * reaches the conversation; switching away cancels the normal attachment reads. */
export async function receiveProjectFiles({ chatId, destination, attachments }: ProjectFileDelivery) {
  const previous = sessionState?.activeId;
  const current = () => workspacePathsEqual(destination, getViewWorkspacePath()) && accepts(chatId, destination)
    && (sessionState?.activeId === previous || sessionState?.activeId === chatId);
  const [{ switchToCodeChat }, { launchApp }, { addAttachments }] = await Promise.all([
    import('../os/chat-launch'), import('../os/router'), import('../attachments/store'),
  ]);
  if (!current()) throw new Error('This conversation cannot receive files.');
  launchApp('code', { codeSection: 'chat' });
  await switchToCodeChat(chatId, { isCurrent: current });
  if (!current() || sessionState?.activeId !== chatId) throw new Error('Chat changed. Drop the files again.');
  await addAttachments(attachments.map(({ name, bytes }) =>
    new File([bytes], name, { type: isImageFilePath(name) ? mimeTypeForImagePath(name) : '' })));
}

export function mountProjectFileDrops(inWindow: (path: string) => boolean) {
  const api = window.minnow?.window;
  const finish = api?.finishProjectDrag;
  if (!finish) return () => {};
  const off = api.onProjectFiles?.(delivery => {
    void receiveProjectFiles(delivery).catch(error => showToast(String(error), 'error'));
  });

  let active: HTMLElement | undefined;
  function highlight(row?: HTMLElement) {
    if (active === row) return;
    active?.classList.remove('project-file-drop-target');
    active = row;
    active?.classList.add('project-file-drop-target');
  }
  const clear = () => highlight();
  const handle = (event: DragEvent) => {
    const transfer = event.dataTransfer;
    if (!event.isTrusted || !transfer || !(event.target instanceof Element) ||
        !(transfer.types.includes(PROJECT_FILE_DRAG) || isNativeWorkspaceDrag(transfer))) return;
    const row = event.target.closest<HTMLElement>(PROJECT_DROP_ROW);
    const chatId = row?.dataset.chatId;
    const destination = chatId ? findChatById(chatId)?.workspacePath : row?.dataset.projectDrop;
    if (!row || !destination || !inWindow(destination) ||
        (chatId ? !accepts(chatId, destination) : workspacePathsEqual(destination, getViewWorkspacePath()))) {
      clear();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    transfer.dropEffect = 'copy';
    if (event.type === 'dragover') return highlight(row);
    clear();
    void finish(destination, chatId).then(({ error, copied }) => {
      if (error) showToast(error, 'error');
      else if (copied) showToast(copied === 1 ? 'File copied.' : copied + ' files copied.');
    }).catch(() => showToast('Could not drop files.', 'error'));
  };
  function leave(event: DragEvent) {
    if (!(event.relatedTarget instanceof Node) || !active?.contains(event.relatedTarget)) clear();
  }
  document.addEventListener('dragover', handle, true);
  document.addEventListener('drop', handle, true);
  document.addEventListener('dragleave', leave, true);
  document.addEventListener('dragend', clear, true);
  return () => {
    off?.();
    clear();
    document.removeEventListener('dragover', handle, true);
    document.removeEventListener('drop', handle, true);
    document.removeEventListener('dragleave', leave, true);
    document.removeEventListener('dragend', clear, true);
  };
}
