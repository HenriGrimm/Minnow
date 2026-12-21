/**
 * Where a chat link opens while the phone app is mounted. Shared surfaces (the
 * Lead's update lines and strips, Lead start) ask here first so they push the
 * phone thread instead of foregrounding desktop Code. Kept tiny so desktop code
 * can import it without loading the phone app.
 */

type PhoneChatOpener = (chatId: string) => void;

let opener: PhoneChatOpener | null = null;

export function setPhoneChatOpener(next: PhoneChatOpener | null): void {
  opener = next;
}

/** Open the chat as a phone thread. False when the phone app is not mounted. */
export function openChatOnPhone(chatId: string): boolean {
  if (!opener || !chatId) return false;
  opener(chatId);
  return true;
}
