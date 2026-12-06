import { withSessionToken } from '../api/session-token';
import type { ChatScreenshot } from '../chat/turn-screenshots';
import { applyIcon, createIcon, type IconName } from './icon';
import { markPreviewOccluder, unmarkPreviewOccluder } from './preview-occlusion';
import '../styles/screenshot-viewer.css';

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];
const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
/** Room the fitted image leaves for the arrows at the sides and the zoom pill below. */
const FIT_INSET = { x: 64, top: 24, bottom: 64 };
const DRAG_SLOP = 4;
const FOCUSABLE = 'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

interface ViewerState {
  shots: readonly ChatScreenshot[];
  index: number;
  /** Following the window: the image shrinks to fit and never upscales. */
  fit: boolean;
  scale: number;
}

let active: { close: () => void } | null = null;

export function isScreenshotViewerOpen(): boolean {
  return active !== null;
}

export function closeScreenshotViewer(): void {
  active?.close();
}

/** Next step up or down from `scale`; past the ends it clamps. */
export function nextZoomStep(scale: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOM_STEPS.find((step) => step > scale + 0.001) ?? MAX_SCALE;
  return [...ZOOM_STEPS].reverse().find((step) => step < scale - 0.001) ?? MIN_SCALE;
}

/** Largest scale at or below 100% that shows the whole image in the frame. */
export function fitScale(natural: { width: number; height: number }, frame: { width: number; height: number }): number {
  if (!natural.width || !natural.height) return 1;
  const width = Math.max(1, frame.width - FIT_INSET.x * 2);
  const height = Math.max(1, frame.height - FIT_INSET.top - FIT_INSET.bottom);
  return Math.min(1, width / natural.width, height / natural.height);
}

function iconButton(icon: IconName, label: string, className: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `shot-viewer__btn ${className}`;
  button.setAttribute('aria-label', label);
  button.title = label;
  button.appendChild(createIcon(icon, { size: 15 }));
  return button;
}

/** Open a screenshot full-window, with the rest of the chat's screenshots a step away. */
export function openScreenshotViewer(
  shots: readonly ChatScreenshot[],
  index = 0,
  returnFocus?: HTMLElement | null,
): void {
  if (!shots.length) return;
  active?.close();
  const previousFocus = returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const state: ViewerState = { shots, index: Math.min(Math.max(index, 0), shots.length - 1), fit: true, scale: 1 };

  const overlay = document.createElement('div');
  overlay.className = 'shot-viewer';
  overlay.dataset.aboveShellOverlay = '';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Screenshot');
  overlay.tabIndex = -1;

  // ── Top bar: what this is, where it came from, and its actions ──
  const bar = document.createElement('header');
  bar.className = 'shot-viewer__bar';
  const meta = document.createElement('div');
  meta.className = 'shot-viewer__meta';
  const title = document.createElement('span');
  title.className = 'shot-viewer__title';
  title.textContent = 'Screenshot';
  const source = document.createElement('span');
  source.className = 'shot-viewer__source';
  const count = document.createElement('span');
  count.className = 'shot-viewer__count';
  meta.append(createIcon('picture', { className: 'shot-viewer__glyph', size: 14 }), title, source, count);

  const actions = document.createElement('div');
  actions.className = 'shot-viewer__actions';
  const copy = iconButton('copy', 'Copy image', 'shot-viewer__copy');
  const copyIcon = copy.firstElementChild as HTMLElement;
  const open = document.createElement('a');
  open.className = 'shot-viewer__btn shot-viewer__open';
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  open.setAttribute('aria-label', 'Open in new tab');
  open.title = 'Open in new tab';
  open.appendChild(createIcon('externalLink', { size: 15 }));
  const close = iconButton('close', 'Close', 'shot-viewer__close');
  actions.append(copy, open, close);
  bar.append(meta, actions);

  // ── Stage: the image scrolls inside the frame; nav and zoom float over it ──
  const frame = document.createElement('div');
  frame.className = 'shot-viewer__frame';
  const stage = document.createElement('div');
  stage.className = 'shot-viewer__stage';
  const img = document.createElement('img');
  img.className = 'shot-viewer__img';
  img.draggable = false;
  stage.appendChild(img);
  const prev = iconButton('chevronLeft', 'Previous screenshot', 'shot-viewer__nav shot-viewer__nav--prev');
  const next = iconButton('chevronRight', 'Next screenshot', 'shot-viewer__nav shot-viewer__nav--next');

  const zoom = document.createElement('div');
  zoom.className = 'shot-viewer__zoom';
  const zoomOut = iconButton('minimize', 'Zoom out', 'shot-viewer__zoom-btn');
  const zoomLevel = document.createElement('button');
  zoomLevel.type = 'button';
  zoomLevel.className = 'shot-viewer__zoom-level';
  const zoomIn = iconButton('plus', 'Zoom in', 'shot-viewer__zoom-btn');
  zoom.append(zoomOut, zoomLevel, zoomIn);
  frame.append(stage, prev, next, zoom);

  // ── Filmstrip: every screenshot in the chat, current one marked ──
  const strip = document.createElement('div');
  strip.className = 'shot-viewer__strip';
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', 'Screenshots');
  const thumbs = shots.map((shot, i) => {
    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'shot-viewer__thumb';
    thumb.setAttribute('aria-label', `Screenshot ${i + 1}${shot.source ? `, ${shot.source}` : ''}`);
    const image = document.createElement('img');
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.draggable = false;
    image.src = withSessionToken(shot.url);
    thumb.appendChild(image);
    thumb.addEventListener('click', () => show(i));
    strip.appendChild(thumb);
    return thumb;
  });
  strip.hidden = shots.length < 2;

  const panel = document.createElement('div');
  panel.className = 'shot-viewer__panel';
  panel.append(bar, frame, strip);
  overlay.appendChild(panel);
  overlay.classList.toggle('shot-viewer--single', shots.length < 2);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) finish(); });

  function natural(): { width: number; height: number } {
    return { width: img.naturalWidth, height: img.naturalHeight };
  }

  function currentFit(): number {
    return fitScale(natural(), { width: stage.clientWidth, height: stage.clientHeight });
  }

  function applyScale(anchor?: { x: number; y: number }): void {
    const { width, height } = natural();
    if (!width || !height) return;
    const scale = state.fit ? currentFit() : state.scale;
    // Keep the image point under the anchor (cursor, or the stage centre) in place.
    const rect = stage.getBoundingClientRect();
    const box = img.getBoundingClientRect();
    const ax = anchor ? anchor.x - rect.left : stage.clientWidth / 2;
    const ay = anchor ? anchor.y - rect.top : stage.clientHeight / 2;
    const clamp = (n: number) => Math.min(1, Math.max(0, n));
    const px = box.width ? clamp((rect.left + ax - box.left) / box.width) : 0.5;
    const py = box.height ? clamp((rect.top + ay - box.top) / box.height) : 0.5;
    const nextWidth = Math.round(width * scale);
    const nextHeight = Math.round(height * scale);
    img.style.width = `${nextWidth}px`;
    img.style.height = `${nextHeight}px`;
    stage.scrollLeft = img.offsetLeft + px * nextWidth - ax;
    stage.scrollTop = img.offsetTop + py * nextHeight - ay;
    const percent = Math.round(scale * 100);
    zoomLevel.textContent = `${percent}%`;
    zoomLevel.setAttribute('aria-label', state.fit ? `${percent}%, fitted. Show actual size` : `${percent}%. Fit to window`);
    zoomLevel.title = state.fit ? 'Actual size' : 'Fit to window';
    zoomOut.disabled = scale <= MIN_SCALE + 0.001;
    zoomIn.disabled = scale >= MAX_SCALE - 0.001;
    const pannable = stage.scrollWidth > stage.clientWidth + 1 || stage.scrollHeight > stage.clientHeight + 1;
    overlay.classList.toggle('shot-viewer--pannable', pannable);
    overlay.classList.toggle('shot-viewer--zoomed', !state.fit && scale > currentFit() + 0.001);
  }

  function setScale(scale: number, anchor?: { x: number; y: number }): void {
    state.fit = false;
    state.scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
    applyScale(anchor);
  }

  function setFit(): void {
    state.fit = true;
    applyScale();
  }

  function shownScale(): number {
    return state.fit ? currentFit() : state.scale;
  }

  function show(i: number): void {
    state.index = (i + shots.length) % shots.length;
    const shot = shots[state.index]!;
    const url = withSessionToken(shot.url);
    state.fit = true;
    overlay.classList.remove('shot-viewer--ready', 'shot-viewer--failed');
    img.alt = shot.alt || 'Screenshot';
    img.removeAttribute('style');
    img.src = url;
    open.href = url;
    source.textContent = shot.source;
    source.hidden = !shot.source;
    source.title = shot.source;
    count.textContent = shots.length > 1 ? `${state.index + 1} / ${shots.length}` : '';
    prev.hidden = next.hidden = shots.length < 2;
    thumbs.forEach((thumb, n) => {
      const current = n === state.index;
      thumb.classList.toggle('shot-viewer__thumb--current', current);
      if (current) thumb.setAttribute('aria-current', 'true');
      else thumb.removeAttribute('aria-current');
    });
    thumbs[state.index]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    applyIcon(copyIcon, 'copy', { size: 15 });
    if (img.complete && img.naturalWidth) onLoad();
  }

  function onLoad(): void {
    overlay.classList.add('shot-viewer--ready');
    applyScale();
  }

  img.addEventListener('load', onLoad);
  img.addEventListener('error', () => {
    overlay.classList.add('shot-viewer--failed');
    zoomLevel.textContent = '—';
  });

  async function copyImage(): Promise<void> {
    const shot = shots[state.index];
    if (!shot) return;
    try {
      const response = await fetch(withSessionToken(shot.url), { cache: 'force-cache' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })]);
      applyIcon(copyIcon, 'check', { size: 15 });
      copy.title = 'Copied';
    } catch {
      applyIcon(copyIcon, 'warning', { size: 15 });
      copy.title = 'Could not copy image';
    }
    window.setTimeout(() => {
      if (!overlay.isConnected) return;
      applyIcon(copyIcon, 'copy', { size: 15 });
      copy.title = 'Copy image';
    }, 1400);
  }

  // Click toggles fit ↔ actual size at the cursor; a drag pans instead.
  let drag: { x: number; y: number; left: number; top: number; moved: boolean; id: number } | null = null;
  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target !== img) return;
    drag = { x: event.clientX, y: event.clientY, left: stage.scrollLeft, top: stage.scrollTop, moved: false, id: event.pointerId };
  });
  stage.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
    if (!drag.moved) {
      drag.moved = true;
      stage.setPointerCapture?.(event.pointerId);
      overlay.classList.add('shot-viewer--dragging');
    }
    stage.scrollLeft = drag.left - dx;
    stage.scrollTop = drag.top - dy;
  });
  const endDrag = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id) return;
    const wasClick = !drag.moved && event.type === 'pointerup';
    overlay.classList.remove('shot-viewer--dragging');
    drag = null;
    if (!wasClick) return;
    const fitted = currentFit();
    if (state.fit || state.scale <= fitted + 0.001) setScale(fitted >= 1 ? 2 : 1, { x: event.clientX, y: event.clientY });
    else setFit();
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  // Empty stage around the image closes, like any lightbox.
  stage.addEventListener('click', (event) => { if (event.target === stage) finish(); });
  stage.addEventListener('wheel', (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    setScale(shownScale() * Math.exp(-event.deltaY * 0.01), { x: event.clientX, y: event.clientY });
  }, { passive: false });

  prev.addEventListener('click', () => show(state.index - 1));
  next.addEventListener('click', () => show(state.index + 1));
  zoomOut.addEventListener('click', () => setScale(nextZoomStep(shownScale(), -1)));
  zoomIn.addEventListener('click', () => setScale(nextZoomStep(shownScale(), 1)));
  zoomLevel.addEventListener('click', () => (state.fit ? setScale(1) : setFit()));
  copy.addEventListener('click', () => void copyImage());
  close.addEventListener('click', () => finish());

  const onResize = () => { if (state.fit) applyScale(); };
  window.addEventListener('resize', onResize);

  const onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented && event.key !== 'Escape') return;
    const key = event.key;
    let handled = true;
    if (key === 'Escape') finish();
    else if (key === 'ArrowLeft' && shots.length > 1) show(state.index - 1);
    else if (key === 'ArrowRight' && shots.length > 1) show(state.index + 1);
    else if (key === 'Home' && shots.length > 1) show(0);
    else if (key === 'End' && shots.length > 1) show(shots.length - 1);
    else if ((key === '+' || key === '=') && !event.altKey) setScale(nextZoomStep(shownScale(), 1));
    else if (key === '-' && !event.altKey) setScale(nextZoomStep(shownScale(), -1));
    else if (key === '0' && !event.altKey) setFit();
    else if (key === '1' && !event.altKey) setScale(1);
    else if (key === 'Tab') {
      handled = false;
      const nodes = [...overlay.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((node) => !node.closest('[hidden]'));
      const first = nodes[0];
      const last = nodes.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && (document.activeElement === first || document.activeElement === overlay)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    } else handled = false;
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  document.addEventListener('keydown', onKey, true);

  function finish(): void {
    if (!overlay.isConnected) return;
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onResize);
    unmarkPreviewOccluder(overlay);
    overlay.remove();
    active = null;
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  }

  active = { close: finish };
  markPreviewOccluder(overlay, 'dialog');
  document.body.appendChild(overlay);
  show(state.index);
  overlay.focus({ preventScroll: true });
}
