import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_ICON_BYTES = 128 * 1024;
const MAX_HTML_BYTES = 64 * 1024;
// Bounded by MAX_PACKAGES × the per-package paths; most misses are a cheap failed realpath.
const MAX_CANDIDATES = 1500;
const MIME_TYPES = new Map([
  ['.svg', 'image/svg+xml'], ['.ico', 'image/x-icon'], ['.png', 'image/png'],
  ['.webp', 'image/webp'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.avif', 'image/avif'],
]);
const INLINE_MIME_TYPES = new Set(MIME_TYPES.values()).add('image/vnd.microsoft.icon');
/** Scalable and full-colour formats beat tiny ICO/GIF favicons when a project ships both. */
const FORMAT_RANK = new Map([
  ['image/svg+xml', 3], ['image/png', 2], ['image/webp', 2], ['image/avif', 2],
  ['image/x-icon', 1], ['image/vnd.microsoft.icon', 1], ['image/jpeg', 1], ['image/gif', 1],
]);
const BEST_RANK = 3;
const HTML_FILES = ['index.html', 'public/index.html', 'src/index.html', 'src/app.html'];
const ICON_NAMES = ['favicon.svg', 'favicon.png', 'favicon.webp', 'favicon.ico'];
const APP_ICON_NAMES = ['icon.svg', 'icon.png', 'apple-icon.png', 'icon.ico'];
/** Paths relative to one package root, most specific first. */
const PACKAGE_PATHS = [
  // Next.js app router metadata files.
  ...['app', 'src/app'].flatMap((dir) => APP_ICON_NAMES.map((name) => path.join(dir, name))),
  // Static site folders.
  ...['public', 'static', '', 'src', 'app', 'src/app', 'assets', 'public/assets']
    .flatMap((dir) => ICON_NAMES.map((name) => path.join(dir, name))),
  ...['public', 'static'].flatMap((dir) =>
    ['apple-touch-icon.png', 'icon.svg', 'icon.png', 'logo.svg', 'logo.png'].map((name) => path.join(dir, name))),
  // Desktop shells: electron-builder, Tauri, Godot and asset folders.
  ...['build', 'resources', 'assets', ''].flatMap((dir) =>
    ['icon.svg', 'icon.png'].map((name) => path.join(dir, name))),
  'src-tauri/icons/icon.svg', 'src-tauri/icons/128x128.png', 'src-tauri/icons/icon.png', 'src-tauri/icons/32x32.png',
  'assets/logo.svg', 'assets/logo.png', 'build/icon.ico', 'assets/icon.ico',
];
/** Folders that commonly hold the real app in a repo (coltiva/frontend/app, web/, client/). */
const APP_DIRS = ['frontend', 'web', 'client', 'site', 'www', 'ui', 'app'];
/** Folders whose children are packages (Turborepo, Nx, npm/pnpm workspaces). */
const MONOREPO_DIRS = ['apps', 'packages'];
const MAX_PACKAGES = 16;
const MAX_PACKAGE_DEPTH = 2;

async function readProjectFile(root, relative, limit, { prefix = false } = {}) {
  try {
    const file = await fs.realpath(path.resolve(root, relative));
    const fromRoot = path.relative(root, file);
    if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) return null;
    if (path.extname(file).toLowerCase() !== path.extname(relative).toLowerCase()) return null;

    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || (!prefix && stat.size > limit)) return null;
      const buffer = Buffer.alloc(Math.min(stat.size, limit));
      const { bytesRead } = await handle.read({ buffer, position: 0 });
      return bytesRead ? buffer.subarray(0, bytesRead) : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Decode an inline `data:image/...` favicon, as written by single-file pages. */
function inlineIcon(href) {
  const match = /^data:([\w.+-]+\/[\w.+-]+)((?:;[\w-]+=[^;,]*)*)(;base64)?,(.*)$/is.exec(href);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  if (!INLINE_MIME_TYPES.has(mime)) return null;
  let bytes;
  try {
    bytes = match[3] ? Buffer.from(match[4].replace(/\s+/g, ''), 'base64') : Buffer.from(decodeURIComponent(match[4]), 'utf8');
  } catch {
    return null;
  }
  if (!bytes.length || bytes.length > MAX_ICON_BYTES) return null;
  return { mime: mime === 'image/vnd.microsoft.icon' ? 'image/x-icon' : mime, bytes };
}

function* htmlIconCandidates(html, htmlPath) {
  const markup = html.replace(/<!--[\s\S]*?(?:-->|$)|<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)/gi, '');
  for (const [tag] of markup.matchAll(/<link\s+[^<>]*>/gi)) {
    const attributes = new Map();
    for (const [, name, doubleQuoted, singleQuoted, unquoted] of tag.matchAll(/\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+))/g)) {
      attributes.set(name.toLowerCase(), doubleQuoted ?? singleQuoted ?? unquoted);
    }
    if (!/^(?:icon|shortcut icon|apple-touch-icon|mask-icon)$/i.test(attributes.get('rel')?.trim() ?? '')) continue;
    const raw = attributes.get('href')?.trim();
    if (!raw) continue;
    if (/^data:/i.test(raw)) {
      const inline = inlineIcon(raw);
      if (inline) yield { inline };
      continue;
    }
    const href = raw.split(/[?#]/, 1)[0];
    let local;
    try {
      local = decodeURIComponent(href.replace(/^%sveltekit\.assets%\//, '/').replace(/^%PUBLIC_URL%\//, '/'));
    } catch {
      continue;
    }
    if (!local || /^\/\/|[:\\\x00-\x1f]/.test(local)) continue;
    if (local.startsWith('/')) {
      const base = path.dirname(htmlPath) === '.' ? '' : path.dirname(htmlPath);
      for (const dir of new Set(['public', 'static', base, ''])) yield { file: path.join(dir, local.slice(1)) };
    } else {
      yield { file: path.join(path.dirname(htmlPath), local) };
    }
  }
}

/** Godot's `config/icon="res://icon.svg"` in project.godot. */
async function godotIcon(root, packageDir) {
  const project = await readProjectFile(root, path.join(packageDir, 'project.godot'), MAX_HTML_BYTES, { prefix: true });
  const icon = project && /^\s*config\/icon\s*=\s*"res:\/\/([^"]+)"/m.exec(project.toString('utf8'))?.[1];
  return icon && !/[:\\\x00-\x1f]|(?:^|\/)\.\.(?:\/|$)/.test(icon) ? path.join(packageDir, icon) : null;
}

async function* packageCandidates(root, packageDir) {
  for (const htmlPath of HTML_FILES) {
    const html = await readProjectFile(root, path.join(packageDir, htmlPath), MAX_HTML_BYTES, { prefix: true });
    if (!html) continue;
    for (const candidate of htmlIconCandidates(html.toString('utf8'), htmlPath)) {
      yield candidate.file ? { file: path.join(packageDir, candidate.file) } : candidate;
    }
  }
  const godot = await godotIcon(root, packageDir);
  if (godot) yield { file: godot };
  for (const relative of PACKAGE_PATHS) yield { file: path.join(packageDir, relative) };
}

async function isDirectory(root, relative) {
  return (await fs.stat(path.join(root, relative)).catch(() => null))?.isDirectory() ?? false;
}

async function childPackages(root, packageDir) {
  const children = [];
  for (const name of APP_DIRS) {
    const dir = path.join(packageDir, name);
    if (await isDirectory(root, dir)) children.push(dir);
  }
  for (const name of MONOREPO_DIRS) {
    const entries = await fs.readdir(path.join(root, packageDir, name), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
        children.push(path.join(packageDir, name, entry.name));
      }
    }
  }
  return children;
}

/** The root first, then nested app folders breadth-first, so the shallowest icon wins ties. */
async function* allCandidates(root) {
  let level = [''];
  let visited = 0;
  for (let depth = 0; depth <= MAX_PACKAGE_DEPTH && level.length; depth++) {
    const next = [];
    for (const packageDir of level) {
      if (visited++ >= MAX_PACKAGES) return;
      yield* packageCandidates(root, packageDir);
      if (depth < MAX_PACKAGE_DEPTH) next.push(...await childPackages(root, packageDir));
    }
    level = next;
  }
}

/** Resolve a small, local image from an already-registered recent workspace. */
export async function readWorkspaceProjectIcon(workspacePath) {
  const root = await fs.realpath(workspacePath).catch(() => null);
  if (!root) return undefined;

  let best = null;
  const seen = new Set();
  for await (const candidate of allCandidates(root)) {
    if (seen.size >= MAX_CANDIDATES) break;
    let found = candidate.inline ?? null;
    if (candidate.file) {
      const key = path.normalize(candidate.file).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const mime = MIME_TYPES.get(path.extname(candidate.file).toLowerCase());
      if (!mime) continue;
      const bytes = await readProjectFile(root, candidate.file, MAX_ICON_BYTES);
      if (bytes) found = { mime, bytes };
    }
    if (!found) continue;
    const rank = FORMAT_RANK.get(found.mime) ?? 0;
    if (!best || rank > best.rank) best = { ...found, rank };
    if (rank >= BEST_RANK) break;
  }
  return best ? `data:${best.mime};base64,${best.bytes.toString('base64')}` : undefined;
}
