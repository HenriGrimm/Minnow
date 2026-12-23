/**
 * Workspace file preview routes for the in-app browser panel.
 * GET /api/preview/ping — health
 * GET /api/preview/reachable?url= — does a loopback dev server answer
 * GET /api/preview/file/* — stream a workspace file with safe path resolution
 */

import { foldersForRoot } from '../workspace/checkout-folders.js';
import fsp from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { validateAllowedWorkspaceRoot } from '../chats-workspace/paths.js';
import { getMinnowHome } from '../config/home.js';
import { getEffectiveWorkspaceRoot, runWithToolContext } from '../runtime/path-access.js';
import { isResolvedPathUnderRoot, realpathForBoundaryCheck } from '../workspace/safe-path.js';
import { contentTypeForPreviewPath } from './mime-types.js';
import { previewScrollbarStyle } from './scrollbars.js';
import {
  isDocumentHtmlPreviewPath,
  renderDocumentPreviewHtml,
} from './document-html.js';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** `{ host, port }` for an http(s) URL on this computer, else null. */
export function loopbackTarget(value) {
  let url;
  try { url = new URL(String(value ?? '')); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const hostname = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) return null;
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: hostname === 'localhost' ? 'localhost' : hostname.replace(/^\[|\]$/g, ''), port };
}

/** True when something accepts a TCP connection on host:port within the timeout. */
export function portAnswers(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (answer) => { socket.destroy(); resolve(answer); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const PREVIEW_FILE_PREFIX = '/api/preview/file/';
const PREVIEW_DOCUMENT_HTML_PREFIX = '/api/preview/document-html/';

/** Heavy trees — block early so HTML cannot fan out thousands of preview requests. */
const BLOCKED_PATH_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.minnow',
  '.vite',
]);

/** Cap concurrent preview streams (cloud browsers exhaust sockets easily). */
const MAX_CONCURRENT_PREVIEW_STREAMS = 24;
let activePreviewStreams = 0;

function insertPreviewHeadMarkup(html, markup) {
  const head = /<head\b[^>]*>/i.exec(html);
  // Keep a leading doctype in place for files that omit an explicit head.
  const doctype = /^\s*<!doctype\s[^>]*>/i.exec(html);
  const offset = head ? head.index + head[0].length : doctype?.[0].length ?? 0;
  return html.slice(0, offset) + markup + html.slice(offset);
}

function previewPathSegments(filePath) {
  return filePath.replace(/\\/g, '/').toLowerCase().split('/');
}

function isBlockedPreviewPath(filePath, allowProjectConfig) {
  return previewPathSegments(filePath).some((segment) =>
    BLOCKED_PATH_SEGMENTS.has(segment) && !(allowProjectConfig && segment === '.minnow'));
}

async function resolvePreviewPath(filePath, workspaceRoot, deps, allowProjectConfig) {
  if (allowProjectConfig && previewPathSegments(filePath).includes('.minnow')) {
    const root = workspaceRoot ?? getEffectiveWorkspaceRoot();
    return runWithToolContext(async () => {
      const resolved = realpathForBoundaryCheck(deps.resolveSafePath(filePath));
      const relative = path.relative(realpathForBoundaryCheck(root), resolved);
      const home = getMinnowHome();
      // This exception is only for project config, not the host's data folder,
      // symlinks into a blocked tree, or a path that normalizes out of .minnow.
      if (!previewPathSegments(relative).includes('.minnow') ||
          isBlockedPreviewPath(relative, true) ||
          (isResolvedPathUnderRoot(home, root) && isResolvedPathUnderRoot(resolved, home))) {
        throw Object.assign(new Error('Not a project .minnow file'), { code: 'EPREVIEWDENIED' });
      }
      return resolved;
    }, { workspaceRoot: root, enforceWorkspace: true });
  }
  return workspaceRoot
    ? runWithToolContext(async () => deps.resolveSafePath(filePath), { workspaceRoot, workspaceFolders: foldersForRoot(workspaceRoot) })
    : deps.runWithPathAccess(async () => deps.resolveSafePath(filePath));
}

/**
 * Ensure relative asset URLs resolve under /api/preview/file/… (not Vite SPA routes).
 * @param {string} html
 * @param {string} relativePath workspace-relative file path
 * @param {string} origin e.g. http://localhost:5173
 */
function injectPreviewBaseHref(html, relativePath, origin, filePrefix = PREVIEW_FILE_PREFIX) {
  if (/<base\s/i.test(html)) return html;
  const dir = relativePath.replace(/\\/g, '/').replace(/[^/]+$/, '');
  const encodedDir = dir
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const basePath = encodedDir
    ? `${filePrefix}${encodedDir}/`
    : filePrefix;
  const baseTag = `<base href="${origin}${basePath}">`;
  return insertPreviewHeadMarkup(html, baseTag);
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

/** Missing files are 404; allowlist / path errors stay 400. */
function previewCatchStatus(err) {
  if (err?.code === 'EPREVIEWDENIED') return 403;
  if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
    return 404;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('ENOENT')) return 404;
  return 400;
}

/**
 * Decode the path segment after /api/preview/file/ (may contain slashes).
 * @param {string} pathname
 * @returns {string | null}
 */
function decodePreviewRelativePath(pathname) {
  if (!pathname.startsWith(PREVIEW_FILE_PREFIX)) return null;
  const encoded = pathname.slice(PREVIEW_FILE_PREFIX.length);
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

/**
 * Decode the path segment after /api/preview/document-html/ (may contain slashes).
 * @param {string} pathname
 * @returns {string | null}
 */
function decodeDocumentHtmlRelativePath(pathname) {
  if (!pathname.startsWith(PREVIEW_DOCUMENT_HTML_PREFIX)) return null;
  const encoded = pathname.slice(PREVIEW_DOCUMENT_HTML_PREFIX.length);
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

/**
 * Editor loads pass ?raw=1 so we never inject a base href (that would dirty saves).
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {string} pathname
 * @param {URLSearchParams} [searchParams]
 * @param {{ resolveSafePath: (userPath: string) => string, runWithPathAccess: <T>(fn: () => Promise<T>) => Promise<T>, isolated?: boolean, baseFilePrefix?: string }} deps
 * @returns {Promise<boolean>}
 */
export async function handlePreviewRequest(req, res, pathname, searchParams, deps) {

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return true;
  }

  if (req.method !== 'GET') {
    if (pathname.startsWith('/api/preview')) {
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    return false;
  }

  if (pathname === '/api/preview/ping') {
    sendJson(res, 200, { ok: true });
    return true;
  }

  // Whether a local dev server answers, so the preview can say so instead of
  // showing a blank frame. Loopback only: this is not a general port scanner.
  if (pathname === '/api/preview/reachable' && !deps?.isolated) {
    const target = loopbackTarget(searchParams?.get('url'));
    if (!target) {
      sendJson(res, 400, { ok: false, error: 'Only http(s) addresses on this computer can be checked.' });
      return true;
    }
    sendJson(res, 200, { ok: true, reachable: await portAnswers(target.host, target.port) });
    return true;
  }

  // The authenticated file viewer can read project config. Browser previews
  // use a separate origin and still reject all hidden path segments.
  const allowProjectConfig = !deps.isolated;
  const documentHtmlPath = decodeDocumentHtmlRelativePath(pathname);
  if (documentHtmlPath !== null) {
    if (isBlockedPreviewPath(documentHtmlPath, allowProjectConfig)) {
      sendJson(res, 403, {
        error:
          'Preview blocked for dependency/build paths (node_modules, dist, .git, .vite, .minnow).',
      });
      return true;
    }
    if (!isDocumentHtmlPreviewPath(documentHtmlPath)) {
      sendJson(res, 400, {
        error: 'document-html preview supports spreadsheet and Word document paths only',
      });
      return true;
    }

    const workspaceRootParam = searchParams?.get('workspaceRoot')?.trim() || undefined;
    let workspaceRoot;
    if (workspaceRootParam) {
      try {
        workspaceRoot = await validateAllowedWorkspaceRoot(workspaceRootParam);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { error: message });
        return true;
      }
    }

    try {
      const absPath = await resolvePreviewPath(documentHtmlPath, workspaceRoot, deps, allowProjectConfig);
      const buffer = await fsp.readFile(absPath);
      const html = await renderDocumentPreviewHtml(absPath, buffer);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(
        'Content-Security-Policy',
        "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(html);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, previewCatchStatus(err), { error: message });
      return true;
    }
  }

  const relativePath = decodePreviewRelativePath(pathname);
  if (relativePath === null) {
    if (pathname.startsWith('/api/preview')) {
      sendJson(res, 404, { error: 'Not found' });
      return true;
    }
    return false;
  }

  const wantDownload = searchParams?.get('download') === '1' && !deps.isolated;
  if (!wantDownload && isBlockedPreviewPath(relativePath, allowProjectConfig)) {
    sendJson(res, 403, {
      error:
        'Preview blocked for dependency/build paths (node_modules, dist, .git, .vite, .minnow).',
    });
    return true;
  }

  if (activePreviewStreams >= MAX_CONCURRENT_PREVIEW_STREAMS) {
    sendJson(res, 503, { error: 'Too many preview requests; try again shortly.' });
    return true;
  }

  const workspaceRootParam = searchParams?.get('workspaceRoot')?.trim() || undefined;
  let workspaceRoot;
  if (workspaceRootParam) {
    try {
      workspaceRoot = await validateAllowedWorkspaceRoot(workspaceRootParam);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: message });
      return true;
    }
  }

  // Optional reads (AGENTS.md and other context documents) ask with ?ifExists=1:
  // a missing file then answers 204 instead of a 404 the browser logs as an error.
  const ifExists = searchParams?.get('ifExists') === '1';
  const sendMissing = () => {
    res.statusCode = 204;
    res.setHeader('Cache-Control', 'no-store');
    res.end();
    return true;
  };

  try {
    const absPath = await resolvePreviewPath(relativePath, workspaceRoot, deps, allowProjectConfig && !wantDownload);
    const stat = await fsp.stat(absPath);
    if (!stat.isFile()) {
      if (ifExists) return sendMissing();
      sendJson(res, 404, { error: 'Not a file' });
      return true;
    }

    const contentType = contentTypeForPreviewPath(absPath);
    const isHtml = contentType.startsWith('text/html') && /\.html?$/i.test(relativePath);
    const wantRaw =
      searchParams?.get('raw') === '1' || searchParams?.get('raw') === 'true';

    // Editor reads use the same bounded stream for HTML as for other raw files.
    const prefix = wantRaw && !wantDownload && !deps.isolated
      ? Number(searchParams?.get('prefixBytes')) : 0;
    const bounded = Number.isSafeInteger(prefix) && prefix > 0;
    if (isHtml && !wantDownload && !bounded) {
      // Raw loads get the stored bytes: decoding here would hide a non-UTF-8
      // file from the editor's encoding check, and saving it would damage it.
      let html = await fsp.readFile(absPath);
      if (!wantRaw) {
        html = html.toString('utf8');
        if (deps.isolated) html = insertPreviewHeadMarkup(html, previewScrollbarStyle);
        const origin = `http://${req.headers.host ?? '127.0.0.1'}`;
        html = injectPreviewBaseHref(html, relativePath, origin, deps.baseFilePrefix);
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (!deps.isolated) {
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
        res.setHeader('Content-Disposition', 'attachment');
      }
      res.end(html);
      return true;
    }

    activePreviewStreams += 1;
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (wantDownload) {
      const filename = relativePath.replace(/\\/g, '/').split('/').pop() || 'download';
      const encodedFilename = encodeURIComponent(filename).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodedFilename}`);
    }
    if (!deps.isolated) {
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      if (!wantDownload && (isHtml || contentType.startsWith('image/svg+xml'))) {
        res.setHeader('Content-Disposition', 'attachment');
      }
    }
    const stream = createReadStream(absPath, bounded ? { end: prefix - 1 } : undefined);
    res.on('close', () => stream.destroy());
    let slotReleased = false;
    const releaseSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      activePreviewStreams = Math.max(0, activePreviewStreams - 1);
    };
    res.on('close', releaseSlot);
    res.on('finish', releaseSlot);
    stream.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Failed to read file' });
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
    return true;
  } catch (err) {
    const status = previewCatchStatus(err);
    if (status === 404 && ifExists) return sendMissing();
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, status, { error: message });
    return true;
  }
}

/**
 * @param {{ resolveSafePath: (userPath: string) => string, runWithPathAccess: <T>(fn: () => Promise<T>) => Promise<T> }} deps
 */
export function createPreviewMiddleware(deps) {
  return async (req, res, next) => {
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    if (!parsed.pathname.startsWith('/api/preview')) {
      next();
      return;
    }
    const handled = await handlePreviewRequest(req, res, parsed.pathname, parsed.searchParams, deps);
    if (!handled) next();
  };
}
