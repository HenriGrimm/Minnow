import type { IssueCard } from '../types';
import { issueAttachmentUrl, uploadIssueAttachment } from '../state/issue-attachments-api';
import { decodeGithubIssueBody, encodeGithubIssueBody, type GithubIssueMetadata } from './github-metadata';

const IMAGE = /(!\[[^\]\n]*\]\()(\/api\/issues\/attachments\?key=[\w.%-]+|#minnow-image-[a-f0-9]{64})\)/g;
// Preserve the original identity across edits on a machine that only has a
// preview. The filename independently authenticates the bytes we can re-send.
const CACHE = /^\/api\/issues\/attachments\?key=github-([a-f0-9]{64})%2F([a-f0-9]{64})\.(png|jpeg|webp|gif)$/;
const LIMIT = 65_536;
const TOO_BIG = 'Screenshots do not fit in the GitHub issue body. Remove an image or shorten the description or comments.';

function sources(body: string, metadata?: GithubIssueMetadata) {
  return new Set([body, ...(metadata?.comments.map(c => c.body) ?? [])]
    .flatMap(text => Array.from(text.matchAll(IMAGE), match => match[2])));
}

function rewrite(body: string, metadata: GithubIssueMetadata, urls: Map<string, string>, images?: Record<string, string>) {
  const replace = (text: string) => text.replace(IMAGE, (_, prefix, src) => prefix + (urls.get(src) ?? src) + ')');
  return encodeGithubIssueBody(replace(body), {
    ...metadata, comments: metadata.comments.map(c => ({ ...c, body: replace(c.body) })),
  }, images);
}

// Never let Markdown from GitHub select arbitrary local files for publication.
function publishable(issue: IssueCard, body: string, metadata?: GithubIssueMetadata) {
  const owned = new Set(issue.attachments?.map(issueAttachmentUrl));
  return [...sources(body, metadata)].filter(src => CACHE.test(src) || owned.has(src));
}

export function needsImageBackfill(issue: IssueCard, remoteBody: string) {
  const { body, metadata } = decodeGithubIssueBody(remoteBody);
  return publishable(issue, body, metadata).length > 0;
}

async function digest(blob: Blob) {
  const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}

async function imageId(src: string, blob: Blob) {
  const hash = await digest(blob);
  const cached = CACHE.exec(src);
  if (cached && cached[2] !== hash) throw new Error('Invalid cached issue screenshot.');
  return cached?.[1] ?? hash;
}

async function read(src: string) {
  const response = await fetch(src, { cache: 'no-store' });
  if (response.status === 404) return;
  if (!response.ok) throw new Error('Could not read issue screenshot.');
  return response.blob();
}

async function fit(blob: Blob, bytes: number): Promise<Blob> {
  if (blob.size <= bytes) return blob;
  if (bytes < 256) throw new Error(TOO_BIG);
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Cannot resize screenshot.');
    let scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
    for (let i = 0; i < 10; i++) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const preview = await new Promise<Blob | null>(done => canvas.toBlob(done, 'image/webp', 0.8));
      if (!preview) break;
      if (preview.size <= bytes) return preview;
      scale *= Math.min(0.9, Math.sqrt(bytes / preview.size) * 0.95);
      if (Math.max(bitmap.width, bitmap.height) * scale < 128) break;
    }
    throw new Error(TOO_BIG);
  } finally {
    bitmap.close();
  }
}

export async function encodeWithImages(issue: IssueCard, body: string, metadata?: GithubIssueMetadata) {
  if (!metadata) return body;
  const refs = publishable(issue, body, metadata);
  if (!refs.length) return encodeGithubIssueBody(body, metadata);
  const urls = new Map<string, string>();
  const images: Record<string, string> = {};
  const originals = new Map<string, Blob>();
  for (const src of refs) {
    const blob = await read(src);
    if (!blob || !/^image\/(png|jpeg|webp|gif)$/.test(blob.type)) throw new Error('Missing or unsupported issue screenshot.');
    const hash = await imageId(src, blob);
    urls.set(src, '#minnow-image-' + hash);
    originals.set(hash, blob);
    images[hash] = '';
  }
  // Budget against the actual serialized body including comments and all image keys.
  const budget = LIMIT - rewrite(body, metadata, urls, images).length;
  const bytes = Math.floor((budget / Object.keys(images).length - 32) / 4) * 3;
  for (const [hash, blob] of originals) {
    const preview = await fit(blob, bytes);
    const data = btoa(String.fromCharCode(...new Uint8Array(await preview.arrayBuffer())));
    images[hash] = preview.type + ';base64,' + data;
  }
  const result = rewrite(body, metadata, urls, images);
  if (result.length > LIMIT) throw new Error(TOO_BIG);
  return result;
}

// Resolve before planning, so transport bytes never enter issue state or comparisons.
export async function restoreGithubImages(raw: string, issue?: IssueCard) {
  const { body, metadata, images } = decodeGithubIssueBody(raw);
  if (!metadata || !images) return raw;
  const urls = new Map<string, string>();
  if (issue) {
    for (const src of publishable(issue, issue.description, { ...metadata, comments: issue.comments ?? [] })) {
      const blob = await read(src);
      if (blob) urls.set('#minnow-image-' + await imageId(src, blob), src);
    }
  }
  for (const token of sources(body, metadata)) {
    if (!token.startsWith('#minnow-image-') || urls.has(token)) continue;
    const value = images[token.slice('#minnow-image-'.length)];
    const match = typeof value === 'string' && /^image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+=*)$/.exec(value);
    if (!match) throw new Error('Invalid embedded GitHub screenshot.');
    const blob = new Blob([Uint8Array.from(atob(match[2]), c => c.charCodeAt(0))], { type: 'image/' + match[1] });
    const hash = await digest(blob);
    const id = 'github-' + token.slice('#minnow-image-'.length);
    const name = hash + '.' + match[1];
    const src = issueAttachmentUrl({ path: id + '/' + name });
    const existing = await read(src);
    if (existing) {
      if (await digest(existing) !== hash) throw new Error('Invalid cached issue screenshot.');
    } else if (!await uploadIssueAttachment(id, blob, name)) {
      throw new Error('Could not store GitHub screenshot.');
    }
    urls.set(token, src);
  }
  return rewrite(body, metadata, urls);
}
