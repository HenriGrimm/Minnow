/**
 * What an agent is told about a workspace with several folders. One wording for
 * server chats and `minnow run`, so both teach the same paths.
 */

/** @param {string} value */
export const promptPath = (value) => String(value).replace(/\\/g, '/');

/**
 * @param {string} main where relative paths start
 * @param {Array<{ id: string, path: string, note?: string }>} folders the added folders
 */
export function foldersPromptBlock(main, folders) {
  if (!folders.length) return '';
  return [
    '## Workspace folders',
    'This workspace covers several folders. Relative paths always mean the main folder, even when another folder has the same file. Use an absolute path, or `@folder/path`, for the others.',
    `- main — ${promptPath(main)}`,
    ...folders.map((folder) => `- \`@${folder.id}\` — ${promptPath(folder.path)}${folder.note ?? ''}`),
    'Searches without a path cover every folder. Set `cwd` to run a command in another folder.',
  ].join('\n');
}
