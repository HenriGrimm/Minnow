// Electron main only. The caller supplies both roots from the live window deck,
// never from a URL, tool argument, or the drag data.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isFloorFilePath, isSecretPath } from '../../src/lib/permissions.mjs';
import { checkoutKey } from '../chats/checkout-identity.js';
import { loadChatProjectRegistry } from '../chats/context.js';
import { expandFolderAlias, getWorkspaceFolders } from './folders.js';

const MB = 1024 * 1024;
const blocked = /(^|\/)(?:\.git|\.hg|\.svn|\.ssh|\.gnupg|\.env(?:\.[^/]*)?|\.npmrc|\.netrc|\.key|session-token|\.?(?:secrets?|credentials?|auth)(?:\.(?:json|ya?ml|toml|ini|txt|env))?|id_(?:rsa|ed25519|ecdsa|dsa))(?:\/|$)/i;

class DropError extends Error {}
function requireSafe(ok) {
  if (!ok) throw new DropError('Only regular, non-sensitive files in this project can be dropped.');
}

function checkPath(file, home) {
  const normalized = file.replaceAll('\\', '/');
  requireSafe(!blocked.test(normalized) && !isSecretPath(normalized) && !isSecretPath(normalized.toLowerCase())
    && !isFloorFilePath(file, { homeDir: os.homedir(), minnowHome: home }));
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
}

async function directory(root) {
  requireSafe(typeof root === 'string' && path.isAbsolute(root) && (await fs.lstat(root)).isDirectory());
  const real = await fs.realpath(root);
  requireSafe(checkoutKey(real) === checkoutKey(root));
  return real;
}

async function sourceFolders(project, root) {
  const folders = getWorkspaceFolders(project);
  if (!root || checkoutKey(root) === checkoutKey(project)) return { base: project, folders };
  requireSafe(path.isAbsolute(root));
  // Git rows may be relative to a repository inside a folder workspace. Walk
  // from the authorized folder, not that subdirectory, when checking for links.
  const folder = folders.find(row => checkoutKey(row.path) === checkoutKey(root) || inside(row.path, root));
  if (folder) return { base: root, folders: [folder] };
  // Only the deck's own verified project can nominate another checkout.
  const { registry } = await loadChatProjectRegistry(project, { validateRoot: directory });
  requireSafe(registry.entries.some(entry => entry.canonicalKey === checkoutKey(root)));
  return { base: await directory(root), folders: getWorkspaceFolders(root) };
}

async function inspect(raw, { base, folders }, home) {
  requireSafe(typeof raw === 'string' && raw.length > 0 && raw === raw.trim() &&
    !raw.split(/[\\/]/).includes('..') && !/[\x00-\x1f]/.test(raw));
  const file = expandFolderAlias(raw, folders) ?? path.resolve(base, raw);
  const folder = folders.find(row => inside(row.path, file));
  requireSafe(folder);
  const root = await directory(folder.path);
  const parts = path.relative(root, file).split(path.sep);
  requireSafe(!parts.some(part => part.toLowerCase() === '.minnow'));
  checkPath(file, home);
  let current = root;
  let stat;
  for (const part of parts) {
    requireSafe(!/[:\\/]|[. ]$/.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part));
    current = path.join(current, part);
    stat = await fs.lstat(current, { bigint: true });
    requireSafe(!stat.isSymbolicLink());
  }
  requireSafe(stat?.isFile() && stat.nlink === 1n && checkoutKey(await fs.realpath(file)) === checkoutKey(file));
  return { file, name: path.basename(file), stat, size: Number(stat.size) };
}

async function snapshot({ file, stat, size }) {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    requireSafe(opened.dev === stat.dev && opened.ino === stat.ino && opened.size === stat.size &&
      opened.isFile() && opened.nlink === 1n && checkoutKey(await fs.realpath(file)) === checkoutKey(file));
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset);
      requireSafe(bytesRead > 0);
      offset += bytesRead;
    }
    return bytes;
  } finally { await handle.close(); }
}

export async function transferProjectFiles(project, destination, { root, paths, nativePaths, chatId }, home, current) {
  try {
    requireSafe(current() && Array.isArray(paths) && paths.length && paths.length <= (chatId ? 10 : 256));
    const source = await directory(project);
    const target = await directory(destination);
    requireSafe(chatId || checkoutKey(source) !== checkoutKey(target));
    const folders = await sourceFolders(source, root);
    const files = [];
    let total = 0;
    for (const raw of paths) {
      const entry = await inspect(raw, folders, home);
      if (nativePaths) requireSafe(nativePaths.length === paths.length &&
        checkoutKey(nativePaths[files.length]) === checkoutKey(entry.file));
      total += entry.size;
      if (chatId ? entry.size > 10 * MB || total > 25 * MB : total > 64 * MB) {
        throw new DropError(chatId ? 'Attach up to 10 MB per file and 25 MB in total.' : 'Copy up to 64 MB per drop.');
      }
      if (!chatId) {
        const output = path.join(target, entry.name);
        checkPath(output, home);
        if (files.some(row => row.name.toLowerCase() === entry.name.toLowerCase()) ||
          await fs.lstat(output).catch(error => { if (error.code !== 'ENOENT') throw error; })) {
          throw new DropError(entry.name + ' already exists. Nothing was overwritten.');
        }
      }
      files.push(entry);
    }
    const attachments = [];
    for (const file of files) {
      requireSafe(current());
      const bytes = await snapshot(file);
      if (chatId) {
        attachments.push({ name: file.name, bytes });
      } else {
        requireSafe(await directory(destination) === target && current());
        await fs.writeFile(path.join(target, file.name), bytes, { flag: 'wx', mode: 0o600 });
      }
    }
    return { attachments };
  } catch (error) {
    return { error: error instanceof DropError ? error.message : 'File drop failed. Check the files and project folders.' };
  }
}
