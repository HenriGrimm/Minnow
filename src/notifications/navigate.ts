/**
 * Open a notification target: foreground app + optional chat deep-link.
 */

import { getAppById } from '../os/app-registry';
import { getAppUnavailableReason, isAppAvailable } from '../os/app-preferences';
import { launchApp } from '../os/router';
import type { AppId } from '../os/types';
import { acknowledgeChatViewed } from './acknowledge';
import { markNotificationRead } from './store';
import type { NotificationRecord } from './types';

async function toastUnavailableApp(appId: AppId): Promise<void> {
  const reason = getAppUnavailableReason(appId);
  if (!reason) return;
  const name = getAppById(appId)?.name ?? 'That app';
  const { showToast } = await import('../ui/toast');
  showToast(`${name} is not available in this build.`, 'error');
}

/** Launch the owning app and switch to the linked chat when present. */
export async function openNotificationTarget(record: NotificationRecord): Promise<void> {
  const { isMobileShell } = await import('../mobile/mode');
  if (isMobileShell()) {
    const { openMobileNotificationTarget } = await import('../mobile/shell');
    if (await openMobileNotificationTarget(record)) return;
  }
  // Automation runs open in the Automations hub, not as a Code chat.
  if (record.kind === 'scheduler' && record.appId === 'scheduler' && record.jobId) {
    if (record.chatId?.trim()) acknowledgeChatViewed(record.chatId);
    else markNotificationRead(record.id);
    const runId = record.activityId?.startsWith('scheduler:') ? record.activityId.slice('scheduler:'.length) : undefined;
    const { openAutomationRun } = await import('../ui/scheduler-page');
    await openAutomationRun(record.jobId, runId);
    return;
  }

  if (record.chatId?.trim()) {
    acknowledgeChatViewed(record.chatId);
  } else {
    markNotificationRead(record.id);
  }

  if (record.chatId) {
    const { launchCodeWithChat } = await import('../os/chat-launch');
    await launchCodeWithChat(record.chatId);
    if (record.activityId?.startsWith('request:')) {
      const { focusManagedChatRequest } = await import('../ui/managed-chat-requests');
      await focusManagedChatRequest(record.chatId, record.activityId.slice('request:'.length));
    }
    return;
  }

  if (record.kind === 'device_request') {
    const { openSettings } = await import('../ui/settings-page');
    openSettings('devices');
    return;
  }

  if (record.kind === 'synthesis') {
    launchApp('brain', { brainSection: 'proposals' });
    return;
  }

  if (!isAppAvailable(record.appId)) {
    await toastUnavailableApp(record.appId);
    return;
  }

  launchApp(record.appId);
}
