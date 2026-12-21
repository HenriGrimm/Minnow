import { constants } from 'node:fs';
import { open, realpath, lstat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveSafePath, runWithToolContext } from '../runtime/path-access.js';
import { resolveScreenshotPath, writeScreenshot } from '../cdp/paths.js';
import { checkoutKey } from './checkout-identity.js';
import { ChatContractError } from './contracts.js';

const MAX_BYTES = 4 * 1024 * 1024;
const unavailable = () => { throw new ChatContractError('invalid_request', 'No accessible screenshot at that sequence and index'); };

async function boundedFile(file) {
  const before = await lstat(file);
  if (!before.isFile() || before.nlink !== 1 || !before.size || before.size > MAX_BYTES) unavailable();
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const current = await handle.stat();
    if (current.ino !== before.ino || current.dev !== before.dev || current.size !== before.size ||
        checkoutKey(await realpath(file)) !== checkoutKey(file)) unavailable();
    const bytes = Buffer.alloc(before.size);
    if ((await handle.read(bytes)).bytesRead !== bytes.length) unavailable();
    return bytes;
  } finally { await handle.close(); }
}

async function linkedImage(content, index, root) {
  const { marked } = await import('marked');
  const links = [];
  marked.walkTokens(marked.lexer(content), token => {
    if ((token.type === 'image' || token.type === 'link') && /\.(png|jpe?g|webp|gif|avif)$/i.test(token.href)) links.push(token.href);
  });
  if (!links[index] || links[index].length > 1024) unavailable();
  const relative = decodeURIComponent(links[index]).replace(/^\.\//, '');
  if (/[\\:?#%\x00-\x1f]/.test(relative) || relative.trim() !== relative ||
      relative.split('/').some(part => !part || part.startsWith('.') || part.startsWith('@'))) unavailable();
  return runWithToolContext(async () => {
    const file = resolveSafePath(relative);
    if (checkoutKey(file) !== checkoutKey(path.resolve(root, relative))) unavailable();
    return boundedFile(file);
  }, { workspaceRoot: root, workspaceFolders: [], enforceWorkspace: true });
}

/** Only a visible, persisted child message selects the image. Never accept a caller path or URL. */
export async function readWatchedImage(repository, target, watch, sequence, index) {
  const { chat, checkoutIdentity } = target;
  const root = chat.worktreeRoot || chat.workspacePath;
  if (!root || !checkoutIdentity || checkoutKey(root) !== target.scope.canonicalKey ||
      (watch.workspaceIntentId ? !chat.worktreeRoot || chat.workspacePreparation?.status !== 'ready'
        : watch.checkoutIdentity !== checkoutIdentity || (!chat.worktreeRoot && (chat.worktreeEnabled || chat.worktreeSetupRequired)))) unavailable();
  const row = repository.getDatabase().prepare(`SELECT role,
    CASE WHEN role='assistant' THEN substr(json_extract(payload_json,'$.content'),1,32000)
      ELSE substr(json_extract(payload_json,?),1,5900000) END AS value
    FROM messages WHERE chat_id=? AND seq=? AND hidden=0 AND role IN ('assistant','tool')
    AND coalesce(json_extract(payload_json,'$.hiddenFromTranscript'),0)=0`)
    .get('$.attachments[' + index + ']', chat.id, sequence);
  if (!row?.value) unavailable();
  try {
    let input;
    if (row.role === 'assistant') input = await linkedImage(row.value, index, root);
    else {
      if (row.value.length > MAX_BYTES * 1.4) unavailable();
      const attachment = JSON.parse(row.value);
      const id = /^\/api\/browser\/screenshot\/([\w-]+)(?:\.png)?$/.exec(attachment.url)?.[1];
      if (attachment.type !== 'image' || !id) unavailable();
      input = attachment.dataUrl?.startsWith('data:image/png;base64,')
        ? Buffer.from(attachment.dataUrl.slice(22), 'base64') : await boundedFile(await resolveScreenshotPath(id));
    }
    // Re-encode only supported raster pixels, stripping metadata and limiting model payload.
    const header = input.subarray(0, 12).toString('hex');
    const raster = /^(89504e470d0a1a0a|ffd8ff|47494638|52494646.{8}57454250|.{8}6674797061766966)/.test(header);
    if (input.length > MAX_BYTES || !raster) unavailable();
    const { default: sharp } = await import('sharp');
    const png = await sharp(input, { limitInputPixels: 24000000 }).resize(1280, 1280, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    if (png.length > MAX_BYTES) unavailable();
    const shot = await writeScreenshot(png, randomUUID());
    return { type: 'image', mime: 'image/png', alt: 'Watched chat screenshot', url: '/api/browser/screenshot/' + shot.id,
      dataUrl: 'data:image/png;base64,' + png.toString('base64') };
  } catch { unavailable(); }
}
