/**
 * A chat that is moving, or has moved, to another computer takes no new work
 * here: a message accepted halfway would exist on only one of them.
 */

/** A lost connection must not lock a chat for good. */
const LOCK_MS = 30 * 60_000;

/** @type {Map<string, { moveId: string, until: number }>} */
const moving = new Map();

/** @returns {boolean} false when another move holds the chat */
export function lockMovingChat(chatId, moveId, now = Date.now()) {
  const held = moving.get(chatId);
  if (held && held.moveId !== moveId && held.until > now) return false;
  moving.set(chatId, { moveId, until: now + LOCK_MS });
  return true;
}

export function unlockMovingChat(chatId, moveId) {
  if (moving.get(chatId)?.moveId === moveId) moving.delete(chatId);
}

/**
 * Why this chat takes no new work, or null.
 * @param {string} chatId
 * @param {{ name?: string } | null | undefined} movedTo
 */
export function movedChatBlocker(chatId, movedTo, now = Date.now()) {
  if (movedTo?.name) return `This chat continues on ${movedTo.name}.`;
  const held = moving.get(chatId);
  if (!held) return null;
  if (held.until <= now) { moving.delete(chatId); return null; }
  return 'This chat is being moved to another computer.';
}
