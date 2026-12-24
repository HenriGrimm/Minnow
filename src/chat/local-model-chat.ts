import { isOwnModelServer } from '../providers/provider-host';
import { getCachedProviderList } from '../providers/store';
import type { Chat } from '../types';

const LIBRARY_PROVIDER_ID = 'minnow-library';

/** Provider the chat's current turn actually uses: a pool or library pick resolves to one. */
function turnProviderId(chat: Chat): string {
  const execution = chat.agentExecution;
  return execution?.resolvedModel?.providerId ?? execution?.modelSelection?.providerId ?? chat.providerId ?? '';
}

/** True when a provider id names a model server the user runs, Minnow's own included. */
export function isOwnModelProviderId(providerId: string | null | undefined): boolean {
  if (!providerId) return false;
  if (providerId === LIBRARY_PROVIDER_ID) return true;
  const provider = getCachedProviderList()?.providers.find(row => row.id === providerId);
  return isOwnModelServer(provider ?? { id: providerId, baseUrl: '' });
}

/** True while this chat's turn runs on the user's own hardware, where reading a prompt can take minutes. */
export function chatRunsLocalModel(chat: Chat | null | undefined): boolean {
  return chat ? isOwnModelProviderId(turnProviderId(chat)) : false;
}
