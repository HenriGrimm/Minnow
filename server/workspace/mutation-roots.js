/**
 * Which workspace folders a tool call may change. Each is locked for the length
 * of the call, so a chat here and a chat in that folder's own workspace never
 * edit the same checkout at once.
 */

import { classifyToolCall } from '../../src/lib/permissions.mjs';
import { folderForPath, isInsideFolder } from './folders.js';

const CODE_TOOLS = new Set(['execute_command', 'start_background_command', 'run_python', 'run_javascript']);

const flat = (value) => String(value ?? '').replace(/\\+/g, '/').toLowerCase();

/**
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {string} root effective workspace root
 * @param {import('./folders.js').WorkspaceFolder[]} added
 * @returns {string[]} at least one root
 */
export function mutationRoots(name, args, root, added) {
  if (!added.length) return [root];
  const folders = [{ id: '.', name: '', path: root, isMain: true }, ...added];
  const hit = new Set();
  const addPath = (value) => {
    const folder = typeof value === 'string' && value ? folderForPath(value, folders) : null;
    if (folder) hit.add(folder.path);
  };
  const options = { workspaceRoots: [root], workspaceFolders: added };
  if (CODE_TOOLS.has(name)) {
    // A command can name any folder by path, or reach one through its cwd.
    for (const path of classifyToolCall('list_directory', { path: args?.cwd || '.' }, options).resources) addPath(path);
    const text = flat(args?.command ?? args?.code);
    for (const folder of added) if (text.includes(flat(folder.path))) hit.add(folder.path);
  } else if (name.startsWith('git_')) {
    const targets = [args?.repo, args?.path, ...(Array.isArray(args?.paths) ? args.paths : [])].filter((value) => typeof value === 'string' && value);
    for (const target of targets) {
      const folder = /^@([^\\/]+)/.exec(target);
      const owner = folder && added.find((row) => row.id.toLowerCase() === folder[1].toLowerCase());
      if (owner) hit.add(owner.path);
      else if (added.some((row) => isInsideFolder(target, row.path))) addPath(target);
    }
  } else {
    for (const path of classifyToolCall(name, args, options).resources) addPath(path);
  }
  return hit.size ? [...hit] : [root];
}
