import { withSessionToken } from '../api/session-token';
import { bindProjectFileDrag } from '../attachments/project-file-drag';
import type { ToolImageAttachment } from '../types';
import {
  formatScreenshotSource,
  imageAttachments,
  screenshotPageUrl,
  type BrowserCall,
  type ChatScreenshot,
} from '../chat/turn-screenshots';
import { createIcon } from './icon';
import '../styles/chat-screenshots.css';

/** Tiles before the last one turns into "+N"; two rows at the reading width. */
export const MAX_SHOT_TILES = 8;

const TILE = 'chat-shot';

function shotLabel(shot: ChatScreenshot): string {
  return shot.source ? `Open screenshot of ${shot.source}` : 'Open screenshot';
}

function createShotTile(shot: ChatScreenshot, more = 0): HTMLButtonElement {
  const tile = document.createElement('button');
  tile.type = 'button';
  tile.className = TILE;
  const file = shot.file;
  if (file) bindProjectFileDrag(tile, () => file);
  tile.dataset.shotUrl = shot.url;
  if (shot.source) tile.dataset.shotSource = shot.source;
  tile.dataset.shotAlt = shot.alt;
  tile.setAttribute('aria-label', more ? `Open ${more + 1} more screenshots` : shotLabel(shot));
  if (shot.source) tile.title = shot.source;

  const img = document.createElement('img');
  img.className = 'chat-shot__img';
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.draggable = false;
  img.addEventListener('load', () => tile.classList.add('chat-shot--loaded'), { once: true });
  img.addEventListener('error', () => {
    tile.classList.add('chat-shot--missing');
    img.remove();
    tile.prepend(createIcon('picture', { className: 'chat-shot__missing', size: 16 }));
    tile.title = 'Screenshot unavailable';
  }, { once: true });
  img.src = withSessionToken(shot.url);
  tile.appendChild(img);

  if (more > 0) {
    const badge = document.createElement('span');
    badge.className = 'chat-shot__more';
    badge.textContent = `+${more}`;
    tile.appendChild(badge);
  }
  return tile;
}

/** A grid of screenshot tiles; past `max`, the last tile reads "+N" and opens there. */
export function createShotGrid(
  shots: readonly ChatScreenshot[],
  className: string,
  max = MAX_SHOT_TILES,
): HTMLElement {
  const grid = document.createElement('div');
  grid.className = `chat-shots ${className}`;
  const visible = shots.length > max ? shots.slice(0, max) : shots;
  visible.forEach((shot, index) => {
    const more = shots.length > max && index === visible.length - 1 ? shots.length - max : 0;
    grid.appendChild(createShotTile(shot, more));
  });
  return grid;
}

function gridKey(shots: readonly ChatScreenshot[]): string {
  return shots.map((shot) => `${shot.url}\u0000${shot.source}`).join('\u0001');
}

/** Read the shots a grid already shows back off its tiles. */
function shotsFromTiles(root: ParentNode, selector: string): ChatScreenshot[] {
  return Array.from(root.querySelectorAll<HTMLElement>(selector), (tile) => ({
    url: tile.dataset.shotUrl ?? '',
    alt: tile.dataset.shotAlt ?? 'Screenshot',
    source: tile.dataset.shotSource ?? '',
  })).filter((shot) => shot.url);
}

/** The thread that owns a node; history pages nest threads, so take the outermost. */
function outerThread(node: Element): ParentNode {
  let thread: Element | null = node.closest('.chat-thread');
  while (thread?.parentElement?.closest('.chat-thread')) thread = thread.parentElement.closest('.chat-thread');
  return thread ?? node.ownerDocument;
}

function stashedArgs(row: HTMLElement): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(row.dataset.toolArgs ?? '');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Page a tool row's screenshot shows, from the browser rows mounted before it. */
export function rowScreenshotSource(row: HTMLElement, shotIndex = 0): string {
  if (!row.isConnected || !row.dataset.toolName?.startsWith('browser_')) return '';
  const previous: BrowserCall[] = [];
  for (const other of outerThread(row).querySelectorAll<HTMLElement>('.tool-call-msg[data-tool-name^="browser_"]')) {
    if (other === row) break;
    previous.push({ name: other.dataset.toolName ?? '', args: stashedArgs(other) });
  }
  return formatScreenshotSource(screenshotPageUrl(previous, stashedArgs(row), shotIndex));
}

/**
 * Show a tool's screenshots under its row, outside the disclosure, so they stay
 * visible while the row is collapsed.
 */
export function syncToolRowShots(wrap: HTMLElement, attachments: readonly ToolImageAttachment[] | undefined): void {
  const images = imageAttachments(attachments);
  const existing = wrap.querySelector<HTMLElement>(':scope > .tool-call-shots');
  if (!images.length) {
    existing?.remove();
    return;
  }
  const shots = images.map((image, index) => ({ url: image.url, alt: image.alt ?? 'Screenshot', source: rowScreenshotSource(wrap, index) }));
  const key = gridKey(shots);
  if (existing?.dataset.key === key) return;
  const grid = createShotGrid(shots, 'tool-call-shots');
  grid.dataset.key = key;
  if (existing) existing.replaceWith(grid);
  else wrap.appendChild(grid);
  wrap.classList.add('tool-call-msg--shots');
}

/** A collapsed round shows its calls' screenshots under the summary line. */
export function syncBatchShots(batch: HTMLDetailsElement, rows: readonly HTMLElement[]): void {
  const shots = rows.flatMap((row) => shotsFromTiles(row, ':scope > .tool-call-shots > .chat-shot'));
  const summary = batch.querySelector<HTMLElement>(':scope > .tool-call-batch__summary');
  const existing = summary?.querySelector<HTMLElement>(':scope > .tool-call-batch__shots');
  if (!summary || !shots.length) {
    existing?.remove();
    batch.classList.remove('tool-call-batch--shots');
    return;
  }
  // A live round re-syncs on every call it adds; rebuild only when the set changes.
  const key = gridKey(shots);
  if (existing?.dataset.key === key) return;
  const grid = createShotGrid(shots, 'tool-call-batch__shots');
  grid.dataset.key = key;
  if (existing) existing.replaceWith(grid);
  else summary.appendChild(grid);
  batch.classList.add('tool-call-batch--shots');
}

/** "Screenshots · 6" under a finished turn, so its folded work still shows what the agent saw. */
export function createTurnScreenshots(shots: readonly ChatScreenshot[]): HTMLElement | null {
  if (!shots.length) return null;
  const section = document.createElement('section');
  section.className = 'chat-turn-shots';
  section.setAttribute('aria-label', `Screenshots, ${shots.length}`);
  const head = document.createElement('div');
  head.className = 'chat-turn-shots__head';
  head.append(createIcon('picture', { className: 'chat-turn-shots__icon', size: 13 }));
  const title = document.createElement('span');
  title.className = 'chat-turn-shots__title';
  title.textContent = 'Screenshots';
  const count = document.createElement('span');
  count.className = 'chat-turn-shots__count';
  count.textContent = String(shots.length);
  head.append(title, count);
  section.append(head, createShotGrid(shots, 'chat-turn-shots__grid'));
  return section;
}

/** The call a tile belongs to; a round's summary tile maps to the row in its body. */
function ownerRow(tile: HTMLElement): HTMLElement | null {
  const row = tile.closest<HTMLElement>('.tool-call-msg');
  if (row) return row;
  const url = tile.dataset.shotUrl;
  const batch = tile.closest('.tool-call-batch');
  if (!url || !batch) return null;
  for (const other of batch.querySelectorAll<HTMLElement>(':scope > .tool-call-batch__body > .tool-call-msg > .tool-call-shots > .chat-shot')) {
    if (other.dataset.shotUrl === url) return other.closest<HTMLElement>('.tool-call-msg');
  }
  return null;
}

function tileSource(tile: HTMLElement): string {
  if (tile.dataset.shotSource) return tile.dataset.shotSource;
  const row = ownerRow(tile);
  return row ? rowScreenshotSource(row) : '';
}

/** Every screenshot in a thread, in reading order, once each. */
export function collectThreadShots(root: ParentNode): ChatScreenshot[] {
  const byUrl = new Map<string, ChatScreenshot>();
  for (const tile of root.querySelectorAll<HTMLElement>(`.${TILE}`)) {
    const url = tile.dataset.shotUrl;
    if (!url) continue;
    const source = tileSource(tile);
    const known = byUrl.get(url);
    if (known) {
      if (!known.source && source) known.source = source;
      continue;
    }
    byUrl.set(url, { url, alt: tile.dataset.shotAlt ?? 'Screenshot', source });
  }
  return [...byUrl.values()];
}

function onShotClick(event: MouseEvent): void {
  const target = event.target as Element | null;
  if (typeof target?.closest !== 'function') return;
  const tile = target.closest<HTMLElement>(`.${TILE}`);
  if (!tile?.dataset.shotUrl) return;
  // Tiles can sit inside a <summary>; a click opens the viewer, not the round.
  event.preventDefault();
  event.stopPropagation();
  const shots = collectThreadShots(outerThread(tile));
  const index = Math.max(0, shots.findIndex((shot) => shot.url === tile.dataset.shotUrl));
  void import('./screenshot-viewer').then((m) => m.openScreenshotViewer(shots, index, tile));
}

/**
 * History rows render detached, before the browser rows they follow are mounted.
 * Name a tile's page the first time someone points at it.
 */
function onShotHint(event: Event): void {
  const target = event.target as Element | null;
  if (typeof target?.closest !== 'function') return;
  const tile = target.closest<HTMLElement>(`.${TILE}`);
  if (!tile || tile.dataset.shotSource || tile.dataset.sourceChecked) return;
  tile.dataset.sourceChecked = 'true';
  const source = tileSource(tile);
  if (!source) return;
  tile.dataset.shotSource = source;
  tile.title = source;
  if (!tile.querySelector('.chat-shot__more')) tile.setAttribute('aria-label', `Open screenshot of ${source}`);
}

const installed = new WeakSet<Document>();

/** One delegated listener: rows re-render and move between disclosures freely. */
export function installScreenshotClicks(doc: Document = document): void {
  if (installed.has(doc)) return;
  installed.add(doc);
  doc.addEventListener('click', onShotClick, true);
  doc.addEventListener('pointerover', onShotHint, true);
  doc.addEventListener('focusin', onShotHint, true);
}

if (typeof document !== 'undefined') installScreenshotClicks();
