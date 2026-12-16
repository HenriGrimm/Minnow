/**
 * Background commands that died after the agent was told they started.
 *
 * The early-exit watch (terminal-runner `watchBackgroundStart`) covers the
 * first seconds. A dev server that crashes later used to vanish without a
 * word; the next turn of the chat that started it now says so, once.
 * Pure state, so the chat preparation bundle can import it.
 */

/** @typedef {{ runId: string, command: string, exitCode: number | null, finishedAt: number, tail: string }} BackgroundExitNotice */

/** @type {Map<string, BackgroundExitNotice[]>} */
const pendingByChat = new Map();
const MAX_PER_CHAT = 5;

/**
 * @param {string} chatId
 * @param {BackgroundExitNotice} notice
 */
export function recordBackgroundExit(chatId, notice) {
  if (!chatId) return;
  const list = pendingByChat.get(chatId) ?? [];
  list.push(notice);
  pendingByChat.set(chatId, list.slice(-MAX_PER_CHAT));
}

/**
 * Return and clear the notices for a chat.
 * @param {string} chatId
 * @returns {BackgroundExitNotice[]}
 */
export function takeBackgroundExitNotices(chatId) {
  const list = pendingByChat.get(chatId) ?? [];
  pendingByChat.delete(chatId);
  return list;
}

/**
 * Forget one run's notice (its tool result already reported the exit).
 * @param {string} chatId
 * @param {string} runId
 */
export function dropBackgroundExitNotice(chatId, runId) {
  const list = (pendingByChat.get(chatId) ?? []).filter((notice) => notice.runId !== runId);
  if (list.length) pendingByChat.set(chatId, list);
  else pendingByChat.delete(chatId);
}

/**
 * Turn-context text for the notices, or ''.
 * @param {BackgroundExitNotice[]} notices
 */
export function formatBackgroundExitNotices(notices) {
  if (!notices.length) return '';
  const blocks = notices.map((notice) => {
    const at = new Date(notice.finishedAt).toISOString().slice(11, 19);
    const head = `- \`${notice.command}\` (runId ${notice.runId}) exited with code ${notice.exitCode ?? 'unknown'} at ${at} UTC.`;
    return notice.tail ? `${head}\n  Last lines:\n${notice.tail.split('\n').map((line) => `    ${line}`).join('\n')}` : head;
  });
  return `Background commands from this chat stopped since your last turn:\n${blocks.join('\n')}\nRestart them if the work still needs them.`;
}

export function __resetBackgroundExitNoticesForTests() {
  pendingByChat.clear();
}
