import { createIcon, type IconName } from './icon';
import { normalizeWorkspacePath } from '../lib/normalize-workspace-path';
import { markPreviewOccluder } from './preview-occlusion';
import '../styles/workspace-deck.css';

const names: IconName[] = ['folder','globe','appCode','appBrain','appServers','appModels','appConsole',
  'appCalendar','appIssues','gitBranch','star','lead','bell','grid','mail','fileText','modeDebug','modeBuild'];
const colors = ['clay','apricot','pollen','moss','kelp','tide','dusk','fig','blush','pebble'];
const prefix = 'minnow.workspace-icon.v1:';
const key = (path: string) => prefix + normalizeWorkspacePath(path);
const favicons = new Map<string, string>();
type Choice = { name?: IconName; color?: string; image?: string };

export function rememberFavicon(path: string, url?: string) {
  if (url?.startsWith('data:image/')) favicons.set(key(path), url);
  else favicons.delete(key(path));
}

function read(path: string): Choice {
  try {
    const value = JSON.parse(localStorage.getItem(key(path)) || '{}');
    if (names.includes(value.name) && colors.includes(value.color)) return value;
    if (typeof value.image === 'string' && value.image.startsWith('data:image/png;base64,')) return value;
  } catch { /* Missing or invalid preference: use project identity. */ }
  return {};
}

/** How a favicon should sit in its tile, measured once per image. */
type ImageLook = { fit: 'bleed' | 'inset'; tone: 'dark' | 'light' | 'mid' };
const looks = new Map<string, ImageLook | Promise<ImageLook | undefined>>();

async function measureImage(url: string): Promise<ImageLook | undefined> {
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const size = 32;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return undefined;
    ctx.drawImage(image, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);
    let edge = 0, edgeOpaque = 0, weight = 0, light = 0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4;
        const alpha = data[i + 3] / 255;
        if (x < 2 || y < 2 || x >= size - 2 || y >= size - 2) {
          edge++;
          if (alpha > 0.85) edgeOpaque++;
        }
        if (alpha < 0.3) continue;
        // Perceived lightness (Rec. 709 luma on sRGB values is enough to pick a plate).
        light += alpha * (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
        weight += alpha;
      }
    }
    // Opaque edges mean the icon brings its own background: let it fill the tile.
    // Rounded app icons leave transparent corners, so most of the ring is enough.
    const fit = edgeOpaque / edge > 0.7 ? 'bleed' : 'inset';
    const mean = weight ? light / weight : 0.5;
    return { fit, tone: mean < 0.32 ? 'dark' : mean > 0.78 ? 'light' : 'mid' };
  } catch {
    return undefined;
  }
}

function applyLook(glyph: HTMLElement, look: ImageLook) {
  glyph.dataset.fit = look.fit;
  glyph.dataset.tone = look.tone;
}

function styleImage(glyph: HTMLElement, url: string) {
  const known = looks.get(url);
  if (known && !(known instanceof Promise)) { applyLook(glyph, known); return; }
  const pending = known ?? measureImage(url);
  if (!known) {
    looks.set(url, pending);
    void pending.then(look => { if (look) looks.set(url, look); else looks.delete(url); });
  }
  void pending.then(look => { if (look) applyLook(glyph, look); });
}

/** One letter reads at 16px; two crowd it. Skip punctuation so "-api" shows A. */
export function workspaceInitial(label: string): string {
  const letter = Array.from(label.trim()).find(ch => /[\p{L}\p{N}]/u.test(ch)) ?? Array.from(label.trim())[0] ?? '';
  return letter.toLocaleUpperCase();
}

function tintFor(label: string): string {
  let hash = 0;
  for (const ch of label.trim().toLocaleLowerCase()) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  return colors[hash % colors.length];
}

function showInitial(glyph: HTMLElement, label: string) {
  glyph.dataset.kind = 'initial';
  delete glyph.dataset.fit;
  delete glyph.dataset.tone;
  glyph.style.setProperty('--ws-tint', `var(--mn-label-${tintFor(label)})`);
  glyph.textContent = workspaceInitial(label);
}

export function workspaceGlyph(path: string, label: string, choice = read(path)): HTMLElement {
  const glyph = document.createElement('span');
  glyph.className = 'ws-glyph';
  glyph.setAttribute('aria-hidden','true');
  if (choice.name) {
    glyph.dataset.kind = 'icon';
    glyph.append(createIcon(choice.name, { size: 16 }));
    glyph.style.color = `var(--mn-label-${choice.color})`;
  } else {
    const url = choice.image || favicons.get(key(path));
    if (url) {
      glyph.dataset.kind = 'image';
      // Sidebar updates rebuild glyphs mid-chat. Don't flash initials while a cached load event waits.
      const image = document.createElement('img');
      image.alt = '';
      image.decoding = 'sync';
      image.draggable = false;
      image.addEventListener('error', () => showInitial(glyph, label), { once: true });
      glyph.append(image);
      image.src = url;
      styleImage(glyph, url);
    } else {
      showInitial(glyph, label);
    }
  }
  return glyph;
}

export async function notificationIcon(path: string, label: string) {
  const choice = read(path);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const url = choice.image || favicons.get(key(path));
  if (!choice.name && url) {
    const image = new Image();
    image.src = url;
    await image.decode();
    ctx.drawImage(image, 0, 0, 64, 64);
  } else {
    const glyph = workspaceGlyph(path, label, choice);
    glyph.hidden = true;
    document.body.append(glyph);
    const style = getComputedStyle(glyph.firstElementChild ?? glyph, '::before');
    const symbol = choice.name ? style.content.slice(1,-1) : glyph.textContent;
    ctx.font = (choice.name ? '48px ' : 'bold 32px ') + style.fontFamily;
    ctx.fillStyle = getComputedStyle(glyph).color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(symbol || '', 32, 32, 64);
    glyph.remove();
  }
  return canvas.toDataURL();
}

export function changeWorkspaceIcon(path: string, label: string, changed?: () => void) {
  const dialog = document.createElement('dialog');
  dialog.className = 'ws-picker';
  dialog.setAttribute('aria-label', 'Workspace icon');
  markPreviewOccluder(dialog, 'dialog');
  const header = document.createElement('strong');
  const heading = document.createElement('div');
  heading.textContent = 'Workspace icon';
  const project = document.createElement('small');
  project.textContent = label;
  heading.append(project);
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = 'Search icons';
  search.setAttribute('aria-label', search.placeholder);
  const grid = document.createElement('div');
  grid.className = 'ws-grid';
  const palette = document.createElement('div');
  palette.className = 'ws-palette';
  const feedback = document.createElement('div');
  feedback.setAttribute('role','status');
  let choice = read(path);
  let color = choice.color || 'tide';
  const button = (title: string, run: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = title;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.onclick = run;
    return b;
  };
  function render() {
    header.replaceChildren(workspaceGlyph(path, label, choice), heading);
    for (const b of grid.querySelectorAll('button')) {
      b.hidden = !b.title.toLowerCase().includes(search.value.trim().toLowerCase());
      b.style.color = `var(--mn-label-${color})`;
      b.setAttribute('aria-pressed', String(b.dataset.name === choice.name));
    }
    for (const b of palette.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.title === color));
    feedback.textContent = grid.querySelector('button:not([hidden])') ? '' : 'No matching icons';
  }
  for (const name of names) {
    const b = button(name.replace(/^(app|mode)/,'').replace(/([a-z])([A-Z])/g,'$1 $2'), () => {
      choice = { name, color }; render();
    });
    b.dataset.name = name;
    b.replaceChildren(createIcon(name));
    grid.append(b);
  }
  for (const swatch of colors) {
    const b = button(swatch, () => {
      color = swatch;
      if (choice.name) choice.color = color;
      render();
    });
    b.textContent = '';
    b.style.color = `var(--mn-label-${swatch})`;
    palette.append(b);
  }
  search.oninput = render;
  const file = document.createElement('input');
  file.type = 'file';
  file.accept = 'image/png,image/jpeg,image/webp,image/svg+xml,image/x-icon';
  file.hidden = true;
  const save = button('Save', () => {
    try {
      if (choice.name || choice.image) localStorage.setItem(key(path), JSON.stringify(choice));
      else localStorage.removeItem(key(path));
    } catch { feedback.textContent = 'Icon could not be saved. Check local storage.'; return; }
    dialog.close();
    window.dispatchEvent(new Event('minnow:workspace-icons'));
    changed?.();
  });
  file.onchange = async () => {
    const selected = file.files?.[0];
    if (!selected) return;
    save.disabled = true;
    const url = URL.createObjectURL(selected);
    try {
      if (selected.size > 2 * 1024 * 1024) throw new Error();
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 96;
      const ratio = 96 / Math.max(image.naturalWidth, image.naturalHeight);
      const w = image.naturalWidth * ratio, h = image.naturalHeight * ratio;
      canvas.getContext('2d')!.drawImage(image, (96-w)/2, (96-h)/2, w, h);
      choice = { image: canvas.toDataURL() };
      render();
    } catch { feedback.textContent = 'Choose a valid image under 2 MB.'; }
    finally { URL.revokeObjectURL(url); save.disabled = false; }
  };
  const actions = document.createElement('div');
  actions.className = 'ws-actions';
  const sources = document.createElement('div');
  sources.className = 'ws-sources';
  const reset = button('Use project favicon', () => { choice = {}; render(); });
  const upload = button('Upload image', () => file.click());
  reset.prepend(createIcon('globe', { size: 14 }));
  upload.prepend(createIcon('upload', { size: 14 }));
  sources.append(reset, upload);
  actions.append(button('Cancel', () => dialog.close()), save);
  dialog.append(header, search, grid, palette, feedback, file, sources, actions);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  render();
  dialog.showModal();
}
