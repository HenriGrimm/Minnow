/**
 * Clips in sent user bubbles (lazy): duration, source, estimate, the filmstrip
 * the agent got, two lines of transcript and an inline player. Timestamps in
 * later replies become chips that point at the matching tile.
 */

import '../../styles/fluid.css';
import { withSessionToken } from '../../api/session-token';
import type { FluidStoryboard } from '../../lib/fluid-storyboard.mjs';
import { estimateStoryboardTokens } from '../../lib/fluid-tokens.mjs';
import { formatClipDuration, formatClipTime, formatFluidTokens, fluidReasonKind, fluidReasonText } from './format';
import { fluidLocalPreview } from './hooks';

const PLAY_ICON = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 1.2v7.6L8.6 5z" fill="currentColor"/></svg>';
const HIGHLIGHT_MS = 1400;
const storyboards = new Map<string, Promise<FluidStoryboard>>();
const manifests = new Map<string, Promise<{ video?: unknown } | null>>();

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clipPath(clipId: string): string {
  return `/api/fluid/clips/${encodeURIComponent(clipId)}`;
}

export function fluidAssetUrl(clipId: string, assetId: string): string {
  return withSessionToken(`${clipPath(clipId)}/assets/${encodeURIComponent(assetId)}`);
}

export function fluidVideoUrl(clipId: string): string {
  return withSessionToken(`${clipPath(clipId)}/video`);
}

function loadStoryboard(clipId: string, hash: string): Promise<FluidStoryboard> {
  const key = `${clipId}/${hash}`;
  let pending = storyboards.get(key);
  if (!pending) {
    pending = fetch(`${clipPath(clipId)}/storyboards/${encodeURIComponent(hash)}`).then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json() as { storyboard?: FluidStoryboard } & Partial<FluidStoryboard>;
      const storyboard = (body.storyboard ?? body) as FluidStoryboard;
      if (!Array.isArray(storyboard?.items)) throw new Error('Malformed storyboard');
      return storyboard;
    });
    pending.catch(() => storyboards.delete(key));
    storyboards.set(key, pending);
  }
  return pending;
}

function loadManifest(clipId: string): Promise<{ video?: unknown } | null> {
  let pending = manifests.get(clipId);
  if (!pending) {
    pending = fetch(clipPath(clipId)).then(async (response) => {
      if (!response.ok) return null;
      const body = await response.json() as { clip?: { video?: unknown } } & { video?: unknown };
      return body.clip ?? body;
    }).catch(() => null);
    manifests.set(clipId, pending);
  }
  return pending;
}

function head(label: string, durationMs: number, estimate: string | null, hasVideo: Promise<boolean>, videoUrl: () => string, clip: HTMLElement): HTMLElement {
  const row = el('div', 'fluid-h-clip__head');
  const play = el('button', 'fluid-card__play');
  play.type = 'button';
  play.innerHTML = PLAY_ICON;
  play.setAttribute('aria-label', 'Play recording');
  play.hidden = true;
  void hasVideo.then((yes) => { play.hidden = !yes; });
  play.addEventListener('click', () => { togglePlayer(clip, videoUrl()); });
  row.append(play, el('span', 'fluid-card__dur', formatClipDuration(durationMs)), el('span', 'fluid-h-clip__src', label));
  if (estimate) row.append(el('span', 'fluid-h-clip__tok', estimate));
  return row;
}

function player(clip: HTMLElement, url: string): HTMLVideoElement {
  let video = clip.querySelector<HTMLVideoElement>(':scope > video.fluid-card__player');
  if (!video) {
    video = el('video', 'fluid-card__player');
    video.controls = true;
    video.preload = 'metadata';
    video.hidden = true;
    video.src = url;
    clip.querySelector('.fluid-h-clip__head')?.after(video);
  }
  return video;
}

function togglePlayer(clip: HTMLElement, url: string): void {
  const video = player(clip, url);
  video.hidden = !video.hidden;
  if (video.hidden) video.pause();
  else void video.play().catch(() => {});
}

function said(text: string): HTMLElement | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const node = el('p', 'fluid-h-clip__said', trimmed);
  node.title = trimmed;
  return node;
}

function renderStoryboard(clip: HTMLElement, storyboard: FluidStoryboard): void {
  const clipId = storyboard.clipId || clip.dataset.clipId || '';
  const estimate = formatFluidTokens(estimateStoryboardTokens(storyboard, { vision: true }).total);
  const hasVideo = loadManifest(clipId).then((manifest) => Boolean(manifest?.video));
  const film = el('div', 'fluid-h-film');
  film.setAttribute('role', 'list');
  film.setAttribute('aria-label', 'What the agent saw');
  const words: string[] = [];
  for (const item of storyboard.items) {
    if (item.type === 'speech') { words.push(item.text); continue; }
    if (item.type !== 'keyframe' && item.type !== 'motion') continue;
    const tile = el('span', 'fluid-th');
    tile.setAttribute('role', 'listitem');
    const img = el('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = fluidAssetUrl(clipId, item.asset);
    if (item.type === 'keyframe') {
      tile.dataset.t = String(item.t);
      tile.dataset.kind = fluidReasonKind(item.reasons);
      img.alt = `Frame at ${formatClipTime(item.t)}`;
      tile.title = `${formatClipTime(item.t)} ${fluidReasonText(item.reasons)}`.trim();
    } else {
      tile.dataset.t = String(item.from);
      tile.dataset.a = String(item.from);
      tile.dataset.b = String(item.to);
      tile.classList.add('fluid-th--motion');
      img.alt = `Motion from ${formatClipTime(item.from)} to ${formatClipTime(item.to)}`;
      tile.title = `Motion ${formatClipTime(item.from)} to ${formatClipTime(item.to)}`;
    }
    tile.append(img);
    film.append(tile);
  }
  clip.dataset.durationMs = String(storyboard.durationMs);
  const parts: HTMLElement[] = [head(storyboard.source.label, storyboard.durationMs, estimate, hasVideo, () => fluidVideoUrl(clipId), clip)];
  if (film.childElementCount) parts.push(film);
  const transcript = said(words.join(' '));
  if (transcript) parts.push(transcript);
  clip.replaceChildren(...parts);
}

function renderLocal(clip: HTMLElement): boolean {
  const preview = fluidLocalPreview(clip.dataset.clipId ?? '');
  if (!preview) return false;
  const film = el('div', 'fluid-h-film');
  for (const url of preview.tiles) {
    const tile = el('span', 'fluid-th');
    const img = el('img');
    img.alt = '';
    img.src = url;
    tile.append(img);
    film.append(tile);
  }
  clip.dataset.durationMs = String(preview.durationMs);
  const parts: HTMLElement[] = [head(preview.label, preview.durationMs, null, Promise.resolve(Boolean(preview.videoUrl)), () => preview.videoUrl ?? '', clip)];
  if (film.childElementCount) parts.push(film);
  const transcript = said(preview.transcript);
  if (transcript) parts.push(transcript);
  clip.replaceChildren(...parts);
  return true;
}

function settle(clip: HTMLElement): void {
  clip.classList.remove('fluid-h-clip--loading');
  clip.removeAttribute('aria-busy');
}

/** Fill one `.fluid-h-clip` stub from its storyboard (or, before send lands, from the card). */
export async function hydrateFluidClip(clip: HTMLElement): Promise<void> {
  const clipId = clip.dataset.clipId ?? '';
  const hash = clip.dataset.storyboard ?? '';
  if (!hash) {
    if (!renderLocal(clip)) clip.textContent = 'Recording';
    settle(clip);
    return;
  }
  try {
    renderStoryboard(clip, await loadStoryboard(clipId, hash));
  } catch {
    clip.textContent = 'Recording unavailable';
  }
  settle(clip);
  const host = clip.closest('.msg')?.parentElement;
  if (host) watchTranscript(host);
}

// ── Timestamp chips ─────────────────────────────────────────────────────────

/** `1:04` or `0:04.2`, not inside a longer number or clock time. */
const TIMESTAMP_RE = /(?<![\d:.])(\d{1,2}):([0-5]\d)(?:\.(\d))?(?![\d:]|\.\d)/g;
const SKIP = 'code, pre, a, button, kbd, .fluid-ts, .katex';

export function parseFluidTimestamp(text: string): number {
  const match = /^(\d{1,2}):([0-5]\d)(?:\.(\d))?$/.exec(text.trim());
  if (!match) return Number.NaN;
  return (Number(match[1]) * 60 + Number(match[2])) * 1000 + Number(match[3] ?? 0) * 100;
}

/** The clips of the nearest earlier user row that has any. */
function clipsBefore(row: Element): HTMLElement[] {
  for (let prev = row.previousElementSibling; prev; prev = prev.previousElementSibling) {
    if (!prev.classList.contains('user')) continue;
    const clips = [...prev.querySelectorAll<HTMLElement>('.fluid-h-clip[data-duration-ms]')];
    if (clips.length) return clips;
  }
  return [];
}

/** Turn timestamps in one finished assistant bubble into chips. Idempotent. */
export function chipifyFluidTimestamps(bubble: HTMLElement, clips: HTMLElement[]): number {
  if (!clips.length) return 0;
  const longest = Math.max(...clips.map((clip) => Number(clip.dataset.durationMs) || 0));
  const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT);
  const targets: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    if (!text.data.includes(':') || text.parentElement?.closest(SKIP)) continue;
    TIMESTAMP_RE.lastIndex = 0;
    if (TIMESTAMP_RE.test(text.data)) targets.push(text);
  }
  let made = 0;
  for (const text of targets) {
    const fragment = document.createDocumentFragment();
    let last = 0;
    TIMESTAMP_RE.lastIndex = 0;
    for (let match = TIMESTAMP_RE.exec(text.data); match; match = TIMESTAMP_RE.exec(text.data)) {
      const t = parseFluidTimestamp(match[0]);
      if (!(t <= longest + 1000)) continue;
      const clip = clips.find((candidate) => t <= (Number(candidate.dataset.durationMs) || 0) + 1000) ?? clips[0]!;
      fragment.append(text.data.slice(last, match.index));
      const chip = el('button', 'fluid-ts', match[0]);
      chip.type = 'button';
      chip.dataset.t = String(t);
      chip.dataset.clipId = clip.dataset.clipId ?? '';
      chip.title = 'Show this moment';
      const tile = nearestTile(clip, t);
      if (tile?.dataset.a) chip.dataset.kind = 'motion';
      fragment.append(chip);
      last = match.index + match[0].length;
      made++;
    }
    if (last === 0) continue;
    fragment.append(text.data.slice(last));
    text.replaceWith(fragment);
  }
  return made;
}

function nearestTile(clip: HTMLElement, t: number): HTMLElement | null {
  const tiles = [...clip.querySelectorAll<HTMLElement>('.fluid-h-film .fluid-th')];
  const covering = tiles.find((tile) => tile.dataset.a !== undefined && Number(tile.dataset.a) <= t && t <= Number(tile.dataset.b));
  if (covering) return covering;
  return tiles.filter((tile) => tile.dataset.a === undefined).reduce<HTMLElement | null>((best, tile) =>
    !best || Math.abs(Number(tile.dataset.t) - t) < Math.abs(Number(best.dataset.t) - t) ? tile : best, null);
}

const highlightTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

/** Highlight the moment's tile and seek the clip's player there. */
export function showFluidMoment(clip: HTMLElement, t: number): void {
  const tile = nearestTile(clip, t);
  for (const other of clip.querySelectorAll('.fluid-th.is-hl')) other.classList.remove('is-hl');
  if (tile) {
    tile.classList.add('is-hl');
    tile.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    const previous = highlightTimers.get(clip);
    if (previous) clearTimeout(previous);
    highlightTimers.set(clip, setTimeout(() => tile.classList.remove('is-hl'), HIGHLIGHT_MS));
  }
  const play = clip.querySelector<HTMLButtonElement>('.fluid-h-clip__head .fluid-card__play');
  if (play && !play.hidden) {
    const video = player(clip, fluidVideoUrl(clip.dataset.clipId ?? ''));
    video.hidden = false;
    const seek = () => { video.currentTime = t / 1000; };
    if (video.readyState >= 1) seek();
    else video.addEventListener('loadedmetadata', seek, { once: true });
  }
}

const watched = new WeakSet<HTMLElement>();

function scan(host: HTMLElement, bubbles: Iterable<HTMLElement>): void {
  for (const bubble of bubbles) {
    const row = bubble.closest('.msg.assistant');
    if (!row || row.parentElement !== host) continue;
    const phase = (row as HTMLElement).dataset.streamPhase;
    if (phase && phase !== 'done') continue;
    chipifyFluidTimestamps(bubble, clipsBefore(row));
  }
}

/** One observer per transcript that has a clip: chips follow every finished reply. */
export function watchTranscript(host: HTMLElement): void {
  if (watched.has(host)) {
    scan(host, host.querySelectorAll<HTMLElement>(':scope > .msg.assistant .msg-bubble'));
    return;
  }
  watched.add(host);
  host.addEventListener('click', (event) => {
    const chip = (event.target as Element | null)?.closest<HTMLElement>('.fluid-ts');
    if (!chip || !host.contains(chip)) return;
    const clip = [...host.querySelectorAll<HTMLElement>('.fluid-h-clip')].find((node) => node.dataset.clipId === chip.dataset.clipId);
    if (clip) showFluidMoment(clip, Number(chip.dataset.t));
  });
  scan(host, host.querySelectorAll<HTMLElement>(':scope > .msg.assistant .msg-bubble'));
  if (typeof MutationObserver !== 'function') return;
  let pending = new Set<HTMLElement>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      const bubble = target?.closest<HTMLElement>('.msg.assistant .msg-bubble')
        ?? (target instanceof HTMLElement && target.matches('.msg.assistant') ? target.querySelector<HTMLElement>('.msg-bubble') : null);
      if (bubble) pending.add(bubble);
      for (const added of record.addedNodes) {
        if (added instanceof HTMLElement && added.matches('.msg.assistant')) {
          const inner = added.querySelector<HTMLElement>('.msg-bubble');
          if (inner) pending.add(inner);
        }
      }
    }
    if (!pending.size || timer) return;
    timer = setTimeout(() => {
      timer = null;
      const batch = pending;
      pending = new Set();
      scan(host, batch);
      observer.takeRecords();
    }, 200);
  });
  observer.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-stream-phase'] });
}
