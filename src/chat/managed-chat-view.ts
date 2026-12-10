let mountedChatId = '';
const listeners = new Set<(chatId: string) => void>();
export interface ManagedChatMetadataChange { baseline?: boolean }
const metadataListeners = new Set<(chatId: string, metadata?: ManagedChatMetadataChange) => void>();
export function notifyManagedChatMetadata(chatId: string, metadata?: ManagedChatMetadataChange): void {
  for (const listener of metadataListeners) { try { listener(chatId, metadata); } catch (error) { console.error('[chats] metadata view update failed', error); } }
}
export function subscribeManagedChatMetadata(listener: (chatId: string, metadata?: ManagedChatMetadataChange) => void): () => void {
  metadataListeners.add(listener); return () => metadataListeners.delete(listener);
}
export function notifyManagedChatView(chatId: string): void {
  if (mountedChatId === chatId) return;
  mountedChatId = chatId;
  for (const listener of listeners) listener(chatId);
}
export function getManagedChatView(): string { return mountedChatId; }
export function subscribeManagedChatView(listener: (chatId: string) => void): () => void {
  listeners.add(listener); return () => listeners.delete(listener);
}

// Secondary surfaces (the Agents panel, side chats) each claim the chat they
// show. Several can be open at once in different docks, so claims are counted.
const embeddedClaims = new Map<string, number>();
const embeddedListeners = new Set<() => void>();
function notifyEmbedded(): void {
  for (const listener of embeddedListeners) listener();
}
export function getEmbeddedManagedChatViews(): string[] { return [...embeddedClaims.keys()]; }
/** Watch one chat's full live output while the main thread stays mounted. */
export function claimEmbeddedManagedChatView(chatId: string): () => void {
  if (!chatId) return () => {};
  const count = embeddedClaims.get(chatId) ?? 0;
  embeddedClaims.set(chatId, count + 1);
  if (!count) notifyEmbedded();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (embeddedClaims.get(chatId) ?? 1) - 1;
    if (remaining > 0) { embeddedClaims.set(chatId, remaining); return; }
    embeddedClaims.delete(chatId);
    notifyEmbedded();
  };
}
export function subscribeEmbeddedManagedChatView(listener: () => void): () => void {
  embeddedListeners.add(listener);
  return () => embeddedListeners.delete(listener);
}
export function resetEmbeddedManagedChatViewsForTests(): void {
  if (!embeddedClaims.size) return;
  embeddedClaims.clear();
  notifyEmbedded();
}
